#!/usr/bin/env python3
"""
Hardware Monitor Service
Monitors Taubenschiesser hardware devices and controls them via MQTT
"""

import asyncio
import aiohttp
import json
import logging
import os
import time
import socket
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple
import cv2
import numpy as np
from threading import Lock
import paho.mqtt.client as mqtt
import threading
import base64
import sys

# Import shared angle logic from cv-service (single source of truth)
_cv_service_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'cv-service')
if _cv_service_dir not in sys.path:
    sys.path.insert(0, _cv_service_dir)
from angle_helper import (
    calculate_angle_adjustment as shared_calculate_angle_adjustment,
    enrich_detections_esp_angles as shared_enrich_detections_esp_angles,
)
from laser_zone import (
    resolve_shoot_use_laser,
    resolve_shoot_use_audio,
    resolve_shoot_use_flash,
    resolve_shoot_actions_for_detection,
)
from ignore_zone import (
    filter_detections_by_ignore_zones,
    get_route_coordinate_for_device,
)

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

# YOLO model input size. Detection frames are prepared so that after route zoom
# a target_size × target_size crop remains (working size ≈ target_size × zoom).
DETECTION_INPUT_SIZE = 640

_BIRD_CLASSES = {'bird', 'birds', 'vogel', 'vögel', 'voegel', 'pigeon', 'taube', 'dove'}
_CAT_CLASSES = {'cat', 'cats', 'katze'}


def _det_class(det) -> str:
    return str((det or {}).get('class') or '').lower()


def _is_bird_det(det) -> bool:
    return _det_class(det) in _BIRD_CLASSES


def _is_cat_det(det) -> bool:
    return _det_class(det) in _CAT_CLASSES


def _is_candidate_det(det) -> bool:
    return _is_bird_det(det) or _is_cat_det(det)


def _pick_target(dets):
    """Prefer a bird for DB/UI target. Cat-only frames still get a target for review."""
    items = [d for d in (dets or []) if isinstance(d, dict)]
    birds = [d for d in items if _is_bird_det(d)]
    pool = birds or [d for d in items if _is_cat_det(d)]
    if not pool:
        return None
    return max(pool, key=lambda d: float(d.get('confidence') or 0))


def _pick_shoot_target(dets):
    """Aim/shoot/FOV only on birds — never on stored cat candidates."""
    items = [d for d in (dets or []) if isinstance(d, dict)]
    birds = [d for d in items if _is_bird_det(d)]
    if not birds:
        return None
    return max(birds, key=lambda d: float(d.get('confidence') or 0))


def _result_has_bird(result) -> bool:
    dets = (result or {}).get('detections') if isinstance(result, dict) else None
    return any(_is_bird_det(d) for d in (dets or []) if isinstance(d, dict))


def build_shoot_command(taubenschiesser: Optional[Dict] = None, overrides: Optional[Dict] = None) -> Dict:
    """Build ESP shoot MQTT payload from device taubenschiesser settings."""
    config = taubenschiesser if isinstance(taubenschiesser, dict) else {}
    overrides = overrides if isinstance(overrides, dict) else {}
    duration_ms = config.get("shootingTimeMs", 500)
    try:
        duration_ms = max(0, int(duration_ms))
    except (TypeError, ValueError):
        duration_ms = 500
    if isinstance(overrides.get("durationMs"), (int, float)) and overrides["durationMs"] >= 0:
        duration_ms = int(overrides["durationMs"])

    if isinstance(overrides.get("useLaser"), bool):
        use_laser = overrides["useLaser"]
    else:
        use_laser = config.get("shootUseLaser", True)
        if use_laser is None:
            use_laser = True

    if isinstance(overrides.get("useAudio"), bool):
        use_audio = overrides["useAudio"]
    else:
        use_audio = bool(config.get("shootUseAudio", False))

    if isinstance(overrides.get("useFlash"), bool):
        use_flash = overrides["useFlash"]
    else:
        use_flash = bool(config.get("shootUseFlash", False))

    payload = {
        "type": "shoot",
        "duration": duration_ms,
        "useLaser": bool(use_laser),
        "useAudio": use_audio,
        "useFlash": use_flash,
        "useWater": config.get("shootUseWater", True) is not False,
    }

    if isinstance(overrides.get("useWater"), bool):
        payload["useWater"] = overrides["useWater"]

    laser_blink = overrides.get("laserBlink") if isinstance(overrides.get("laserBlink"), bool) else config.get("shootLaserBlink")
    if use_laser and laser_blink:
        blink_ms = overrides.get("laserBlinkMs") if isinstance(overrides.get("laserBlinkMs"), (int, float)) else config.get("shootLaserBlinkMs", 100)
        try:
            blink_ms = int(blink_ms)
        except (TypeError, ValueError):
            blink_ms = 100
        payload["laserBlink"] = True
        payload["laserBlinkMs"] = min(500, max(20, blink_ms))

    return payload


class HardwareMonitor:
    def __init__(self):
        self.api_url = os.getenv('API_URL', 'http://localhost:5001')
        self.cv_service_url = os.getenv('CV_SERVICE_URL', 'http://localhost:8000')
        self.service_token = os.getenv('SERVICE_TOKEN', 'hardware-monitor-service-token')
        
        # MQTT management
        self.mqtt_clients = {}  # MQTT clients per user
        self.user_mqtt_settings = {}  # Cache user MQTT settings
        
        # Device state tracking
        self.device_positions = {}  # Track device positions
        self.device_moving = {}     # Track if device is moving
        self.device_last_seen = {}  # Track last MQTT message (any status = device online)
        self.device_last_moved = {}  # When we last completed a move (for 20s inactivity before next move)
        # Dynamic wait threshold between moves (seconds).
        # - starts at 0 (move immediately)
        # - +1s after "no birds found" until reaching MAX (device.taubenschiesser.maxWaitBetweenMovesSeconds)
        # - resets to 0 when birds are found
        # - when MAX is reached, we hold position and keep analyzing (no move) until birds are found
        self.device_dynamic_wait_threshold = {}
        self.device_watertank_reported = {}
        self.movement_queue = {}    # Next route index to move to
        self.device_route_at = {}   # Last arrived route index (physical position for detections)
        self.device_movement_start = {}  # Track when movement started
        self.last_position_update = {}  # Track last position update time for throttling
        
        # Thread safety
        self.camera_lock = Lock()
        
        # MQTT listener for receiving messages
        self.mqtt_listener = None
        self.loop = None

    @staticmethod
    def device_layout(device: Optional[Dict]) -> str:
        layout = (device or {}).get('deviceLayout') or 'separate'
        if layout not in ('cam_only', 'motion_only', 'separate', 'combined'):
            return 'separate'
        return layout

    @classmethod
    def layout_has_motion(cls, device: Optional[Dict]) -> bool:
        return cls.device_layout(device) in ('motion_only', 'separate', 'combined')

    @classmethod
    def layout_has_cameras(cls, device: Optional[Dict]) -> bool:
        return cls.device_layout(device) in ('cam_only', 'separate', 'combined')
        
    async def load_user_mqtt_settings(self, user_id):
        """Load MQTT settings for a specific user"""
        try:
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.get(f"{self.api_url}/api/users/{user_id}/settings", headers=headers) as response:
                    if response.status == 200:
                        user_data = await response.json()
                        mqtt_settings = user_data.get('settings', {}).get('mqtt', {})
                        
                        if mqtt_settings.get('enabled', False):
                            self.user_mqtt_settings[user_id] = {
                                'broker': mqtt_settings.get('broker', 'localhost'),
                                'port': mqtt_settings.get('port', 1883),
                                'username': mqtt_settings.get('username', ''),
                                'password': mqtt_settings.get('password', '')
                            }
                            logger.info(f"Loaded MQTT settings for user {user_id}: {mqtt_settings.get('broker')}:{mqtt_settings.get('port')}")
                        else:
                            logger.info(f"User {user_id} has MQTT disabled, using default settings")
                    else:
                        logger.warning(f"Failed to load settings for user {user_id}: {response.status}")
        except Exception as e:
            logger.error(f"Error loading MQTT settings for user {user_id}: {e}")
    
    async def get_mqtt_client_for_user(self, user_id):
        """Get or create MQTT client for specific user"""
        if user_id in self.mqtt_clients:
            return self.mqtt_clients[user_id]
        
        # Get settings for user
        if user_id in self.user_mqtt_settings:
            settings = self.user_mqtt_settings[user_id]
            broker = settings['broker']
            port = settings['port']
            username = settings['username']
            password = settings['password']
        else:
            # No user settings available, skip MQTT for this user
            logger.warning(f"No MQTT settings found for user {user_id}, skipping MQTT commands")
            return None
        
        # Create new MQTT client for this user
        try:
            client = mqtt.Client()
            client.username_pw_set(username, password)
            client.on_connect = self.on_mqtt_connect
            client.on_message = self.on_mqtt_message
            client.on_disconnect = self.on_mqtt_disconnect
            
            # Connect to MQTT broker
            client.connect(broker, port, 60)
            client.loop_start()
            
            # Store client for this user
            self.mqtt_clients[user_id] = client
            
            logger.info(f"Created MQTT client for user {user_id}: {broker}:{port}")
            return client
            
        except Exception as e:
            logger.error(f"Failed to create MQTT client for user {user_id}: {e}")
            return None
        
    async def start(self):
        """Start the hardware monitoring service"""
        logger.info("Starting Hardware Monitor Service")
        self.loop = asyncio.get_running_loop()
        
        # Start monitoring tasks
        tasks = [
            asyncio.create_task(self.monitor_devices()),
            asyncio.create_task(self.process_camera_streams()),
            asyncio.create_task(self.taubenschiesser_control_loop())
        ]
        
        await asyncio.gather(*tasks)
    
    def schedule_async(self, coro):
        """Schedule coroutine on main event loop from other threads"""
        if self.loop and self.loop.is_running():
            asyncio.run_coroutine_threadsafe(coro, self.loop)
        else:
            logger.warning("No running event loop available to schedule coroutine")
    
    def on_mqtt_connect(self, client, userdata, flags, rc):
        """MQTT connection callback"""
        if rc == 0:
            logger.info("Connected to MQTT broker")
            # Subscribe to all taubenschiesser info topics
            client.subscribe("taubenschiesser/+/info")
            client.subscribe("taubenschiesser/info")
        else:
            logger.error(f"Failed to connect to MQTT broker: {rc}")
    
    def on_mqtt_message(self, client, userdata, msg):
        """MQTT message callback"""
        try:
            topic = msg.topic
            payload_str = msg.payload.decode()
            
            # Skip empty messages
            if not payload_str.strip():
                logger.info(f"⚠️ Received empty MQTT message on topic: {topic}")
                return
            
            payload = json.loads(payload_str)
            logger.info(f"📨 MQTT message received on {topic}: {payload_str[:100]}...")
            
            # Extract device IP from topic: taubenschiesser/{IP}/info or taubenschiesser/info
            if topic == "taubenschiesser/info":
                # For global info topic, we need to get IP from payload
                device_ip = payload.get('ip', 'unknown')
            else:
                # For device-specific topic: taubenschiesser/{IP}/info
                device_ip = topic.split('/')[1]
            
            # Update device position and status
            self.device_positions[device_ip] = {
                'rot': payload.get('Rot', 0),
                'tilt': payload.get('Tilt', 0),
                'moving': payload.get('moving', False),
                'watertank': payload.get('watertank', True),
                'cam': payload.get('Cam', False),
                'last_seen': datetime.now()
            }
            
            # Update device moving status
            is_moving = payload.get('moving', False)
            was_moving = self.device_moving.get(device_ip, False)
            self.device_moving[device_ip] = is_moving
            self.device_last_seen[device_ip] = datetime.now()
            
            # Push position to API/UI:
            # - while moving (throttled 1/s)
            # - when movement ends (final settle angle)
            # - first MQTT after monitor start / unknown device (so dashboard isn't empty)
            current_time = datetime.now()
            last_update = self.last_position_update.get(device_ip)
            should_send_position = False
            if is_moving:
                if not was_moving:
                    should_send_position = True  # movement just started
                elif not last_update or (current_time - last_update).total_seconds() >= 1.0:
                    should_send_position = True  # throttle while moving
            elif was_moving and not is_moving:
                should_send_position = True  # settled at final position
            elif last_update is None:
                should_send_position = True  # first known position after (re)start
            if should_send_position:
                self.last_position_update[device_ip] = current_time
                self.schedule_async(self.send_position_update(device_ip, payload.get('Rot', 0), payload.get('Tilt', 0)))
                logger.info(
                    f"📍 Device {device_ip} position "
                    f"({'moving' if is_moving else 'idle'}): "
                    f"Rot={payload.get('Rot')}, Tilt={payload.get('Tilt')}"
                )
            
            # If device is no longer moving, clear the movement start time
            if not is_moving and device_ip in self.device_movement_start:
                del self.device_movement_start[device_ip]
                # Also clear the device_moving status to allow immediate next movement
                self.device_moving[device_ip] = False

            watertank = payload.get('watertank', True)
            if isinstance(watertank, bool):
                prev_tank = self.device_watertank_reported.get(device_ip)
                if prev_tank is None or prev_tank != watertank:
                    self.device_watertank_reported[device_ip] = watertank
                    self.schedule_async(self.send_device_telemetry(device_ip, watertank))
            
        except json.JSONDecodeError as e:
            logger.error(f"❌ JSON parsing error on topic {topic}: {e}")
            logger.error(f"📄 Raw payload: '{payload_str}' (length: {len(payload_str)})")
            logger.error(f"🔍 First 50 chars: '{payload_str[:50]}'")
        except Exception as e:
            logger.error(f"Error processing MQTT message: {e}")
            logger.error(f"📄 Raw payload: '{payload_str}' (length: {len(payload_str)})")
    
    def on_mqtt_disconnect(self, client, userdata, rc):
        """MQTT disconnection callback"""
        logger.warning(f"MQTT disconnected: {rc}")
    
    async def taubenschiesser_control_loop(self):
        """Main control loop for Taubenschiesser devices"""
        logger.info("Starting taubenschiesser control loop")
        # Wait longer before starting to avoid rate limiting
        await asyncio.sleep(5)
        
        # Track previous monitor status to detect when device is restarted
        previous_monitor_status = {}
        
        while True:
            try:
                # Pause between /api/devices polls only. dyn_wait is not implemented here — it runs
                # inline after each analysis (_dyn_wait_after_move_analysis).
                sleep_seconds = 5.0
                # logger.info("Fetching devices from API...")
                # Get all devices from API
                headers = {'Authorization': f'Bearer {self.service_token}'}
                async with aiohttp.ClientSession() as session:
                    async with session.get(f"{self.api_url}/api/devices", headers=headers) as response:
                        if response.status == 200:
                            devices = await response.json()
                            logger.info(f"Found {len(devices)} devices")
                            
                            # Load user MQTT settings for each device owner (only once)
                            for device in devices:
                                owner_id = device.get('owner')
                                if owner_id and owner_id not in self.user_mqtt_settings:
                                    await self.load_user_mqtt_settings(owner_id)
                            
                            running_devices: List[Dict] = []
                            for device in devices:
                                device_id = device.get('_id')
                                device_monitor_status = device.get('monitorStatus')
                                
                                # Check if device was just restarted (paused -> running)
                                taubenschiesser_config = device.get('taubenschiesser', {})
                                device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
                                
                                if device_id and device_ip:
                                    prev_status = previous_monitor_status.get(device_id)
                                    if prev_status == 'paused' and device_monitor_status == 'running':
                                        # Device was just restarted - set last_moved to 25s ago to trigger immediate movement
                                        logger.info(f"🔄 Device {device_ip} restarted (paused -> running), setting timer to trigger movement")
                                        self.device_last_seen[device_ip] = datetime.now()
                                        self.device_last_moved[device_ip] = datetime.now() - timedelta(seconds=25)
                                        # Also clear any movement state
                                        if device_ip in self.device_moving:
                                            self.device_moving[device_ip] = False
                                        if device_ip in self.device_movement_start:
                                            del self.device_movement_start[device_ip]
                                    
                                    # Update previous status
                                    previous_monitor_status[device_id] = device_monitor_status
                                
                                if device_monitor_status == 'running':
                                    running_devices.append(device)
                                else:
                                    logger.debug(f"Skipping device {device.get('_id')} with status: {device.get('monitorStatus')}")
                            
                            # Process all running devices in parallel so one device's dyn_wait sleep does not block others.
                            if running_devices:
                                results = await asyncio.gather(
                                    *[self.process_taubenschiesser_device(d) for d in running_devices],
                                    return_exceptions=True
                                )
                                for idx, r in enumerate(results):
                                    if isinstance(r, Exception):
                                        d = running_devices[idx]
                                        logger.error(
                                            f"process_taubenschiesser_device failed for "
                                            f"{d.get('name', d.get('_id'))}: {r}"
                                        )
                            
                            # Dynamic sleep: wake (at latest) when the next device is allowed to move
                            now = datetime.now()
                            for device in devices:
                                if device.get('monitorStatus') != 'running':
                                    continue
                                taubenschiesser_config = device.get('taubenschiesser', {})
                                device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
                                if not device_ip or device_ip not in self.device_last_moved:
                                    continue
                                actions = device.get('actions', {}) or {}
                                taub_cfg = device.get('taubenschiesser', {}) or {}

                                # Use dynamic wait threshold (seconds) to schedule the next wake-up.
                                # Source of truth for max cap: taubenschiesser.maxWaitBetweenMovesSeconds (fallback: actions.waitBetweenMovesSeconds).
                                raw_max = taub_cfg.get('maxWaitBetweenMovesSeconds')
                                if raw_max is None:
                                    raw_max = actions.get('waitBetweenMovesSeconds', 20)
                                max_threshold = max(5, min(300, int(raw_max) if isinstance(raw_max, (int, float)) else 20))

                                dyn = self.device_dynamic_wait_threshold.get(device_ip, 0)
                                try:
                                    dyn = int(dyn)
                                except Exception:
                                    dyn = 0
                                dyn = max(0, min(max_threshold, dyn))

                                last_moved = self.device_last_moved[device_ip]
                                time_since = (now - last_moved).total_seconds()

                                # If we've hit max, the device will "hold" and only re-analyze after max_threshold seconds.
                                target_wait = max_threshold if dyn >= max_threshold else dyn
                                due_in = target_wait - time_since

                                if due_in <= 0:
                                    sleep_seconds = min(sleep_seconds, 0.5)
                                else:
                                    sleep_seconds = min(sleep_seconds, max(0.5, due_in))
                        elif response.status == 429:
                            logger.warning("Rate limited, waiting longer...")
                            await asyncio.sleep(60)  # Wait 1 minute if rate limited
                            continue
                        else:
                            logger.error(f"API error: {response.status}")
                
                await asyncio.sleep(sleep_seconds)
                
            except Exception as e:
                logger.error(f"Error in taubenschiesser control loop: {e}")
                await asyncio.sleep(30)
    
    async def process_taubenschiesser_device(self, device: Dict):
        """Process a single Taubenschiesser device"""
        try:
            device_id = device.get('_id') or device.get('deviceId')
            layout = self.device_layout(device)
            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            logger.info(f"🔍 Processing device {device_ip} (ID: {device_id})")
            # Log only essential device info
            actions = device.get('actions', {})
            logger.info(
                f"📋 Device: {device.get('name', 'Unknown')} | IP: {device_ip} | "
                f"Status: {device.get('status', 'unknown')} | Mode: {actions.get('mode', 'unknown')} | "
                f"Layout: {layout}"
            )

            if not self.layout_has_motion(device):
                logger.info(f"📷 Layout cam_only — skip motion/shoot loop for device {device_id}")
                return
            
            if not device_ip:
                logger.warning("❌ No device IP found")
                return
            
            # Check if device is offline - skip processing if offline
            if device.get('status') == 'offline':
                logger.info(f"📴 Device {device_ip} is offline, skipping all processing")
                return
            
            # First time we see this device: set last_moved to 25s ago so we move immediately
            if device_ip not in self.device_last_moved:
                logger.info(f"ℹ️ Device {device_ip} first run - setting last_moved to trigger first movement")
                self.device_last_moved[device_ip] = datetime.now() - timedelta(seconds=25)
            
            # Check if device is moving
            if self.device_moving.get(device_ip, False):
                # Check if movement has been going on too long (timeout)
                movement_start = self.device_movement_start.get(device_ip)
                if movement_start:
                    movement_duration = (datetime.now() - movement_start).total_seconds()
                    if movement_duration > 30:  # 30 second timeout
                        logger.warning(f"⏰ Device {device_ip} movement timeout ({movement_duration:.1f}s) - forcing continue")
                        self.device_moving[device_ip] = False
                        del self.device_movement_start[device_ip]
                    else:
                        logger.info(f"⏸️ Device {device_ip} is moving ({movement_duration:.1f}s), skipping")
                        await self.send_monitor_event(device, 'device_busy', {
                            'message': f'Device bewegt sich noch ({movement_duration:.1f}s)',
                            'duration': movement_duration
                        })
                        return
                else:
                    logger.info(f"⏸️ Device {device_ip} is moving, skipping")
                    await self.send_monitor_event(device, 'device_busy', {
                        'message': 'Device bewegt sich noch'
                    })
                    return
            
            # Note: Device active check is handled by monitorStatus field
            # Devices with monitorStatus != 'running' are already filtered out
            
            # Check sleep mode
            if device.get('sleep', False):
                logger.info(f"⏸️ Device {device_ip} in sleep mode")
                return
            
            # Check if it's time to move (dynamic wait since last completed move)
            last_moved = self.device_last_moved.get(device_ip)
            time_since_last_moved = (datetime.now() - last_moved).total_seconds() if last_moved else 0
            actions = device.get('actions', {}) or {}
            taub_cfg = device.get('taubenschiesser', {}) or {}
            # New source of truth: device settings
            raw_max_threshold = taub_cfg.get('maxWaitBetweenMovesSeconds')
            # Backward compatibility: old route/actions setting
            if raw_max_threshold is None:
                raw_max_threshold = actions.get('waitBetweenMovesSeconds', 20)
            max_threshold = max(5, min(300, int(raw_max_threshold) if isinstance(raw_max_threshold, (int, float)) else 20))

            current_threshold = self.device_dynamic_wait_threshold.get(device_ip, 0)
            try:
                current_threshold = int(current_threshold)
            except Exception:
                current_threshold = 0
            current_threshold = max(0, min(max_threshold, current_threshold))
            self.device_dynamic_wait_threshold[device_ip] = current_threshold

            # If we reached max threshold, hold position and keep analyzing periodically (no movement)
            if current_threshold >= max_threshold:
                if time_since_last_moved > max_threshold:
                    logger.info(f"🧍 Holding position at max wait={max_threshold}s. Re-analyzing (no move).")
                    wait_iso = self._wait_started_at_iso(device_ip)
                    await self.send_monitor_event(device, 'device_waiting', {
                        'message': f'Halte Position (max {max_threshold}s). Prüfe erneut...',
                        'wait_started_at': wait_iso,
                        'threshold': max_threshold,
                        'max_threshold': max_threshold,
                        'dynamic_threshold': current_threshold,
                        'holding': True
                    })
                    await self.analyze_after_movement(device)
                    # After hold re-analysis:
                    # - If CV detected birds, `analyze_frame_for_birds()` resets dyn to 0 -> keep holding.
                    # - If no birds were found, release hold and move again.
                    post_dyn = self.device_dynamic_wait_threshold.get(device_ip, current_threshold)
                    try:
                        post_dyn = int(post_dyn)
                    except Exception:
                        post_dyn = current_threshold

                    if post_dyn == 0:
                        # Birds found: schedule next eligibility from now, avoid immediate move.
                        logger.info(
                            f"🧍‍♂️ Hold re-analysis result: birds detected (post_dyn={post_dyn}) -> keep holding"
                        )
                        self.device_last_moved[device_ip] = datetime.now()
                        return

                    # No birds: dyn is still at max -> time is up, move next.
                    logger.info(
                        f"🚀 Hold re-analysis result: no birds (post_dyn={post_dyn}) -> moving now"
                    )
                    await self.move_device(device, time_since_last_moved)
                    return
                else:
                    logger.info(f"⏳ Holding at max wait {max_threshold}s (current: {time_since_last_moved:.1f}s)")
                    wait_iso = self._wait_started_at_iso(device_ip)
                    await self.send_monitor_event(device, 'device_waiting', {
                        'message': f'Halte Position (Warte {time_since_last_moved:.1f}s / {max_threshold}s)',
                        'wait_started_at': wait_iso,
                        'threshold': max_threshold,
                        'max_threshold': max_threshold,
                        'dynamic_threshold': current_threshold,
                        'holding': True
                    })
                return

            if time_since_last_moved > current_threshold:
                await self.move_device(device, time_since_last_moved)
            else:
                logger.debug(
                    f"⏳ {device_ip}: not yet eligible to move "
                    f"(time_since={time_since_last_moved:.1f}s <= threshold={current_threshold}s)"
                )
            
        except Exception as e:
            logger.error(f"Error processing device {device.get('deviceId', 'unknown')}: {e}")
    
    async def move_device(self, device: Dict, time_since_last_seen: float = None):
        """Move a Taubenschiesser device"""
        try:
            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            if not device_ip:
                logger.error("❌ No device IP found in taubenschiesser configuration")
                return
            
            # Check if device has route configured
            actions = device.get('actions', {})
            mode = actions.get('mode', 'impulse')
            route_coordinates = actions.get('route', {}).get('coordinates', [])
            
            if mode == 'route' and route_coordinates:
                await self.move_device_route(device, time_since_last_seen)
            else:
                await self.move_device_step(device, time_since_last_seen)
                
        except Exception as e:
            logger.error(f"Error moving device: {e}")
    
    async def move_device_step(self, device: Dict, time_since_last_seen: float = None):
        """Move device step by step"""
        device_ip = None
        completed_move = False
        analysis_finished = False
        try:
            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            if not device_ip:
                logger.error("❌ xNo device IP found in taubenschiesser configuration")
                return
            
            # Get step size from actions or use default
            actions = device.get('actions', {})
            step_size = actions.get('basicStep', 40)
            
            # Send movement event
            await self.send_monitor_event(device, 'device_moving', {
                'message': f'Device bewegt sich (Impulse: {step_size} Schritte)',
                'step_size': step_size,
                'movement_type': 'impulse'
            })
            
            # Send impulse command via MQTT
            command = {
                "type": "impulse",
                "position": {
                    "rot": step_size,
                    "tilt": 0
                },
                "speed": 0,
                "bounce": False
            }
            
            topic = f"taubenschiesser/{device_ip}"
            
            # Get user-specific MQTT client
            owner_id = device.get('owner')
            mqtt_client = await self.get_mqtt_client_for_user(owner_id)
            
            if mqtt_client:
                mqtt_client.publish(topic, json.dumps(command))
                # Mark device as moving and set start time
                self.device_moving[device_ip] = True
                self.device_movement_start[device_ip] = datetime.now()
                logger.info(f"✅ Sent MQTT command to topic '{topic}': {json.dumps(command)}")
            else:
                logger.warning(f"No MQTT client available for user {owner_id}, skipping command")
            
            # Create combined log message
            if time_since_last_seen is not None:
                logger.info(f"🚀 Moving device {device_ip} - no activity for {time_since_last_seen:.1f}s 📍 Impulse: {step_size} steps (user: {owner_id})")
            else:
                logger.info(f"📍 Sent impulse command to device {device_ip}: {step_size} steps (user: {owner_id})")
            
            # Wait for movement to complete before analyzing
            await self.wait_for_movement_complete(device_ip)
            completed_move = True
            
            # Send movement complete event
            await self.send_monitor_event(device, 'device_stopped', {
                'message': 'Device hat Bewegung beendet'
            })
            
            # Wait for camera/device to stabilize (configurable per device)
            stabilize_ms = device.get('taubenschiesser', {}).get('stabilizeTimeMs', 500)
            try:
                stabilize_s = max(0.0, float(stabilize_ms) / 1000.0)
            except Exception:
                stabilize_s = 0.5

            logger.info(f"⏱️ Waiting {stabilize_s}s for device {device_ip} to stabilize...")
            await self.send_monitor_event(device, 'device_stabilizing', {
                'message': f'Warte {stabilize_s}s bis Kamera stabilisiert...',
                'wait_time': stabilize_s
            })
            await asyncio.sleep(stabilize_s)
            analysis_finished = await self.analyze_after_movement(device, from_completed_move=True)
        except Exception as e:
            logger.error(f"Error moving device step: {e}")
            analysis_finished = False
        finally:
            # If analyze+dyn_wait did not run, still stamp last_moved so we don't spin.
            if completed_move and device_ip and not analysis_finished:
                self.device_last_moved[device_ip] = datetime.now()
                logger.info(f"✅ Move complete for device {device_ip} (analysis/dyn_wait skipped) — last_moved set")
    
    def apply_position_inversion(self, device: Dict, rotation: int, tilt: int) -> Tuple[int, int]:
        """
        Apply position inversion if enabled in device settings.
        Returns inverted values (180 - value) if inversion is enabled, otherwise original values.
        
        Args:
            device: Device configuration dictionary
            rotation: Original rotation value
            tilt: Original tilt value
            
        Returns:
            Tuple of (rotation, tilt) with inversion applied if enabled
        """
        taubenschiesser_config = device.get('taubenschiesser', {})
        if isinstance(taubenschiesser_config, dict):
            invert_rotation = taubenschiesser_config.get('invertRotation', False)
            invert_tilt = taubenschiesser_config.get('invertTilt', False)
            
            if invert_rotation:
                rotation = 180 - rotation
            if invert_tilt:
                tilt = 180 - tilt
        
        return rotation, tilt

    def get_arrived_route_index(self, device_ip: Optional[str], route_len: int = 0) -> int:
        """Route index where the device last arrived (for zoom/save/shoot).

        Prefer device_route_at over movement_queue: after a move cycle, movement_queue
        already points at the *next* waypoint while the camera is still at the previous one
        (e.g. hold re-analysis without moving).
        """
        if not device_ip:
            return 0
        if device_ip in self.device_route_at:
            idx = int(self.device_route_at[device_ip])
        else:
            idx = int(self.movement_queue.get(device_ip, 0))
        if route_len > 0:
            return idx % route_len
        return idx

    async def move_device_route(self, device: Dict, time_since_last_seen: float = None):
        """Move device along configured route"""
        device_ip = None
        completed_move = False
        analysis_finished = False
        route_index = 0
        route_coordinates: List = []
        try:
            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            if not device_ip:
                logger.error("❌ No device IP found in taubenschiesser configuration")
                return
            
            actions = device.get('actions', {})
            route_coordinates = actions.get('route', {}).get('coordinates', [])
            
            if not route_coordinates:
                logger.warning(f"No route coordinates configured for device {device_ip}")
                return
            
            # Get current route position (this would need to be tracked)
            route_index = self.movement_queue.get(device_ip, 0)
            route_item = route_coordinates[route_index]
            
            # Get original rotation and tilt values
            original_rotation = route_item.get('rotation', 0)
            original_tilt = route_item.get('tilt', 0)
            
            # Apply position inversion if enabled
            rotation, tilt = self.apply_position_inversion(device, original_rotation, original_tilt)
            
            # Send movement event
            await self.send_monitor_event(device, 'device_moving', {
                'message': f'Device bewegt sich zu Route-Punkt {route_index + 1}/{len(route_coordinates)}',
                'rotation': rotation,
                'tilt': tilt,
                'route_index': route_index,
                'total_points': len(route_coordinates),
                'movement_type': 'route'
            })
            
            # Send move command
            command = {
                "type": "move",
                "position": {
                    "rot": rotation,
                    "tilt": tilt
                },
                "speed": 0
            }
            
            topic = f"taubenschiesser/{device_ip}"
            
            # Get user-specific MQTT client
            owner_id = device.get('owner')
            mqtt_client = await self.get_mqtt_client_for_user(owner_id)
            
            if mqtt_client:
                mqtt_client.publish(topic, json.dumps(command))
                # Mark device as moving and set start time
                self.device_moving[device_ip] = True
                self.device_movement_start[device_ip] = datetime.now()
            else:
                logger.warning(f"No MQTT client available for user {owner_id}, skipping command")
            
            # Create combined log message
            if time_since_last_seen is not None:
                logger.info(f"🚀 Moving device {device_ip} - no activity for {time_since_last_seen:.1f}s 📍 Route: rotation={rotation}, tilt={tilt} (user: {owner_id})")
            else:
                logger.info(f"📍 Sent route command to device {device_ip}: rotation={rotation}, tilt={tilt} (user: {owner_id})")
            
            # Wait for movement to complete before analyzing
            await self.wait_for_movement_complete(device_ip)
            completed_move = True
            # Remember physical route point before queue advances to the next waypoint
            self.device_route_at[device_ip] = route_index
            
            # Send movement complete event
            await self.send_monitor_event(device, 'device_stopped', {
                'message': f'Device erreichte Route-Punkt {route_index + 1}'
            })
            
            # Wait for camera/device to stabilize (configurable per device)
            stabilize_ms = device.get('taubenschiesser', {}).get('stabilizeTimeMs', 500)
            try:
                stabilize_s = max(0.0, float(stabilize_ms) / 1000.0)
            except Exception:
                stabilize_s = 0.5

            logger.info(f"⏱️ Waiting {stabilize_s}s for device {device_ip} to stabilize...")
            await self.send_monitor_event(device, 'device_stabilizing', {
                'message': f'Warte {stabilize_s}s bis Kamera stabilisiert...',
                'wait_time': stabilize_s
            })
            await asyncio.sleep(stabilize_s)
            analysis_finished = await self.analyze_after_movement(device, from_completed_move=True)
        except Exception as e:
            logger.error(f"Error moving device route: {e}")
            analysis_finished = False
        finally:
            if completed_move and device_ip:
                try:
                    if route_coordinates:
                        self.movement_queue[device_ip] = (route_index + 1) % len(route_coordinates)
                except Exception:
                    pass
                if not analysis_finished:
                    self.device_last_moved[device_ip] = datetime.now()
                    logger.info(f"✅ Route move complete for device {device_ip} (analysis/dyn_wait skipped) — last_moved set")
    
    async def wait_for_movement_complete(self, device_ip: str, timeout: int = 30):
        """Wait for device to complete movement via MQTT or timeout"""
        try:
            logger.info(f"⏳ Waiting for device {device_ip} to complete movement...")
            start_time = datetime.now()
            
            while True:
                # Check if movement is complete (MQTT reported moving=false)
                if not self.device_moving.get(device_ip, False):
                    elapsed = (datetime.now() - start_time).total_seconds()
                    logger.info(f"✅ Device {device_ip} movement complete after {elapsed:.1f}s")
                    return
                
                # Check timeout
                elapsed = (datetime.now() - start_time).total_seconds()
                if elapsed >= timeout:
                    logger.warning(f"⏰ Movement timeout ({timeout}s) reached for device {device_ip}")
                    # Clear movement status on timeout
                    self.device_moving[device_ip] = False
                    if device_ip in self.device_movement_start:
                        del self.device_movement_start[device_ip]
                    return
                
                # Wait a bit before checking again
                await asyncio.sleep(0.5)
                
        except Exception as e:
            logger.error(f"Error waiting for movement complete: {e}")
    
    async def send_monitor_event(self, device: Dict, event_type: str, data: Dict):
        """Send live monitoring event to server"""
        try:
            device_id = device.get('_id') or device.get('deviceId')
            taub_cfg = device.get('taubenschiesser', {}) or {}
            actions = device.get('actions', {}) or {}
            device_ip = taub_cfg.get('ip') if isinstance(taub_cfg, dict) else None

            # Always attach dynamic wait info so UIs/HA can show it even when the last event isn't device_waiting.
            try:
                raw_max = taub_cfg.get('maxWaitBetweenMovesSeconds')
                if raw_max is None:
                    raw_max = actions.get('waitBetweenMovesSeconds', 20)
                max_threshold = max(5, min(300, int(raw_max) if isinstance(raw_max, (int, float)) else 20))
                dyn = self.device_dynamic_wait_threshold.get(device_ip, 0) if device_ip else 0
                try:
                    dyn = int(dyn)
                except Exception:
                    dyn = 0
                dyn = max(0, min(max_threshold, dyn))
                if isinstance(data, dict):
                    data.setdefault('dynamic_threshold', dyn)
                    data.setdefault('max_threshold', max_threshold)
                    data.setdefault('holding', dyn >= max_threshold)
                    we = self._wait_elapsed_seconds(device_ip)
                    if we is not None:
                        data.setdefault('wait_elapsed_seconds', we)
            except Exception:
                pass
            
            event_data = {
                'deviceId': device_id,
                'eventType': event_type,
                'data': data,
                'timestamp': datetime.now().isoformat()
            }
            
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.api_url}/api/hardware/monitor-event",
                    json=event_data,
                    headers=headers
                ) as response:
                    if response.status != 200:
                        logger.warning(f"Failed to send monitor event {event_type}: {response.status}")
                        
        except Exception as e:
            logger.error(f"Error sending monitor event: {e}")

    async def send_device_telemetry(self, device_ip: str, watertank: bool):
        """Forward MQTT-derived telemetry to API (in-memory, not persisted in MongoDB)."""
        try:
            headers = {'Authorization': f'Bearer {self.service_token}'}
            payload = {
                'deviceIp': device_ip,
                'watertank': watertank,
                'timestamp': datetime.now().isoformat()
            }
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.api_url}/api/hardware/device-telemetry",
                    json=payload,
                    headers=headers
                ) as response:
                    if response.status != 200:
                        logger.warning(
                            f"Failed to send device telemetry for {device_ip}: {response.status}"
                        )
        except Exception as e:
            logger.error(f"Error sending device telemetry: {e}")
    
    async def send_position_update(self, device_ip: str, rotation: int, tilt: int):
        """Send device position update to server for real-time display"""
        try:
            # Find device by IP
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.get(f"{self.api_url}/api/devices", headers=headers) as response:
                    if response.status == 200:
                        devices = await response.json()
                        device = next((d for d in devices if d.get('taubenschiesser', {}).get('ip') == device_ip), None)
                        
                        if device:
                            device_id = device.get('_id')
                            
                            # Send position update event
                            position_data = {
                                'deviceId': device_id,
                                'eventType': 'device_position',
                                'data': {
                                    'rotation': rotation,
                                    'tilt': tilt,
                                    'timestamp': datetime.now().isoformat()
                                },
                                'timestamp': datetime.now().isoformat()
                            }
                            
                            async with session.post(
                                f"{self.api_url}/api/hardware/monitor-event",
                                json=position_data,
                                headers=headers
                            ) as pos_response:
                                if pos_response.status != 200:
                                    logger.debug(f"Failed to send position update: {pos_response.status}")
                        
        except Exception as e:
            logger.debug(f"Error sending position update: {e}")

    def _iso_utc_z(self, dt: Optional[datetime] = None) -> str:
        """UTC instant as RFC 3339 with Z — unambiguous for browser Date.parse (fixes TZ skew, e.g. ~7200s)."""
        if dt is None:
            t = datetime.now(timezone.utc)
        elif dt.tzinfo is None:
            # Naive = local wall time of this process; .timestamp() maps correctly in any TZ.
            t = datetime.fromtimestamp(dt.timestamp(), tz=timezone.utc)
        else:
            t = dt.astimezone(timezone.utc)
        return t.isoformat().replace("+00:00", "Z")

    def _wait_started_at_iso(self, device_ip: Optional[str]) -> str:
        """Anchor for wait display = scheduler clock (device_last_moved), same as log 'current: Xs'."""
        if not device_ip:
            return self._iso_utc_z(None)
        lm = self.device_last_moved.get(device_ip)
        return self._iso_utc_z(lm) if lm else self._iso_utc_z(None)

    def _wait_elapsed_seconds(self, device_ip: Optional[str]) -> Optional[float]:
        """Elapsed since last_moved — matches control-loop timing vs dyn/max."""
        if not device_ip:
            return None
        lm = self.device_last_moved.get(device_ip)
        if lm is None:
            return None
        return max(0.0, (datetime.now() - lm).total_seconds())

    async def _emit_device_waiting_snapshot(self, device: Dict) -> None:
        """
        Send device_waiting immediately after dyn is known (same payload the UI needs for Wartezeit).
        Must run right after cv_analysis_complete / dyn update — before save_detection_to_db or trigger_shoot,
        so the dashboard is not stuck on the analysis chip until slow I/O finishes.
        wait_started_at is current time (post-analysis wait), not device_last_moved.
        """
        taubenschiesser_config = device.get('taubenschiesser', {})
        device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
        if not device_ip:
            return

        actions = device.get('actions', {}) or {}
        taub_cfg = device.get('taubenschiesser', {}) or {}
        raw_max = taub_cfg.get('maxWaitBetweenMovesSeconds')
        if raw_max is None:
            raw_max = actions.get('waitBetweenMovesSeconds', 20)
        max_threshold = max(5, min(300, int(raw_max) if isinstance(raw_max, (int, float)) else 20))

        dyn = self.device_dynamic_wait_threshold.get(device_ip, 0)
        try:
            dyn = int(dyn)
        except Exception:
            dyn = 0
        dyn = max(0, min(max_threshold, dyn))

        holding = dyn >= max_threshold and max_threshold > 0
        threshold = max_threshold if holding else dyn

        logger.info(
            f"📣 Emitting immediate device_waiting snapshot after analysis: "
            f"device={device_ip}, holding={holding}, dyn={dyn}s, threshold={threshold}s, max={max_threshold}s"
        )
        # Post-analysis wait window: anchor "now" so UI elapsed starts ~0 (not time since last move).
        wait_started_at = self._iso_utc_z(None)
        await self.send_monitor_event(device, 'device_waiting', {
            'message': (
                f'{"Halte Position" if holding else "Warte"}: Ziel {threshold}s '
                f'(dyn {dyn}s / max {max_threshold}s)'
            ),
            'wait_started_at': wait_started_at,
            'threshold': threshold,
            'max_threshold': max_threshold,
            'dynamic_threshold': dyn,
            'holding': holding,
        })

    async def _dyn_wait_after_move_analysis(self, device: Dict) -> None:
        """
        After analysis: sleep dyn_wait seconds (device_waiting was already sent from analyze_frame).
        Sets device_last_moved so the next process_taubenschiesser_device iteration can move again.
        """
        taubenschiesser_config = device.get('taubenschiesser', {})
        device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
        if not device_ip:
            return

        actions = device.get('actions', {}) or {}
        taub_cfg = device.get('taubenschiesser', {}) or {}
        raw_max = taub_cfg.get('maxWaitBetweenMovesSeconds')
        if raw_max is None:
            raw_max = actions.get('waitBetweenMovesSeconds', 20)
        max_threshold = max(5, min(300, int(raw_max) if isinstance(raw_max, (int, float)) else 20))

        dyn = self.device_dynamic_wait_threshold.get(device_ip, 0)
        try:
            dyn = int(dyn)
        except Exception:
            dyn = 0
        dyn = max(0, min(max_threshold, dyn))

        holding = dyn >= max_threshold and max_threshold > 0
        threshold = max_threshold if holding else dyn

        logger.info(f"⏳ dyn_wait: sleep {dyn}s (threshold={threshold}s, max={max_threshold}s) for device {device_ip}")
        await asyncio.sleep(float(dyn))

        # Next move when time_since_last_moved > current_threshold (same dyn value until next analysis updates it)
        self.device_last_moved[device_ip] = datetime.now() - timedelta(seconds=threshold + 1)

    async def analyze_after_movement(self, device: Dict, from_completed_move: bool = False) -> bool:
        """Analyze camera after movement - supports both Tapo and Raspberry Pi cameras.
        If from_completed_move is True, after analysis we sleep dyn_wait (device_waiting already sent in analyze_frame).
        Returns True if analysis path completed and dyn-wait ran when from_completed_move; False on early exit / error."""
        try:
            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None

            if not self.layout_has_cameras(device):
                logger.info(f"🎯 Layout motion_only — skip image analysis for {device_ip}")
                if from_completed_move:
                    await self._dyn_wait_after_move_analysis(device)
                    return True
                return False
            
            # Send event: Starting analysis
            await self.send_monitor_event(device, 'analysis_started', {
                'device_ip': device_ip,
                'message': 'Starting image analysis'
            })
            
            # Early offline check - skip if device hasn't been seen recently
            last_seen = self.device_last_seen.get(device_ip)
            if not last_seen:
                logger.info(f"ℹ️ Device {device_ip} not seen via MQTT yet - skipping image analysis")
                return False
            
            time_since_last_seen = (datetime.now() - last_seen).total_seconds()
            if time_since_last_seen > 30:  # 30 second offline threshold
                logger.info(f"⏰ Device {device_ip} timeout reached ({time_since_last_seen:.1f}s since last message), continuing with image analysis")
                # Don't return - continue with image analysis after timeout
            
            if self._detection_cameras(device):
                await self._analyze_configured_cameras(device)
                if from_completed_move:
                    await self._dyn_wait_after_move_analysis(device)
                return True

            # Prefer Master from cameras[]; fall back to legacy camera
            camera_config, master_cam = self._resolve_detection_camera(device)
            if master_cam:
                # FOV / angle helpers read device.camera — keep aligned with Master
                device = {**device, 'camera': {**(device.get('camera') or {}), **camera_config}}
                logger.info(
                    f"📷 Detection uses Master camera "
                    f"'{master_cam.get('name') or master_cam.get('type')}' "
                    f"({camera_config.get('type')})"
                )

            camera_type = camera_config.get('type')
            use_local_image = camera_config.get('useLocalImage', False)
            local_image_path = camera_config.get('localImagePath', '')

            tapo_config = camera_config.get('tapo', {}) or {}
            has_tapo = bool(
                tapo_config.get('ip')
                and tapo_config.get('username')
                and tapo_config.get('password')
            )
            pi_config = camera_config.get('raspberryPi') or {}
            esp_config = camera_config.get('esp32P4') or {}
            has_raspberry_pi = bool(
                (pi_config and pi_config.get('ip'))
                or (esp_config and esp_config.get('ip'))
            )
            has_direct = bool(camera_config.get('directUrl'))

            # YOLO / Aim: Master only (single-camera path)
            if use_local_image and local_image_path:
                logger.info(f"📁 Using local image file for device {device_ip}: {local_image_path}")
                await self.send_monitor_event(device, 'image_source', {
                    'source': 'local',
                    'path': local_image_path
                })
                original_frame = await self.load_local_image(local_image_path)
                if original_frame is not None:
                    await self.process_single_camera(device, original_frame, 'local')
                else:
                    return False
            elif camera_type == 'esp32-p4' and (esp_config.get('ip') or pi_config.get('ip')):
                await self.analyze_raspberry_pi_camera(
                    device, device_ip, camera_config, camera_label='esp32-p4'
                )
            elif camera_type == 'raspberry-pi' and has_raspberry_pi:
                await self.analyze_raspberry_pi_camera(
                    device, device_ip, camera_config, camera_label='raspberry-pi'
                )
            elif camera_type == 'tapo' and has_tapo:
                await self.analyze_tapo_camera(device, device_ip, camera_config)
            elif camera_type == 'direct' and has_direct:
                rtsp_url = camera_config.get('directUrl')
                logger.info(f"Using direct RTSP for Master detection on device {device_ip}")
                await self.send_monitor_event(device, 'image_source', {
                    'source': 'direct',
                    'camera_label': 'direct'
                })
                # Direct URL: do not use device-image (master-only helper)
                original_frame = await self.capture_frame(rtsp_url, device_id=None)
                if original_frame is not None:
                    await self.process_single_camera(device, original_frame, 'direct', 'direct')
                else:
                    return False
            elif has_raspberry_pi and not has_tapo:
                label = 'esp32-p4' if (esp_config.get('ip') and not pi_config.get('ip')) else 'raspberry-pi'
                await self.analyze_raspberry_pi_camera(
                    device, device_ip, camera_config, camera_label=label
                )
            elif has_tapo:
                await self.analyze_tapo_camera(device, device_ip, camera_config)
            else:
                logger.warning(f"No camera configured for device {device_ip}")
                await self.send_monitor_event(device, 'error', {
                    'message': 'No camera configured'
                })
                return False

            if from_completed_move:
                await self._dyn_wait_after_move_analysis(device)
            return True
                
        except Exception as e:
            logger.error(f"Error analyzing after movement: {e}")
            await self.send_monitor_event(device, 'error', {
                'message': str(e)
            })
            return False
    
    async def analyze_tapo_camera(self, device: Dict, device_ip: str, camera_config: Dict, camera_label: str = 'tapo'):
        """Analyze Tapo camera"""
        try:
            tapo_config = camera_config.get('tapo', {})
            tapo_ip = tapo_config.get('ip')
            tapo_username = tapo_config.get('username')
            tapo_password = tapo_config.get('password')
            tapo_stream = tapo_config.get('stream', 'stream1')
            
            if not (tapo_ip and tapo_username and tapo_password):
                logger.warning(f"Tapo camera configuration incomplete for device {device_ip}")
                return
            
            # Construct RTSP URL for Tapo camera
            rtsp_url = f"rtsp://{tapo_username}:{tapo_password}@{tapo_ip}:554/{tapo_stream}"
            logger.info(f"Using Tapo camera RTSP URL for device {device_ip}")
            await self.send_monitor_event(device, 'image_source', {
                'source': 'tapo',
                'ip': tapo_ip,
                'stream': tapo_stream,
                'camera_label': camera_label
            })
            
            # Capture frame from RTSP camera
            logger.info(f"📷 Attempting to capture frame from Tapo camera: {device_ip}")
            await self.send_monitor_event(device, 'capturing_image', {
                'message': 'Capturing image from Tapo camera',
                'camera': 'tapo'
            })
            # Use device_id if available to use API endpoint (same as Dashboard)
            device_id = device.get('_id') or device.get('id')
            original_frame = await self.capture_frame(rtsp_url, device_id=device_id)
            
            if original_frame is not None:
                await self.process_single_camera(device, original_frame, 'tapo', camera_label)
            else:
                logger.warning(f"❌ Could not capture frame from Tapo camera for device {device_ip}")
                await self.send_monitor_event(device, 'error', {
                    'message': 'Could not capture frame from Tapo camera',
                    'camera': 'tapo'
                })
                
        except Exception as e:
            logger.error(f"Error analyzing Tapo camera: {e}")
            await self.send_monitor_event(device, 'error', {
                'message': f'Tapo camera error: {str(e)}',
                'camera': 'tapo'
            })
    
    async def analyze_raspberry_pi_camera(self, device: Dict, device_ip: str, camera_config: Dict, camera_label: str = 'raspberry-pi'):
        """Analyze PiCam or ESP-P4 Cam (identical HTTP still API)."""
        try:
            if camera_label == 'esp32-p4':
                pi_config = camera_config.get('esp32P4') or camera_config.get('raspberryPi') or {}
            else:
                pi_config = camera_config.get('raspberryPi') or camera_config.get('esp32P4') or {}
            pi_ip = pi_config.get('ip')
            pi_port = pi_config.get('port', 8080)
            pi_endpoint = pi_config.get('endpoint', '/image.jpg')
            pi_flip = pi_config.get('flip', False)
            pi_angle = pi_config.get('angle', 0)
            # Geräte-Bild-Einstellungen (Defaults match UI: square + 640)
            pi_square = bool(pi_config.get('square', True))
            pi_resolution = pi_config.get('resolution')
            
            if not pi_ip:
                logger.warning(f"HTTP still camera IP not configured for device {device_ip} ({camera_label})")
                return
            
            # Resolve hostname to IP if needed (in case hostname is used instead of IP)
            resolved_ip = pi_ip
            try:
                # Check if it's already an IP address
                socket.inet_aton(pi_ip)
            except socket.error:
                # It's a hostname, try to resolve it
                try:
                    resolved_ip = socket.gethostbyname(pi_ip)
                    logger.debug(f"Resolved hostname {pi_ip} to IP {resolved_ip}")
                except socket.gaierror as e:
                    logger.warning(f"Could not resolve hostname {pi_ip}: {e}, using as-is")
                    resolved_ip = pi_ip
            
            # Camera returns the device resolution. Zoom stays on the waypoint images.
            resolution_param = self._device_resolution_param(pi_resolution)

            # Build URL with query parameters (flip, angle, square, resolution)
            base_url = f"http://{resolved_ip}:{pi_port}{pi_endpoint}"
            query_params = []
            if pi_flip:
                query_params.append("flip=true")
            if isinstance(pi_angle, (int, float)) and pi_angle not in (0, 0.0):
                query_params.append(f"angle={pi_angle}")
            query_params.append("square=true" if pi_square else "square=false")
            query_params.append(f"resolution={resolution_param}")
            
            image_url = f"{base_url}?{'&'.join(query_params)}" if query_params else base_url
            logger.info(f"Using {camera_label} HTTP URL for device {device_ip}: {image_url}")
            await self.send_monitor_event(device, 'image_source', {
                'source': camera_label,
                'ip': pi_ip,
                'port': pi_port,
                'endpoint': pi_endpoint,
                'camera_label': camera_label
            })
            
            logger.info(f"📷 Attempting to capture frame from {camera_label}: {device_ip}")
            await self.send_monitor_event(device, 'capturing_image', {
                'message': f'Capturing image from {camera_label}',
                'camera': camera_label
            })
            original_frame = await self.capture_frame_from_http(image_url)
            
            if original_frame is not None:
                await self.process_single_camera(device, original_frame, camera_label, camera_label)
            else:
                logger.warning(f"❌ Could not capture frame from {camera_label} for device {device_ip}")
                await self.send_monitor_event(device, 'error', {
                    'message': f'Could not capture frame from {camera_label}',
                    'camera': camera_label
                })
                
        except Exception as e:
            logger.error(f"Error analyzing Raspberry Pi camera: {e}")
            await self.send_monitor_event(device, 'error', {
                'message': f'Raspberry Pi camera error: {str(e)}',
                'camera': 'raspberry-pi'
            })
    
    def get_route_zoom_factor(self, device: Dict) -> float:
        """Current route zoom factor (1.0 if not in route mode / unavailable)."""
        try:
            actions = device.get('actions', {}) or {}
            if actions.get('mode') != 'route':
                return 1.0
            route_coordinates = actions.get('route', {}).get('coordinates', []) or []
            if not route_coordinates:
                return 1.0
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            route_index = self.get_arrived_route_index(device_ip, len(route_coordinates))
            if route_index >= len(route_coordinates):
                return 1.0
            zoom = float(route_coordinates[route_index].get('zoom') or 1.0)
            return max(1.0, zoom)
        except (TypeError, ValueError):
            return 1.0

    @staticmethod
    def _device_resolution_param(resolution) -> str:
        """Resolution query for the camera. The configured device value, unchanged."""
        text = str(resolution).strip() if resolution is not None else ''
        return text or str(DETECTION_INPUT_SIZE)

    @staticmethod
    def _parse_resolution_side(resolution, default: int = DETECTION_INPUT_SIZE) -> int:
        """Parse configured resolution to a single side length (min for WxH)."""
        if resolution is None:
            return default
        text = str(resolution).strip().lower().replace(' ', '')
        if not text:
            return default
        try:
            if 'x' in text:
                w_str, h_str = text.split('x', 1)
                return max(1, min(int(w_str), int(h_str)))
            return max(1, int(text))
        except (TypeError, ValueError):
            return default

    @classmethod
    def _resolution_query_for_capture(
        cls,
        resolution,
        square: bool,
        zoom_factor: float = 1.0,
    ) -> str:
        """
        Build resolution query from device settings.
        Empty/missing → 640. With zoom>1, scale so local crop keeps configured base size.
        """
        zoom = max(1.0, float(zoom_factor) or 1.0)
        text = str(resolution).strip() if resolution is not None else ''
        if not text:
            text = str(DETECTION_INPUT_SIZE)

        cleaned = text.lower().replace(' ', '')
        if 'x' in cleaned and not square:
            try:
                w_str, h_str = cleaned.split('x', 1)
                width, height = int(w_str), int(h_str)
                if zoom > 1.0:
                    width = max(width, int(round(width * zoom)))
                    height = max(height, int(round(height * zoom)))
                return f"{width}x{height}"
            except (TypeError, ValueError):
                pass

        base_side = cls._parse_resolution_side(text, DETECTION_INPUT_SIZE)
        request_side = max(base_side, int(round(base_side * zoom)))
        return str(request_side)

    @staticmethod
    def _center_square_crop(frame: np.ndarray) -> np.ndarray:
        h, w = frame.shape[:2]
        side = min(h, w)
        x0 = (w - side) // 2
        y0 = (h - side) // 2
        return frame[y0:y0 + side, x0:x0 + side]

    @staticmethod
    def _resize_square(frame: np.ndarray, side: int) -> np.ndarray:
        if side <= 0:
            return frame
        if frame.shape[0] == side and frame.shape[1] == side:
            return frame
        interp = cv2.INTER_AREA if min(frame.shape[0], frame.shape[1]) > side else cv2.INTER_LINEAR
        return cv2.resize(frame, (side, side), interpolation=interp)

    @staticmethod
    def _resize_keep_aspect(frame: np.ndarray, long_side: int) -> np.ndarray:
        h, w = frame.shape[:2]
        if h <= 0 or w <= 0 or long_side <= 0:
            return frame
        current_long = max(h, w)
        if current_long == long_side:
            return frame
        scale = long_side / current_long
        new_w = max(1, int(round(w * scale)))
        new_h = max(1, int(round(h * scale)))
        interp = cv2.INTER_AREA if current_long > long_side else cv2.INTER_LINEAR
        return cv2.resize(frame, (new_w, new_h), interpolation=interp)

    def prepare_detection_frames(
        self,
        frame: np.ndarray,
        zoom_factor: float = 1.0,
        target_size: int = DETECTION_INPUT_SIZE,
        square: bool = True,
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        Prepare detection images for YOLO / DB.

        square=True:  center square crop → resize to (target×zoom) → zoom crop to target²
        square=False: keep aspect ratio → scale long side to (target×zoom) → center zoom crop

        Panorama / full-res capture paths are separate and must not use this.
        """
        zoom = max(1.0, float(zoom_factor) or 1.0)
        working_long = max(target_size, int(round(target_size * zoom)))

        if square:
            cropped = self._center_square_crop(frame)
            working = self._resize_square(cropped, working_long)
            if working_long == target_size:
                return working, working
            start = (working_long - target_size) // 2
            end = start + target_size
            zoomed = working[start:end, start:end]
            return working, zoomed

        working = self._resize_keep_aspect(frame, working_long)
        if zoom <= 1.0:
            return working, working
        wh, ww = working.shape[:2]
        crop_w = max(1, int(round(ww / zoom)))
        crop_h = max(1, int(round(wh / zoom)))
        x0 = (ww - crop_w) // 2
        y0 = (wh - crop_h) // 2
        zoomed = working[y0:y0 + crop_h, x0:x0 + crop_w]
        return working, zoomed

    def _device_square_setting(self, device: Dict, camera_source: str) -> bool:
        """Respect Geräte square on/off for HTTP still cams; Tapo/local keep square prep."""
        source = (camera_source or '').lower()
        camera = device.get('camera') or {}
        cam_type = (camera.get('type') or '').lower()
        is_http_still = (
            source in ('raspberry-pi', 'esp32-p4')
            or 'esp32' in source
            or cam_type in ('raspberry-pi', 'esp32-p4')
        )
        if not is_http_still:
            return True
        if source == 'esp32-p4' or cam_type == 'esp32-p4' or 'esp32' in source:
            cfg = camera.get('esp32P4') or camera.get('raspberryPi') or {}
        else:
            cfg = camera.get('raspberryPi') or camera.get('esp32P4') or {}
        if 'square' not in cfg or cfg.get('square') is None:
            return True
        return bool(cfg.get('square'))

    def _http_still_config(self, device: Dict, camera_source: str) -> Optional[Dict]:
        source = (camera_source or '').lower()
        camera = device.get('camera') or {}
        cam_type = (camera.get('type') or '').lower()
        is_http_still = (
            source in ('raspberry-pi', 'esp32-p4')
            or 'esp32' in source
            or cam_type in ('raspberry-pi', 'esp32-p4')
        )
        if not is_http_still:
            return None
        if source == 'esp32-p4' or cam_type == 'esp32-p4' or 'esp32' in source:
            return camera.get('esp32P4') or camera.get('raspberryPi') or {}
        return camera.get('raspberryPi') or camera.get('esp32P4') or {}

    def _device_capture_side(self, device: Dict, camera_source: str) -> int:
        """Pixel side length stored for a detection. Comes from the device camera setting."""
        cfg = self._http_still_config(device, camera_source)
        if not cfg:
            return DETECTION_INPUT_SIZE
        return self._parse_resolution_side(cfg.get('resolution'), DETECTION_INPUT_SIZE)

    async def get_model_input_size(self) -> Tuple[int, int]:
        """Input size declared by the loaded production model. Falls back to 640."""
        now = time.time()
        cached = getattr(self, '_model_input_size', None)
        if cached and now - cached[0] < 60:
            return cached[1], cached[2]
        width, height = DETECTION_INPUT_SIZE, DETECTION_INPUT_SIZE
        try:
            timeout = aiohttp.ClientTimeout(total=2)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(f"{self.cv_service_url}/config") as response:
                    if response.status == 200:
                        data = await response.json()
                        if data.get('input_width') and data.get('input_height'):
                            width = max(1, int(data['input_width']))
                            height = max(1, int(data['input_height']))
        except Exception as exc:
            logger.debug(f"Model input size unavailable, using {width}x{height}: {exc}")
        self._model_input_size = (now, width, height)
        return width, height

    @staticmethod
    def _resize_for_model(frame: np.ndarray, model_w: int, model_h: int) -> np.ndarray:
        height, width = frame.shape[:2]
        if width == model_w and height == model_h:
            return frame
        interp = cv2.INTER_AREA if width > model_w or height > model_h else cv2.INTER_LINEAR
        return cv2.resize(frame, (model_w, model_h), interpolation=interp)

    @staticmethod
    def _scale_detections_to_saved(detections: List[Dict], src_w: int, src_h: int, dst_w: int, dst_h: int) -> List[Dict]:
        """Map boxes from the model-sized frame back onto the saved device-resolution image."""
        if not detections or src_w <= 0 or src_h <= 0 or dst_w <= 0 or dst_h <= 0:
            return detections
        scale_x = dst_w / float(src_w)
        scale_y = dst_h / float(src_h)
        if scale_x == 1 and scale_y == 1:
            return detections
        for det in detections:
            bbox = det.get('bbox')
            if isinstance(bbox, dict):
                for key, scale in (('x', scale_x), ('width', scale_x), ('y', scale_y), ('height', scale_y)):
                    if bbox.get(key) is not None:
                        bbox[key] = float(bbox[key]) * scale
            position = det.get('position')
            if isinstance(position, dict):
                for key, scale in (('center_x', scale_x), ('width', scale_x), ('center_y', scale_y), ('height', scale_y)):
                    if position.get(key) is not None:
                        position[key] = float(position[key]) * scale
        return detections

    async def process_single_camera(self, device: Dict, original_frame: np.ndarray, camera_source: str, camera_label: str = None):
        """Process a single camera frame (Tapo or Raspberry Pi) for detection."""
        try:
            height, width = original_frame.shape[:2]
            logger.info(f"✅ Frame captured successfully from {camera_source}: {width}x{height} pixels")

            logger.info(
                f"🎯 Detection frame ({camera_source}): {width}x{height} "
                f"(device resolution, no crop)"
            )

            _, buffer = cv2.imencode('.jpg', original_frame)
            original_image_base64 = base64.b64encode(buffer).decode('utf-8')

            event_data = {
                'width': width,
                'height': height,
                'capture_width': width,
                'capture_height': height,
                'zoom_factor': 1.0,
                'image': f"data:image/jpeg;base64,{original_image_base64}",
                'camera': camera_source
            }
            if camera_label:
                event_data['camera_label'] = camera_label

            await self.send_monitor_event(device, 'image_captured', event_data)

            if not self._configured_checks(device):
                await self.analyze_frame_for_birds(
                    device, original_frame, original_frame, camera_source
                )
                return

            await self.send_monitor_event(device, 'analyzing', {
                'message': f'Analyzing image with CV service ({camera_source})',
                'camera': camera_source
            })
            await self.analyze_frame_for_birds(
                device, original_frame, original_frame, camera_source
            )

        except Exception as e:
            logger.error(f"Error processing camera {camera_source}: {e}")
            await self.send_monitor_event(device, 'error', {
                'message': f'Error processing {camera_source} camera: {str(e)}',
                'camera': camera_source
            })
    
    async def apply_zoom_to_frame(self, device: Dict, frame: np.ndarray) -> np.ndarray:
        """Apply zoom to frame based on route configuration"""
        try:
            # Get IP for logging
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            camera_config = device.get('camera', {})
            is_local_image = camera_config.get('useLocalImage', False)
            
            actions = device.get('actions', {})
            mode = actions.get('mode', 'impulse')
            
            # Only apply zoom in route mode
            if mode != 'route':
                logger.info(f"⏭️ No zoom for device {device_ip} - mode is {mode} (not route)")
                return frame
            
            route_coordinates = actions.get('route', {}).get('coordinates', [])
            if not route_coordinates:
                logger.info(f"⏭️ No zoom for device {device_ip} - no route coordinates")
                return frame
            
            # Get current route position (last arrived — not next move target)
            route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
            
            if route_index >= len(route_coordinates):
                logger.warning(f"⏭️ No zoom for device {device_ip} - route index {route_index} out of range")
                return frame
            
            route_item = route_coordinates[route_index]
            zoom_factor = route_item.get('zoom', 1.0)
            
            # If zoom is 1.0, no cropping needed
            if zoom_factor <= 1.0:
                logger.info(f"⏭️ No zoom for device {device_ip} - zoom factor is {zoom_factor} (no magnification needed)")
                return frame
            
            # Check frame dimensions - ONLY for local images
            height, width = frame.shape[:2]
            
            if is_local_image:
                # For local images: check pixel dimensions before zooming
                tapo_config = camera_config.get('tapo', {})
                stream_type = tapo_config.get('stream', 'stream1')
                
                # Expected resolutions based on stream type
                if stream_type == 'stream1':
                    # High quality stream
                    expected_resolutions = [
                        (2560, 1440),  # 2K
                        (1920, 1080),  # Full HD
                        (1280, 720),   # HD
                    ]
                else:  # stream2
                    # Low quality stream
                    expected_resolutions = [
                        (640, 360),    # Low quality
                        (640, 480),    # Alternative low quality
                        (320, 240)     # Very low quality
                    ]
                
                # Check if frame matches any expected resolution for this stream
                resolution_matches = any(
                    (width == exp_w and height == exp_h) or (width == exp_h and height == exp_w)
                    for exp_w, exp_h in expected_resolutions
                )
                
                if not resolution_matches:
                    expected_str = ", ".join([f"{w}x{h}" for w, h in expected_resolutions])
                    logger.warning(f"⚠️ Local image {width}x{height} doesn't match {stream_type} expected resolutions ({expected_str}) - skipping zoom")
                    return frame
                else:
                    logger.info(f"✅ Local image {width}x{height} matches {stream_type} - applying zoom")
            
            # Calculate new dimensions based on zoom
            new_width = int(width / zoom_factor)
            new_height = int(height / zoom_factor)
            
            # Calculate center crop coordinates
            start_x = (width - new_width) // 2
            start_y = (height - new_height) // 2
            end_x = start_x + new_width
            end_y = start_y + new_height
            
            # Crop the frame
            cropped_frame = frame[start_y:end_y, start_x:end_x]
            
            source_type = "local image" if is_local_image else "camera stream"
            logger.info(f"🔍 Applied zoom {zoom_factor}x to {source_type} {device_ip}: {width}x{height} -> {new_width}x{new_height}")
            
            return cropped_frame
            
        except Exception as e:
            logger.error(f"Error applying zoom to frame: {e}")
            return frame

    @staticmethod
    def _esp_bird_box_to_xyxy(bird: Dict, img_w: int, img_h: int) -> Optional[Tuple[float, float, float, float]]:
        """ESP /detect bird → pixel xyxy in the JPEG that was posted (usually model-sized)."""
        try:
            x1 = float(bird.get('x1'))
            y1 = float(bird.get('y1'))
            x2 = float(bird.get('x2'))
            y2 = float(bird.get('y2'))
        except (TypeError, ValueError):
            return None
        if x2 < x1:
            x1, x2 = x2, x1
        if y2 < y1:
            y1, y2 = y2, y1
        looks_pixel = x2 > 1.5 or y2 > 1.5 or x1 > 1.5 or y1 > 1.5
        if not looks_pixel:
            if img_w <= 0 or img_h <= 0:
                return None
            x1 *= img_w
            x2 *= img_w
            y1 *= img_h
            y2 *= img_h
        return x1, y1, x2, y2

    def _esp_birds_to_detections(
        self,
        esp_result: Dict,
        src_w: int,
        src_h: int,
        dst_w: int,
        dst_h: int,
        camera_source: str = 'unknown',
    ) -> List[Dict]:
        """Map ESP bird boxes onto the saved zoomed frame (same space as cloud detections)."""
        birds = esp_result.get('birds') if isinstance(esp_result, dict) else None
        if not isinstance(birds, list):
            return []
        scale_x = (dst_w / float(src_w)) if src_w > 0 else 1.0
        scale_y = (dst_h / float(src_h)) if src_h > 0 else 1.0
        out: List[Dict] = []
        for bird in birds:
            if not isinstance(bird, dict):
                continue
            xyxy = self._esp_bird_box_to_xyxy(bird, src_w, src_h)
            if not xyxy:
                continue
            x1, y1, x2, y2 = xyxy
            x = x1 * scale_x
            y = y1 * scale_y
            w = max(0.0, (x2 - x1) * scale_x)
            h = max(0.0, (y2 - y1) * scale_y)
            try:
                conf = float(bird.get('score', bird.get('confidence', 0)) or 0)
            except (TypeError, ValueError):
                conf = 0.0
            out.append({
                'class': bird.get('class') or 'bird',
                'confidence': conf,
                'bbox': {'x': x, 'y': y, 'width': w, 'height': h},
                'position': {
                    'center_x': x + w / 2.0,
                    'center_y': y + h / 2.0,
                    'width': w,
                    'height': h,
                },
                'camera_source': camera_source,
                'source_model': 'esp',
            })
        return out

    def _apply_ignore_zones_to_result(
        self,
        device: Dict,
        cv_result: Optional[Dict],
        original_frame: np.ndarray,
        zoomed_frame: np.ndarray,
    ) -> Optional[Dict]:
        """Drop birds inside route-point ignoreZones (Master + Slave). Mutates and returns cv_result."""
        if not isinstance(cv_result, dict):
            return cv_result
        taub = device.get('taubenschiesser') if isinstance(device.get('taubenschiesser'), dict) else {}
        device_ip = taub.get('ip') if isinstance(taub, dict) else None
        actions = device.get('actions') or {}
        route_coordinates = (actions.get('route') or {}).get('coordinates') or []
        route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
        route_coord = get_route_coordinate_for_device(device, route_index)
        zoom_factor = 1.0
        if isinstance(route_coord, dict):
            try:
                zoom_factor = float(route_coord.get('zoom') or 1.0)
            except (TypeError, ValueError):
                zoom_factor = 1.0
        image_info = {
            'original_size': {
                'width': int(original_frame.shape[1]),
                'height': int(original_frame.shape[0]),
            },
            'zoomed_size': {
                'width': int(zoomed_frame.shape[1]),
                'height': int(zoomed_frame.shape[0]),
            },
        }
        kept, dropped = filter_detections_by_ignore_zones(
            cv_result.get('detections'),
            route_coord,
            zoom_factor,
            image_info,
        )
        if dropped:
            logger.info(
                f"🚫 Ignore-Zone: {dropped} Vogel-Box(en) verworfen "
                f"(Routenpunkt {route_index + 1 if route_coordinates else '?'})"
            )
        birds = [d for d in kept if _is_bird_det(d)]
        candidates = [d for d in kept if _is_candidate_det(d)]
        cv_result['detections'] = kept
        cv_result['bird_count'] = len(birds)
        cv_result['birds_found'] = len(candidates) > 0
        if birds:
            confs = [float(d.get('confidence') or 0) for d in birds]
            cv_result['confidence_level'] = max(confs) if confs else cv_result.get('confidence_level', 0)
        else:
            cv_result['confidence_level'] = 0.0
        return cv_result

    def _model_check_record(self, run: Dict, camera: Optional[Dict]) -> Dict:
        check = run.get('check') if isinstance(run.get('check'), dict) else {}
        cam = camera if isinstance(camera, dict) else {}
        return {
            'modelId': check.get('modelId'),
            'name': check.get('name') or check.get('modelId'),
            'runtime': check.get('runtime'),
            'cameraId': cam.get('id') or check.get('cameraId'),
            'cameraName': cam.get('name') or cam.get('type'),
            'cameraType': (cam.get('type') or '').lower() or None,
            'ok': bool(run.get('ok')),
            'error': run.get('error'),
            'processingTime': int(run.get('processing_time_ms') or 0),
            'detections': run.get('detections') or [],
        }

    def _camera_for_source(self, device: Dict, camera_source: str) -> Optional[Dict]:
        cameras = device.get('cameras') if isinstance(device.get('cameras'), list) else []
        source = (camera_source or '').lower()
        for cam in cameras:
            if isinstance(cam, dict) and (cam.get('type') or '').lower() == source:
                return cam
        return next((cam for cam in cameras if isinstance(cam, dict) and cam.get('role') == 'master'), None)

    def _configured_checks(self, device: Dict) -> List[Dict]:
        found = []
        for cam, checks in self._detection_cameras(device):
            for check in checks:
                found.append({**check, 'cameraId': cam.get('id')})
        return found

    def _detection_cameras(self, device: Dict) -> List[Tuple[Dict, List[Dict]]]:
        cameras = device.get('cameras') if isinstance(device.get('cameras'), list) else []
        found = []
        for cam in cameras:
            if not isinstance(cam, dict):
                continue
            checks = cam.get('detectionChecksResolved') or cam.get('detectionChecks') or []
            checks = [item for item in checks if isinstance(item, dict) and item.get('modelId')]
            if checks:
                found.append((cam, checks))
        if found:
            return found
        legacy = device.get('detectionChecksResolved') or device.get('detectionChecks') or []
        legacy = [item for item in legacy if isinstance(item, dict) and item.get('modelId')]
        if not legacy:
            return []
        master = next((cam for cam in cameras if isinstance(cam, dict) and cam.get('role') == 'master'), None)
        if master is None:
            master = next((cam for cam in cameras if isinstance(cam, dict)), None)
        if master is None:
            master = {'id': 'legacy', 'role': 'master', 'type': (device.get('camera') or {}).get('type'), 'name': 'Master'}
        return [(master, legacy)]

    async def _catalog_models(self) -> List[Dict]:
        now = time.time()
        cached = getattr(self, '_catalog_cache', None)
        if cached and now - cached[0] < 30:
            return cached[1]
        headers = {'Authorization': f'Bearer {self.service_token}'}
        timeout = aiohttp.ClientTimeout(total=8)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(f"{self.api_url}/api/models", headers=headers) as response:
                if response.status != 200:
                    raise RuntimeError(f"Modellsammlung HTTP {response.status}")
                data = await response.json()
        models = data.get('models') if isinstance(data, dict) else []
        models = models if isinstance(models, list) else []
        self._catalog_cache = (now, models)
        return models

    async def _resolved_checks(self, device: Dict, checks: Optional[List[Dict]] = None) -> List[Dict]:
        checks = checks if checks is not None else self._configured_checks(device)
        if not checks:
            return []
        if all(item.get('runtime') for item in checks):
            return checks
        models = await self._catalog_models()
        by_id = {item.get('id'): item for item in models if isinstance(item, dict)}
        resolved = []
        for check in checks:
            model = by_id.get(check.get('modelId')) or {}
            artifacts = model.get('artifacts') if isinstance(model.get('artifacts'), list) else []
            onnx = next((a.get('file') for a in artifacts if isinstance(a, dict) and a.get('runtime') == 'onnx' and a.get('present')), None)
            esp = next((a.get('file') for a in artifacts if isinstance(a, dict) and a.get('runtime') == 'esp-p4'), None)
            runtime = 'esp-p4' if model.get('role') == 'esp' or esp else 'onnx'
            resolved.append({
                **check,
                'name': model.get('name') or check.get('modelId'),
                'runtime': runtime,
                'onnxFile': None if runtime == 'esp-p4' else onnx,
                'espFile': esp if runtime == 'esp-p4' else None,
                'modelClasses': model.get('classes') or [],
                'hostIp': check.get('hostIp'),
                'hostPort': check.get('hostPort') or 8080,
            })
        return resolved

    @staticmethod
    def _class_reaction(check: Dict, class_name: str) -> Optional[str]:
        key = str(class_name or '').strip().lower()
        for item in check.get('classes') or []:
            if isinstance(item, dict) and str(item.get('name') or '').strip().lower() == key:
                reaction = item.get('reaction')
                return reaction if reaction in ('save', 'save_and_shoot') else 'save'
        return None

    @staticmethod
    def _class_config(check: Dict, class_name: str) -> Optional[Dict]:
        key = str(class_name or '').strip().lower()
        for item in check.get('classes') or []:
            if isinstance(item, dict) and str(item.get('name') or '').strip().lower() == key:
                return item
        return None

    @staticmethod
    def _shoot_means(det: Optional[Dict], taubenschiesser: Optional[Dict]) -> Dict[str, bool]:
        config = taubenschiesser if isinstance(taubenschiesser, dict) else {}
        caps = {
            'water': config.get('shootUseWater', True) is not False,
            'laser': config.get('shootUseLaser', True) is not False,
            'audio': bool(config.get('shootUseAudio', False)),
            'flash': bool(config.get('shootUseFlash', False)),
        }
        shoot = det.get('shoot') if isinstance(det, dict) else None
        if not isinstance(shoot, dict):
            return caps
        return {key: caps[key] and shoot.get(key) is True for key in caps}

    async def _run_configured_cloud(self, check: Dict, jpeg_bytes: bytes) -> Dict:
        model_file = check.get('onnxFile')
        if not model_file:
            return {'ok': False, 'error': 'ONNX-Datei fehlt', 'detections': []}
        wanted = [item.get('name') for item in (check.get('classes') or []) if isinstance(item, dict)]
        names = check.get('modelClasses') or wanted
        timeout = aiohttp.ClientTimeout(total=30)
        form = aiohttp.FormData()
        form.add_field('file', jpeg_bytes, filename='camera.jpg', content_type='image/jpeg')
        form.add_field('model_file', str(model_file))
        form.add_field('class_names', json.dumps(names))
        form.add_field('classes', json.dumps(wanted))
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(f"{self.cv_service_url}/detect_model", data=form) as response:
                if response.status != 200:
                    text = await response.text()
                    return {'ok': False, 'error': f"HTTP {response.status}: {text[:160]}", 'detections': []}
                data = await response.json()
        detections = data.get('detections') if isinstance(data, dict) else []
        return {
            'ok': True,
            'detections': detections if isinstance(detections, list) else [],
            'processing_time': data.get('processing_time') if isinstance(data, dict) else 0,
        }

    async def _ping_configured_esp(self, check: Dict) -> Dict:
        ip = str(check.get('hostIp') or '').strip()
        port = int(check.get('hostPort') or 8080)
        if not ip:
            return {'ok': False, 'error': 'ESP-IP fehlt'}
        url = f"http://{ip}:{port}/health"
        timeout = aiohttp.ClientTimeout(total=3)
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(url) as response:
                    if response.status != 200:
                        return {'ok': False, 'error': f"Health HTTP {response.status}"}
                    health = await response.json()
        except Exception as exc:
            return {'ok': False, 'error': str(exc)}
        if not isinstance(health, dict) or health.get('detect_ready') is not True:
            return {'ok': False, 'error': 'ESP meldet das Modell nicht bereit', 'health': health}
        expected = str(check.get('espFile') or '').strip()
        reported = str(health.get('detect_model') or '').strip()
        if expected and reported and reported != expected and not reported.endswith(expected):
            return {'ok': False, 'error': f"ESP läuft {reported}, erwartet {expected}", 'health': health}
        return {'ok': True, 'health': health}

    async def _run_configured_esp(self, check: Dict, jpeg_bytes: bytes) -> Dict:
        ping = await self._ping_configured_esp(check)
        if not ping.get('ok'):
            return {'ok': False, 'error': ping.get('error'), 'detections': [], 'esp': ping}
        ip = str(check.get('hostIp') or '').strip()
        port = int(check.get('hostPort') or 8080)
        url = f"http://{ip}:{port}/detect"
        started = time.monotonic()
        try:
            timeout = aiohttp.ClientTimeout(total=8)
            form = aiohttp.FormData()
            form.add_field('image', jpeg_bytes, filename='frame.jpg', content_type='image/jpeg')
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(url, data=form) as response:
                    body = await response.text()
                    if response.status != 200:
                        return {'ok': False, 'error': f"Detect HTTP {response.status}", 'detections': []}
                    data = json.loads(body)
        except Exception as exc:
            return {'ok': False, 'error': str(exc), 'detections': []}
        birds = data.get('birds') if isinstance(data, dict) else []
        return {
            'ok': True,
            'birds': birds if isinstance(birds, list) else [],
            'latency_ms': int((time.monotonic() - started) * 1000),
            'model': data.get('model') if isinstance(data, dict) else None,
            'backend': data.get('backend') if isinstance(data, dict) else None,
        }

    async def _analyze_frame_with_checks(
        self,
        device: Dict,
        original_frame: np.ndarray,
        zoomed_frame: np.ndarray,
        camera_source: str,
        checks: Optional[List[Dict]] = None,
        camera: Optional[Dict] = None,
        persist: bool = True,
    ):
        taub = device.get('taubenschiesser') if isinstance(device.get('taubenschiesser'), dict) else {}
        device_ip = taub.get('ip')
        if camera is None:
            camera = self._camera_for_source(device, camera_source)
        checks = await self._resolved_checks(device, checks)
        model_w, model_h = await self.get_model_input_size()
        saved_h, saved_w = zoomed_frame.shape[:2]
        model_frame = self._resize_for_model(zoomed_frame, model_w, model_h)
        _, buffer = cv2.imencode('.jpg', model_frame)
        jpeg_bytes = buffer.tobytes()
        sent_h, sent_w = model_frame.shape[:2]

        async def run_one(check: Dict) -> Dict:
            label = check.get('name') or check.get('modelId')
            started = time.monotonic()

            def elapsed_ms() -> int:
                return int((time.monotonic() - started) * 1000)

            try:
                if check.get('runtime') == 'esp-p4':
                    result = await self._run_configured_esp(check, jpeg_bytes)
                    if not result.get('ok'):
                        logger.warning(
                            f"ESP-Modell {label} @ {check.get('hostIp')}: {result.get('error')} "
                            f"({elapsed_ms()} ms)"
                        )
                        return {
                            'check': check, 'ok': False, 'detections': [],
                            'error': result.get('error'), 'processing_time_ms': elapsed_ms(),
                        }
                    detections = self._esp_birds_to_detections(
                        result, sent_w, sent_h, saved_w, saved_h, camera_source
                    )
                else:
                    result = await self._run_configured_cloud(check, jpeg_bytes)
                    if not result.get('ok'):
                        logger.warning(f"Cloud-Modell {label}: {result.get('error')} ({elapsed_ms()} ms)")
                        return {
                            'check': check, 'ok': False, 'detections': [],
                            'error': result.get('error'), 'processing_time_ms': elapsed_ms(),
                        }
                    detections = result.get('detections') or []
                    self._scale_detections_to_saved(detections, sent_w, sent_h, saved_w, saved_h)
                kept = []
                for det in detections:
                    if not isinstance(det, dict):
                        continue
                    class_cfg = self._class_config(check, det.get('class'))
                    if not class_cfg:
                        continue
                    reaction = class_cfg.get('reaction')
                    reaction = reaction if reaction in ('save', 'save_and_shoot') else 'save'
                    det['reaction'] = reaction
                    if reaction == 'save_and_shoot' and isinstance(class_cfg.get('shoot'), dict):
                        det['shoot'] = {
                            'water': class_cfg['shoot'].get('water') is True,
                            'laser': class_cfg['shoot'].get('laser') is True,
                            'audio': class_cfg['shoot'].get('audio') is True,
                            'flash': class_cfg['shoot'].get('flash') is True,
                        }
                    det['source_model'] = check.get('modelId')
                    det['camera_source'] = camera_source
                    if camera and camera.get('id'):
                        det['camera_id'] = camera.get('id')
                    kept.append(det)
                logger.info(
                    f"Modell {label}: {len(kept)} Treffer "
                    f"({', '.join(sorted({d.get('class') for d in kept})) or 'keine'}, {elapsed_ms()} ms)"
                )
                return {
                    'check': check, 'ok': True, 'detections': kept,
                    'processing_time_ms': elapsed_ms(),
                }
            except Exception as exc:
                logger.warning(f"Modell {label} fehlgeschlagen: {exc} ({elapsed_ms()} ms)")
                return {
                    'check': check, 'ok': False, 'detections': [],
                    'error': str(exc), 'processing_time_ms': elapsed_ms(),
                }

        runs = await asyncio.gather(*[run_one(check) for check in checks])
        detections = []
        esp_parallel = []
        cloud_hit = False
        esp_hit = False
        for run in runs:
            check = run.get('check') or {}
            found = run.get('detections') or []
            detections.extend(found)
            if check.get('runtime') == 'esp-p4':
                esp_parallel.append({
                    'camera_id': check.get('modelId'),
                    'name': check.get('name'),
                    'url': f"http://{check.get('hostIp')}:{check.get('hostPort') or 8080}/detect",
                    'ok': bool(run.get('ok')),
                    'count': len(found),
                    'error': run.get('error'),
                    'birds': found,
                })
                if found:
                    esp_hit = True
            elif found:
                cloud_hit = True

        save_result = {
            'detections': detections,
            'bird_count': len(detections),
            'birds_found': len(detections) > 0,
            'confidence_level': max([float(d.get('confidence') or 0) for d in detections]) if detections else 0.0,
            'processing_time': 0,
        }
        save_result = self._apply_ignore_zones_to_result(device, save_result, original_frame, zoomed_frame)
        detections = save_result.get('detections') or []
        save_result['birds_found'] = len(detections) > 0
        save_result['bird_count'] = len(detections)
        for run in runs:
            run_result = self._apply_ignore_zones_to_result(
                device,
                {'detections': run.get('detections') or []},
                original_frame,
                zoomed_frame,
            )
            run['detections'] = (run_result or {}).get('detections') or []
        model_checks = [self._model_check_record(run, camera) for run in runs]
        run_times = [int(item.get('processingTime') or 0) for item in model_checks]
        save_result['processing_time'] = max(run_times) if run_times else 0
        save_result['model_checks'] = model_checks

        target = None
        if detections:
            shoot_pool = [d for d in detections if d.get('reaction') == 'save_and_shoot']
            target = max(shoot_pool or detections, key=lambda d: float(d.get('confidence') or 0))
            target['camera_source'] = camera_source
            if camera and camera.get('id'):
                target['camera_id'] = camera.get('id')
            image_info = {
                'zoomed_size': {'width': saved_w, 'height': saved_h},
                'original_size': {'width': original_frame.shape[1], 'height': original_frame.shape[0]},
            }
            self.last_image_info = image_info
            current_rotation, current_tilt = 0.0, 0.0
            if device_ip and device_ip in self.device_positions:
                pos = self.device_positions[device_ip]
                current_rotation = float(pos.get('rot') or 0)
                current_tilt = float(pos.get('tilt') or 0)
            zoom_factor = 1.0
            actions = device.get('actions', {})
            if actions.get('mode') == 'route' and device_ip:
                route_coordinates = actions.get('route', {}).get('coordinates', [])
                route_index = self.get_arrived_route_index(device_ip, len(route_coordinates))
                if route_index < len(route_coordinates):
                    zoom_factor = float(route_coordinates[route_index].get('zoom') or 1.0)
            self._enrich_detections_esp_angles(
                device, detections, target, image_info, zoom_factor,
                current_rotation, current_tilt, camera_source,
            )

        authority = 'cloud' if cloud_hit or not esp_hit else 'esp'
        found_flag = len(detections) > 0
        if device_ip:
            if found_flag:
                self.device_dynamic_wait_threshold[device_ip] = 0
        if persist:
            await self.send_monitor_event(device, 'cv_analysis_complete', {
                'bird_count': len(detections),
                'detections': detections,
                'target_bird': target,
                'birds_found': found_flag,
                'detection_authority': authority if found_flag else None,
                'confidence_level': save_result.get('confidence_level', 0),
                'camera': camera_source,
                'message': f"Analyse: {len(detections)} Treffer aus {len(checks)} Modell(en)",
                'esp_parallel': esp_parallel,
            })

        if not found_flag:
            if persist:
                await self._emit_device_waiting_snapshot(device)
            return {
                'detections': [],
                'shoot_target': None,
                'will_shoot': False,
                'authority': authority,
                'esp_parallel': esp_parallel,
                'model_checks': model_checks,
                'save_result': save_result,
            }

        monitor_armed = device.get('monitorArmed', False)
        shoot_target = next(
            (d for d in [target] if d and d.get('reaction') == 'save_and_shoot'),
            None,
        )
        if shoot_target is None:
            shoot_pool = [d for d in detections if d.get('reaction') == 'save_and_shoot']
            if shoot_pool:
                shoot_target = max(shoot_pool, key=lambda d: float(d.get('confidence') or 0))
        shoot_means = self._shoot_means(shoot_target, device.get('taubenschiesser')) if shoot_target else {}
        will_shoot = bool(
            monitor_armed
            and shoot_target
            and any(shoot_means.get(key) for key in ('water', 'laser', 'audio', 'flash'))
        )
        bundle = {
            'detections': detections,
            'shoot_target': shoot_target,
            'will_shoot': will_shoot,
            'authority': authority,
            'esp_parallel': esp_parallel,
            'model_checks': model_checks,
            'save_result': save_result,
        }
        if not persist:
            return bundle
        logger.info(
            f"Modellprüfung {device_ip}: {len(detections)} gespeichert, "
            f"{'Schuss' if will_shoot else 'nur speichern'}"
        )
        await self._emit_device_waiting_snapshot(device)
        _, detection_id = await self.save_detection_to_db(
            device,
            original_frame,
            zoomed_frame,
            save_result,
            camera_source,
            shot_fired=will_shoot,
            detection_authority=authority,
            esp_parallel=esp_parallel or None,
            model_checks=model_checks,
            camera=camera,
        )
        if will_shoot and shoot_target:
            await self.trigger_shoot(device, target_bird=shoot_target, detection_id=detection_id)
        return bundle

    async def _analyze_configured_cameras(self, device: Dict):
        """Check each camera that has models, on that camera's own still."""
        taub = device.get('taubenschiesser') if isinstance(device.get('taubenschiesser'), dict) else {}
        device_ip = taub.get('ip')
        zoom_factor = self.get_route_zoom_factor(device)
        camera_results = []
        for cam, checks in self._detection_cameras(device):
            cam_type = (cam.get('type') or 'unknown').lower()
            cam_name = cam.get('name') or cam_type
            frame = await self._capture_camera_frame(cam, zoom_factor=zoom_factor)
            if frame is None and (cam.get('type') == 'local' or cam.get('useLocalImage')):
                frame = await self.load_local_image(cam.get('localImagePath') or '')
            if frame is None:
                logger.warning(f"Kamera {cam_name}: kein Bild, Erkennung übersprungen")
                await self.send_monitor_event(device, 'error', {
                    'message': f'Kein Bild von {cam_name}',
                    'camera': cam_type,
                    'camera_id': cam.get('id'),
                })
                continue
            logger.info(
                f"📷 Erkennung {cam_name} ({cam.get('role') or 'slave'}): "
                f"{frame.shape[1]}x{frame.shape[0]}, {len(checks)} Modell(e)"
            )
            _, buffer = cv2.imencode('.jpg', frame)
            await self.send_monitor_event(device, 'image_captured', {
                'width': int(frame.shape[1]),
                'height': int(frame.shape[0]),
                'image': f"data:image/jpeg;base64,{base64.b64encode(buffer).decode('utf-8')}",
                'camera': cam_type,
                'camera_id': cam.get('id'),
                'camera_label': cam_name,
            })
            result = await self._analyze_frame_with_checks(
                device,
                frame,
                frame,
                cam_type,
                checks=checks,
                camera=cam,
                persist=False,
            )
            camera_results.append({
                'camera': cam,
                'frame': frame,
                'result': result or {},
            })

        if not camera_results:
            message = 'Keine Kamera mit Erkennungsmodell lieferte ein Bild.'
            logger.warning(f"{device.get('name') or device_ip}: {message}")
            await self.send_monitor_event(device, 'error', {'message': message})
            await self._emit_device_waiting_snapshot(device)
            return

        all_detections = []
        shoot_pool = []
        esp_parallel = []
        model_checks = []
        for item in camera_results:
            result = item['result']
            all_detections.extend(result.get('detections') or [])
            shoot_pool.extend([
                det for det in (result.get('detections') or [])
                if det.get('reaction') == 'save_and_shoot'
            ])
            esp_parallel.extend(result.get('esp_parallel') or [])
            model_checks.extend(result.get('model_checks') or [])

        shoot_target = max(shoot_pool, key=lambda d: float(d.get('confidence') or 0)) if shoot_pool else None
        shoot_means = self._shoot_means(shoot_target, taub) if shoot_target else {}
        will_shoot = bool(
            device.get('monitorArmed', False)
            and shoot_target
            and any(shoot_means.get(key) for key in ('water', 'laser', 'audio', 'flash'))
        )

        primary = None
        if shoot_target and shoot_target.get('camera_id'):
            primary = next((item for item in camera_results if item['camera'].get('id') == shoot_target.get('camera_id')), None)
        if primary is None:
            primary = next((item for item in camera_results if item['result'].get('detections')), None)
        if primary is None:
            primary = next((item for item in camera_results if item['camera'].get('role') == 'master'), camera_results[0])

        primary_cam = primary['camera']
        primary_frame = primary['frame']
        primary_dets = primary['result'].get('detections') or []
        primary_source = (primary_cam.get('type') or 'unknown').lower()
        self.last_image_info = {
            'zoomed_size': {'width': int(primary_frame.shape[1]), 'height': int(primary_frame.shape[0])},
            'original_size': {'width': int(primary_frame.shape[1]), 'height': int(primary_frame.shape[0])},
        }

        scan_photos = []
        for item in camera_results:
            if item is primary:
                continue
            cam = item['camera']
            frame = item['frame']
            _, buffer = cv2.imencode('.jpg', frame)
            dets = item['result'].get('detections') or []
            scan_photos.append({
                'cameraId': cam.get('id') or '',
                'cameraName': cam.get('name') or cam.get('type') or 'Kamera',
                'cameraType': (cam.get('type') or '').lower(),
                'role': cam.get('role') or 'slave',
                'image': f"data:image/jpeg;base64,{base64.b64encode(buffer).decode('utf-8')}",
                'pose': {},
                'capturedAt': datetime.now().isoformat(),
                'cloudYolo': {
                    'model': {'name': ', '.join(sorted({d.get('source_model') for d in dets if d.get('source_model')})) or 'Erkennung', 'version': '1.0.0'},
                    'detections': dets,
                    'imageInfo': {'width': int(frame.shape[1]), 'height': int(frame.shape[0])},
                    'processingTime': max(
                        [int(check.get('processingTime') or 0) for check in (item['result'].get('model_checks') or [])] or [0]
                    ),
                },
            })

        # Cameras without a model still get a companion still, without a model check.
        checked_ids = {item['camera'].get('id') for item in camera_results}
        for cam in device.get('cameras') or []:
            if not isinstance(cam, dict) or cam.get('id') in checked_ids or cam.get('id') == primary_cam.get('id'):
                continue
            frame = await self._capture_camera_frame(cam, zoom_factor=zoom_factor)
            if frame is None:
                continue
            _, buffer = cv2.imencode('.jpg', frame)
            scan_photos.append({
                'cameraId': cam.get('id') or '',
                'cameraName': cam.get('name') or cam.get('type') or 'Kamera',
                'cameraType': (cam.get('type') or '').lower(),
                'role': cam.get('role') or 'slave',
                'image': f"data:image/jpeg;base64,{base64.b64encode(buffer).decode('utf-8')}",
                'pose': {},
                'capturedAt': datetime.now().isoformat(),
            })

        run_times = [int(check.get('processingTime') or 0) for check in model_checks]
        save_result = {
            'detections': primary_dets,
            'bird_count': len(primary_dets),
            'birds_found': len(all_detections) > 0,
            'confidence_level': max([float(d.get('confidence') or 0) for d in primary_dets]) if primary_dets else 0.0,
            'processing_time': max(run_times) if run_times else 0,
            'model_checks': model_checks,
        }
        authority = primary['result'].get('authority') or 'cloud'
        await self.send_monitor_event(device, 'cv_analysis_complete', {
            'bird_count': len(all_detections),
            'detections': all_detections,
            'target_bird': shoot_target,
            'birds_found': len(all_detections) > 0,
            'detection_authority': authority if all_detections else None,
            'confidence_level': save_result.get('confidence_level', 0),
            'camera': primary_source,
            'message': f"Analyse: {len(all_detections)} Treffer auf {len(camera_results)} Kamera(s)",
            'esp_parallel': esp_parallel,
        })

        if not all_detections:
            await self._emit_device_waiting_snapshot(device)
            return

        timing = ', '.join(
            f"{check.get('name') or check.get('modelId')} {int(check.get('processingTime') or 0)} ms"
            for check in model_checks
        )
        logger.info(
            f"Modellprüfung {device_ip}: {len(all_detections)} Treffer, "
            f"{'Schuss' if will_shoot else 'nur speichern'}"
            f"{f' ({timing})' if timing else ''}"
        )
        await self._emit_device_waiting_snapshot(device)
        _, detection_id = await self.save_detection_to_db(
            device,
            primary_frame,
            primary_frame,
            save_result,
            primary_source,
            shot_fired=will_shoot,
            detection_authority=authority,
            esp_parallel=esp_parallel or None,
            scan_photos=scan_photos,
            model_checks=model_checks,
            camera=primary_cam,
        )
        if will_shoot and shoot_target:
            await self.trigger_shoot(device, target_bird=shoot_target, detection_id=detection_id)

    async def analyze_frame_for_birds(self, device: Dict, original_frame: np.ndarray, zoomed_frame: np.ndarray, camera_source: str = 'unknown'):
        """Route still: run the device model checks.

        Without a configured model nothing is detected, saved, or shot.
        """
        try:
            if not self._configured_checks(device):
                message = (
                    'Kein Erkennungsmodell eingetragen. '
                    'Das Bild wird nicht geprüft, es wird nichts gespeichert und nicht geschossen.'
                )
                logger.warning(f"{device.get('name') or device.get('_id')}: {message}")
                await self.send_monitor_event(device, 'error', {
                    'message': message,
                    'camera': camera_source,
                })
                return

            await self._analyze_frame_with_checks(device, original_frame, zoomed_frame, camera_source)
            return

            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            device_id = device.get('_id') or device.get('deviceId')
            
            # Saved frame stays at device resolution. The model only sees a scaled copy.
            model_w, model_h = await self.get_model_input_size()
            saved_h, saved_w = zoomed_frame.shape[:2]
            model_frame = self._resize_for_model(zoomed_frame, model_w, model_h)
            logger.info(
                f"🎯 Model input ({camera_source}): saved {saved_w}x{saved_h} → model {model_w}x{model_h}"
            )
            _, buffer = cv2.imencode('.jpg', model_frame)
            jpeg_bytes = buffer.tobytes()

            cv_request_url = f"{self.cv_service_url}/detect_birds_optimized"
            logger.info(f"🔍 Sending frame to CV service (device: {device_ip}, camera: {camera_source}) URL: {cv_request_url}")
            
            # Send to CV service with timeout
            async with aiohttp.ClientSession() as session:
                data = aiohttp.FormData()
                data.add_field('file', jpeg_bytes, filename='camera.jpg', content_type='image/jpeg')
                
                timeout = aiohttp.ClientTimeout(total=30)  # 30 second timeout for CV analysis
                async with session.post(
                    cv_request_url,
                    data=data,
                    timeout=timeout
                ) as response:
                    if response.status == 200:
                        result = await response.json()

                        # Log CV service response details
                        detections = result.get('detections', [])
                        sent_h, sent_w = model_frame.shape[:2]
                        self._scale_detections_to_saved(detections, sent_w, sent_h, saved_w, saved_h)
                        result['detections'] = detections
                        result = self._apply_ignore_zones_to_result(
                            device, result, original_frame, zoomed_frame
                        )
                        detections = result.get('detections', [])
                        bird_count = result.get('bird_count', 0)
                        _pt_raw = result.get('processing_time', 0)
                        try:
                            processing_time_ms = float(_pt_raw or 0)
                        except (TypeError, ValueError):
                            processing_time_ms = 0.0
                        # CV service returns milliseconds; UI must show seconds (else ~10000 ms looks like "10000s" or "10s" confusion)
                        processing_time_sec = processing_time_ms / 1000.0
                        detection_classes = [d.get('class', 'unknown') for d in detections]
                        birds_found = result.get('birds_found', False)
                        logger.info(f"📥 CV response ({camera_source}): birds_found={birds_found}, bird_count={bird_count}, len(detections)={len(detections)}, classes={detection_classes}, service={result.get('service', 'N/A')}")
                        
                        # Count all objects (not just birds)
                        all_objects = {}
                        for detection in detections:
                            obj_class = detection.get('class', 'unknown')
                            if obj_class in all_objects:
                                all_objects[obj_class] += 1
                            else:
                                all_objects[obj_class] = 1

                        # Consistency check: birds_found True but no detection with class 'bird'
                        has_bird_class = any(_is_bird_det(d) for d in detections)
                        has_candidate = any(_is_candidate_det(d) for d in detections)
                        if birds_found and not has_candidate:
                            logger.warning(f"⚠️ CV response inconsistent: birds_found=True but no bird/cat. classes={detection_classes}, bird_count={bird_count}, service={result.get('service', 'N/A')}")

                        # Pick target_bird and enrich detections with esp_rot, esp_tilt, is_target_bird for UI
                        target_bird_for_event = None
                        if detections:
                            target_bird_for_event = _pick_target(detections)
                            if target_bird_for_event is not None:
                                target_bird_for_event['camera_source'] = camera_source
                            image_info = {
                                'zoomed_size': {'width': zoomed_frame.shape[1], 'height': zoomed_frame.shape[0]},
                                'original_size': {'width': original_frame.shape[1], 'height': original_frame.shape[0]},
                            }
                            self.last_image_info = image_info
                            current_rotation, current_tilt = 0.0, 0.0
                            if device_ip and device_ip in self.device_positions:
                                pos = self.device_positions[device_ip]
                                current_rotation = float(pos.get('rot') or 0)
                                current_tilt = float(pos.get('tilt') or 0)
                            else:
                                actions = device.get('actions', {})
                                if actions.get('mode') == 'route':
                                    route_coordinates = actions.get('route', {}).get('coordinates', [])
                                    route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
                                    if route_index < len(route_coordinates):
                                        current_rotation = float(route_coordinates[route_index].get('rotation') or 0)
                                        current_tilt = float(route_coordinates[route_index].get('tilt') or 0)
                                        current_rotation, current_tilt = self.apply_position_inversion(device, int(current_rotation), int(current_tilt))
                            zoom_factor = 1.0
                            actions = device.get('actions', {})
                            if actions.get('mode') == 'route' and device_ip:
                                route_coordinates = actions.get('route', {}).get('coordinates', [])
                                route_index = self.get_arrived_route_index(device_ip, len(route_coordinates))
                                if route_index < len(route_coordinates):
                                    zoom_factor = float(route_coordinates[route_index].get('zoom') or 1.0)
                            self._enrich_detections_esp_angles(
                                device, detections, target_bird_for_event,
                                image_info, zoom_factor, current_rotation, current_tilt, camera_source,
                            )

                        cloud_birds_flag = bool(result.get('birds_found', False)) and has_candidate
                        detection_authority = 'cloud' if cloud_birds_flag else None
                        save_result = result if cloud_birds_flag else None

                        birds_found_flag = detection_authority is not None
                        act_bird_count = (
                            (save_result or {}).get('bird_count', bird_count)
                            if birds_found_flag
                            else bird_count
                        )
                        if detection_authority == 'cloud':
                            analysis_msg = (
                                f'Analyse: {act_bird_count} Vögel '
                                f'({camera_source}, {processing_time_sec:.2f}s)'
                            )
                        else:
                            analysis_msg = (
                                f'Analyse: 0 Vögel ({camera_source}, {processing_time_sec:.2f}s)'
                            )

                        # IMPORTANT: Update dynamic wait threshold BEFORE emitting cv_analysis_complete.
                        # Otherwise the UI will briefly show a stale dyn value (often the previous max=20)
                        # on all non-wait events until the next device_waiting arrives.
                        if device_ip:
                            if birds_found_flag:
                                # birds found => reset to 0 (move immediately next time)
                                self.device_dynamic_wait_threshold[device_ip] = 0
                            else:
                                actions = device.get('actions', {}) or {}
                                taub_cfg = device.get('taubenschiesser', {}) or {}
                                raw_max_threshold = taub_cfg.get('maxWaitBetweenMovesSeconds')
                                if raw_max_threshold is None:
                                    raw_max_threshold = actions.get('waitBetweenMovesSeconds', 20)
                                max_threshold = max(5, min(300, int(raw_max_threshold) if isinstance(raw_max_threshold, (int, float)) else 20))
                                current_threshold = self.device_dynamic_wait_threshold.get(device_ip, 0)
                                try:
                                    current_threshold = int(current_threshold)
                                except Exception:
                                    current_threshold = 0
                                new_threshold = min(max_threshold, max(0, current_threshold) + 1)
                                self.device_dynamic_wait_threshold[device_ip] = new_threshold
                                logger.info(
                                    f"🕒 Dynamic wait increased: {current_threshold}s -> {new_threshold}s "
                                    f"(max {max_threshold}s) for device {device_ip}"
                                )

                        # Send CV analysis result event (detections include esp_rot, esp_tilt, is_target_bird)
                        # Same anchor as following device_waiting: start of post-analysis wait (not last move).
                        wait_started_at = self._iso_utc_z(None)
                        event_detections = (
                            (save_result or {}).get('detections', detections)
                            if detection_authority == 'esp'
                            else detections
                        )
                        event_payload = {
                            'bird_count': act_bird_count if birds_found_flag else bird_count,
                            'detections': event_detections,
                            'target_bird': target_bird_for_event,
                            'processing_time': processing_time_ms,
                            'processing_time_sec': processing_time_sec,
                            'birds_found': birds_found_flag,
                            'detection_authority': detection_authority,
                            'confidence_level': (save_result or result).get('confidence_level', 0),
                            'total_objects': len(event_detections or []),
                            'objects_by_class': all_objects,
                            'camera': camera_source,
                            'message': analysis_msg,
                            'wait_started_at': wait_started_at,
                        }
                        await self.send_monitor_event(device, 'cv_analysis_complete', event_payload)
                        
                        # Log detections only if objects found
                        if detections:
                            logger.info(f"🤖 CV Analysis ({camera_source}): {bird_count} birds found, processing time: {processing_time_sec:.2f}s")
                            for idx, detection in enumerate(detections, 1):
                                obj_class = detection.get('class', 'unknown')
                                confidence = detection.get('confidence', 0)
                                logger.info(f"  Detection #{idx}: {obj_class} (confidence: {confidence:.2f})")
                        else:
                            logger.info(f"🤖 CV Analysis ({camera_source}): No objects detected (processing time: {processing_time_sec:.2f}s)")
                        
                        if birds_found_flag and save_result is not None:
                            confidence = save_result.get('confidence_level', 0)
                            monitor_armed = device.get('monitorArmed', False)
                            action_msg = "save+shoot" if monitor_armed else "save only (monitor not armed)"
                            logger.info(
                                f"🦅 BIRDS DETECTED on device {device_ip} ({camera_source}): "
                                f"{action_msg} authority={detection_authority}, "
                                f"cloud={bird_count}, confidence={confidence:.2f}"
                            )
                            
                            # Send bird detection event
                            await self.send_monitor_event(device, 'birds_detected', {
                                'bird_count': act_bird_count,
                                'confidence': confidence,
                                'detection_authority': detection_authority,
                                'message': (
                                    f'{act_bird_count} birds via {detection_authority} '
                                    f'(cloud={bird_count}) ({camera_source})'
                                ),
                                'camera': camera_source,
                                'wait_started_at': wait_started_at,
                            })
                            # Warte-Status sofort — vor DB/Schuss (kann viele Sekunden dauern)
                            await self._emit_device_waiting_snapshot(device)

                            save_dets = (save_result or {}).get('detections') or []
                            shoot_target = _pick_shoot_target(save_dets)
                            has_bird = shoot_target is not None
                            has_cat_only = (
                                not has_bird
                                and any(_is_cat_det(d) for d in save_dets if isinstance(d, dict))
                            )
                            will_shoot = bool(monitor_armed and has_bird)
                            if has_cat_only:
                                logger.info(
                                    f"🐱 CAT on {device_ip} ({camera_source}) — save for review, no shoot"
                                )

                            # Save detection to database (with shotFired=will_shoot)
                            target_bird, detection_id = await self.save_detection_to_db(
                                device,
                                original_frame,
                                zoomed_frame,
                                save_result,
                                camera_source,
                                shot_fired=will_shoot,
                                detection_authority=detection_authority,
                            )

                            taub_cfg = device.get('taubenschiesser', {}) if isinstance(device.get('taubenschiesser'), dict) else {}
                            fov_on_detection = bool(taub_cfg.get('postShotFovCalibrate'))

                            # Trigger shoot only when monitor is armed.
                            # If not shooting but FOV-on-detection is on: calibrate from scan pose now.
                            if will_shoot and shoot_target:
                                await self.trigger_shoot(
                                    device, target_bird=shoot_target, detection_id=detection_id
                                )
                            elif (
                                fov_on_detection
                                and detection_id
                                and shoot_target
                                and shoot_target.get('bbox')
                            ):
                                await self.run_post_shot_fov_calibrate(
                                    device,
                                    detection_id,
                                    direct_aim=False,
                                    source='on_detection',
                                )
                            elif fov_on_detection and not detection_id:
                                logger.warning(
                                    "FOV bei Erkennung aktiv, aber keine detection_id — Kalibrierung übersprungen"
                                )
                        else:
                            await self._emit_device_waiting_snapshot(device)
                    else:
                        logger.error(f"❌ CV analysis failed for device {device_ip} ({camera_source}): HTTP {response.status}")
                        await self.send_monitor_event(device, 'error', {
                            'message': f'CV analysis failed: HTTP {response.status}',
                            'camera': camera_source
                        })

        except Exception as e:
            logger.error(f"Error analyzing frame for birds ({camera_source}): {e}")
            await self.send_monitor_event(device, 'error', {
                'message': f'CV analysis error: {str(e)}',
                'camera': camera_source
            })
    
    async def save_combined_detection_to_db(self, device: Dict, 
                                            tapo_original_frame: Optional[np.ndarray], tapo_zoomed_frame: Optional[np.ndarray], tapo_cv_result: Optional[Dict],
                                            raspberry_pi_original_frame: Optional[np.ndarray], raspberry_pi_zoomed_frame: Optional[np.ndarray], raspberry_pi_cv_result: Optional[Dict],
                                            shot_fired: bool = False):
        """Save combined detection with images from both cameras. shot_fired: whether monitor was armed (shot fired for this detection)."""
        try:
            device_id = device.get('_id') or device.get('deviceId')
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            # Combine detections from both cameras, marking which camera detected what
            all_detections = []
            
            if tapo_cv_result and tapo_cv_result.get('detections'):
                for detection in tapo_cv_result.get('detections', []):
                    detection['camera_source'] = 'tapo'
                    all_detections.append(detection)
            
            if raspberry_pi_cv_result and raspberry_pi_cv_result.get('detections'):
                for detection in raspberry_pi_cv_result.get('detections', []):
                    detection['camera_source'] = 'raspberry-pi'
                    all_detections.append(detection)
            
            # Find target bird (highest confidence bird from either camera)
            target_bird = None
            if all_detections:
                target_bird = _pick_target(all_detections)
                if target_bird:
                    logger.info(f"🎯 Target bird selected: confidence={target_bird.get('confidence', 0):.2f}, camera={target_bird.get('camera_source', 'unknown')}")
            
            # Get zoom factor and route position
            zoom_factor = 1.0
            actions = device.get('actions', {})
            route_coordinates = actions.get('route', {}).get('coordinates', []) if actions.get('mode') == 'route' else []
            route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
            if actions.get('mode') == 'route' and route_index < len(route_coordinates):
                zoom_factor = route_coordinates[route_index].get('zoom', 1.0)

            # esp_rot/esp_tilt are not stored; they are computed on demand when returning detections for the UI (same logic as shoot).

            current_pos = None
            if actions.get('mode') == 'route' and route_index < len(route_coordinates):
                current_pos = route_coordinates[route_index]

            def _frame_image_info(original_frame, zoomed_frame):
                if original_frame is None:
                    return None
                zoomed = zoomed_frame if zoomed_frame is not None and zoomed_frame is not original_frame else original_frame
                return {
                    "original_size": {
                        "width": original_frame.shape[1],
                        "height": original_frame.shape[0]
                    },
                    "zoomed_size": {
                        "width": zoomed.shape[1],
                        "height": zoomed.shape[0]
                    }
                }

            tapo_info = _frame_image_info(tapo_original_frame, tapo_zoomed_frame)
            pi_info = _frame_image_info(raspberry_pi_original_frame, raspberry_pi_zoomed_frame)

            laser_image_info = None
            if target_bird:
                cam = target_bird.get('camera_source')
                if cam == 'tapo':
                    laser_image_info = tapo_info
                elif cam in ('raspberry-pi', 'raspberry_pi'):
                    laser_image_info = pi_info
            if laser_image_info is None:
                laser_image_info = tapo_info or pi_info

            shoot_active = resolve_shoot_actions_for_detection(
                taubenschiesser_config,
                current_pos,
                target_bird,
                shot_fired,
                laser_image_info,
                zoom_factor,
            )

            # Prepare image data
            detection_data = {
                "deviceId": device_id,
                "detections": all_detections,
                "target_bird": target_bird,
                "bird_count": len([d for d in all_detections if d.get('class') == 'bird']),
                "confidence_level": max(
                    tapo_cv_result.get('confidence_level', 0) if tapo_cv_result else 0,
                    raspberry_pi_cv_result.get('confidence_level', 0) if raspberry_pi_cv_result else 0
                ),
                "processing_time": (
                    (tapo_cv_result.get('processing_time', 0) if tapo_cv_result else 0) +
                    (raspberry_pi_cv_result.get('processing_time', 0) if raspberry_pi_cv_result else 0)
                ),
                "zoom_factor": zoom_factor,
                "camera_source": "both",
                "shotFired": shot_fired,
                "shootActive": shoot_active,
                "timestamp": datetime.now().isoformat()
            }

            if shoot_active.get("water") and device_ip:
                tank = self.device_watertank_reported.get(device_ip)
                if isinstance(tank, bool):
                    detection_data["watertank"] = tank
                    if tank is False:
                        logger.warning(
                            f"💧 Water shoot planned but watertank EMPTY for device {device_ip}"
                        )
            
            # Add Tapo images if available
            if tapo_original_frame is not None:
                _, tapo_original_buffer = cv2.imencode('.jpg', tapo_original_frame)
                tapo_original_base64 = base64.b64encode(tapo_original_buffer).decode('utf-8')
                detection_data["tapo_original_image"] = f"data:image/jpeg;base64,{tapo_original_base64}"
                
                if tapo_zoomed_frame is not None and tapo_zoomed_frame is not tapo_original_frame:
                    _, tapo_zoomed_buffer = cv2.imencode('.jpg', tapo_zoomed_frame)
                    tapo_zoomed_base64 = base64.b64encode(tapo_zoomed_buffer).decode('utf-8')
                    detection_data["tapo_zoomed_image"] = f"data:image/jpeg;base64,{tapo_zoomed_base64}"
                else:
                    # If no zoom, use original as zoomed
                    detection_data["tapo_zoomed_image"] = detection_data["tapo_original_image"]
                
                # Store image info
                detection_data["tapo_image_info"] = {
                    "original_size": {
                        "width": tapo_original_frame.shape[1],
                        "height": tapo_original_frame.shape[0]
                    },
                    "zoomed_size": {
                        "width": tapo_zoomed_frame.shape[1] if tapo_zoomed_frame is not None and tapo_zoomed_frame is not tapo_original_frame else tapo_original_frame.shape[1],
                        "height": tapo_zoomed_frame.shape[0] if tapo_zoomed_frame is not None and tapo_zoomed_frame is not tapo_original_frame else tapo_original_frame.shape[0]
                    }
                }
            
            # Add Raspberry Pi images if available
            if raspberry_pi_original_frame is not None:
                _, pi_original_buffer = cv2.imencode('.jpg', raspberry_pi_original_frame)
                pi_original_base64 = base64.b64encode(pi_original_buffer).decode('utf-8')
                detection_data["raspberry_pi_original_image"] = f"data:image/jpeg;base64,{pi_original_base64}"
                
                if raspberry_pi_zoomed_frame is not None and raspberry_pi_zoomed_frame is not raspberry_pi_original_frame:
                    _, pi_zoomed_buffer = cv2.imencode('.jpg', raspberry_pi_zoomed_frame)
                    pi_zoomed_base64 = base64.b64encode(pi_zoomed_buffer).decode('utf-8')
                    detection_data["raspberry_pi_zoomed_image"] = f"data:image/jpeg;base64,{pi_zoomed_base64}"
                else:
                    # If no zoom, use original as zoomed
                    detection_data["raspberry_pi_zoomed_image"] = detection_data["raspberry_pi_original_image"]
                
                # Store image info
                detection_data["raspberry_pi_image_info"] = {
                    "original_size": {
                        "width": raspberry_pi_original_frame.shape[1],
                        "height": raspberry_pi_original_frame.shape[0]
                    },
                    "zoomed_size": {
                        "width": raspberry_pi_zoomed_frame.shape[1] if raspberry_pi_zoomed_frame is not None and raspberry_pi_zoomed_frame is not raspberry_pi_original_frame else raspberry_pi_original_frame.shape[1],
                        "height": raspberry_pi_zoomed_frame.shape[0] if raspberry_pi_zoomed_frame is not None and raspberry_pi_zoomed_frame is not raspberry_pi_original_frame else raspberry_pi_original_frame.shape[0]
                    }
                }
            
            # Send to internal API endpoint
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.api_url}/api/hardware/detection",
                    json=detection_data,
                    headers=headers
                ) as response:
                    if response.status == 200:
                        result = await response.json()
                        logger.info(f"Combined detection saved for device {device_ip}: {len(all_detections)} objects from both cameras")
                        await self.update_device_last_detection(device_id)
                        return target_bird, result.get('detection_id')
                    else:
                        logger.error(f"Failed to save combined detection for device {device_ip}: {response.status}")
            
            return target_bird, None
                        
        except Exception as e:
            logger.error(f"Error saving combined detection: {e}")
            return None, None
    
    async def save_detection_to_db(
        self,
        device: Dict,
        original_frame: np.ndarray,
        zoomed_frame: np.ndarray,
        cv_result: Dict,
        camera_source: str = 'unknown',
        shot_fired: bool = False,
        detection_authority: str = 'cloud',
        esp_parallel: Optional[List[Dict]] = None,
        scan_photos: Optional[List[Dict]] = None,
        model_checks: Optional[List[Dict]] = None,
        camera: Optional[Dict] = None,
    ):
        """Save detection to database via API. Returns (target_bird, detection_id)."""
        try:
            device_id = device.get('_id') or device.get('deviceId')
            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            
            # Encode both frames as JPEG
            _, original_buffer = cv2.imencode('.jpg', original_frame)
            _, zoomed_buffer = cv2.imencode('.jpg', zoomed_frame)
            
            original_image_base64 = base64.b64encode(original_buffer).decode('utf-8')
            zoomed_image_base64 = base64.b64encode(zoomed_buffer).decode('utf-8')
            
            # Get zoom factor for context
            zoom_factor = 1.0
            actions = device.get('actions', {})
            if actions.get('mode') == 'route':
                route_coordinates = actions.get('route', {}).get('coordinates', [])
                taubenschiesser_config = device.get('taubenschiesser', {})
                device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
                route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
                if route_index < len(route_coordinates):
                    zoom_factor = route_coordinates[route_index].get('zoom', 1.0)
            
            # Bird is the shoot target. A cat-only frame still gets a target so Tinder can label it.
            detections = cv_result.get('detections', [])
            target_bird = None
            if detections:
                shoot_pool = [
                    d for d in detections
                    if isinstance(d, dict) and d.get('reaction') == 'save_and_shoot'
                ]
                if shoot_pool:
                    target_bird = max(shoot_pool, key=lambda d: float(d.get('confidence') or 0))
                else:
                    target_bird = _pick_target(detections)
                    if target_bird is None:
                        plain = [d for d in detections if isinstance(d, dict)]
                        if plain:
                            target_bird = max(plain, key=lambda d: float(d.get('confidence') or 0))
                if target_bird:
                    target_bird['camera_source'] = camera_source  # for FOV selection in trigger_shoot
                    logger.info(f"🎯 Target selected ({camera_source}): class={target_bird.get('class')} confidence={target_bird.get('confidence', 0):.2f}, bbox={target_bird.get('bbox')}")

            # Store image info for angle calculations
            image_info = {
                "original_size": {
                    "width": original_frame.shape[1],
                    "height": original_frame.shape[0]
                },
                "zoomed_size": {
                    "width": zoomed_frame.shape[1],
                    "height": zoomed_frame.shape[0]
                }
            }
            self.last_image_info = image_info
            
            # Get current temperature for this device
            current_temperature = await self.get_temperature_for_device(device)
            
            # Log temperature result
            if current_temperature is not None:
                logger.info(f"🌡️ Temperatur für Detection abgerufen: {current_temperature}°C (Device: {device.get('_id')})")
            else:
                logger.warning(f"⚠️ Keine Temperatur für Detection abgerufen (Device: {device.get('_id')}) - Wetter-API möglicherweise nicht konfiguriert oder Fehler")
            
            # Get camera position: prefer route target position (what we commanded), fallback to MQTT-reported position
            camera_position = None
            actions = device.get('actions', {})
            route_coordinates = actions.get('route', {}).get('coordinates', [])
            route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
            if actions.get('mode') == 'route' and route_coordinates and route_index < len(route_coordinates):
                # Use the route point we last arrived at (not movement_queue next-target)
                original_rotation = route_coordinates[route_index].get('rotation', 0)
                original_tilt = route_coordinates[route_index].get('tilt', 0)
                rot, tilt = self.apply_position_inversion(device, int(original_rotation), int(original_tilt))
                camera_position = {'rotation': rot, 'tilt': tilt}
                logger.info(f"📐 Kamera-Position für Detection (Route-Ziel): Rot={rot}°, Tilt={tilt}° (Device: {device.get('_id')}, Route-Punkt {route_index + 1})")
            elif device_ip and device_ip in self.device_positions:
                position_data = self.device_positions[device_ip]
                rot = position_data.get('rot')
                tilt = position_data.get('tilt')
                if rot is not None and tilt is not None:
                    camera_position = {'rotation': rot, 'tilt': tilt}
                    logger.info(f"📐 Kamera-Position für Detection (MQTT): Rot={rot}°, Tilt={tilt}° (Device: {device.get('_id')})")
                else:
                    logger.debug(f"⚠️ Keine Kamera-Position verfügbar für Device {device_ip}")
            else:
                logger.debug(f"⚠️ Keine Kamera-Position: Device {device_ip} nicht in Route und nicht in device_positions")

            # esp_rot/esp_tilt are not stored; they are computed on demand when returning detections for the UI (same logic as shoot).

            current_pos = None
            if actions.get('mode') == 'route' and route_coordinates and route_index < len(route_coordinates):
                current_pos = route_coordinates[route_index]

            shoot_active = resolve_shoot_actions_for_detection(
                taubenschiesser_config,
                current_pos,
                target_bird,
                shot_fired,
                image_info,
                zoom_factor,
            )

            # Slave stills at scan pose (evidence only — no YOLO on these)
            if scan_photos is None:
                scan_photos = await self.capture_scan_photos(device, pose=camera_position)
                if scan_photos and self._configured_checks(device):
                    scan_photos = await self._enrich_scan_photos_cloud_yolo(scan_photos)
                    logger.info(f"📷 Attaching {len(scan_photos)} scan companion photo(s) to detection")
                elif scan_photos:
                    logger.info(f"📷 Attaching {len(scan_photos)} scan companion photo(s) without model check")
            elif scan_photos:
                logger.info(f"📷 Attaching {len(scan_photos)} already captured camera still(s) to detection")

            # Prepare detailed detection data
            detection_data = {
                "deviceId": device_id,
                "original_image": f"data:image/jpeg;base64,{original_image_base64}",
                "zoomed_image": f"data:image/jpeg;base64,{zoomed_image_base64}",
                "detections": cv_result.get('detections', []),
                "target_bird": target_bird,  # Which bird was targeted for shooting (with esp_rot, esp_tilt)
                "bird_count": cv_result.get('bird_count', 0),
                "confidence_level": cv_result.get('confidence_level', 0),
                "processing_time": cv_result.get('processing_time', 0),
                "zoom_factor": zoom_factor,
                "image_info": image_info,
                "camera_source": camera_source,  # Store which camera detected this
                "temperature": current_temperature,  # Add temperature
                "camera_position": camera_position,  # Add camera position (rotation/tilt)
                "shotFired": shot_fired,  # Whether monitor was armed and shot was fired for this detection
                "shootActive": shoot_active,
                "scanPhotos": scan_photos,
                "detection_authority": detection_authority if detection_authority in ('cloud', 'esp') else 'cloud',
                "esp_parallel": esp_parallel,
                "modelChecks": model_checks or cv_result.get('model_checks') or [],
                "cameraId": (camera or {}).get('id') if isinstance(camera, dict) else None,
                "cameraName": (camera or {}).get('name') if isinstance(camera, dict) else None,
                "timestamp": datetime.now().isoformat()
            }

            if shoot_active.get("water") and device_ip:
                tank = self.device_watertank_reported.get(device_ip)
                if isinstance(tank, bool):
                    detection_data["watertank"] = tank
                    if tank is False:
                        logger.warning(
                            f"💧 Water shoot planned but watertank EMPTY for device {device_ip}"
                        )
            
            # Send to internal API endpoint for hardware monitor
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.api_url}/api/hardware/detection",
                    json=detection_data,
                    headers=headers
                ) as response:
                    if response.status == 200:
                        result = await response.json()
                        saved_detections = cv_result.get('detections', [])
                        saved_classes = [d.get('class', 'unknown') for d in saved_detections]
                        temp_info = f", Temperatur: {current_temperature}°C" if current_temperature is not None else ", Temperatur: N/A"
                        logger.info(f"✅ Detection saved to database for device {device_ip} ({camera_source}): {result.get('detection_count', 0)} objects, classes={saved_classes}, zoom: {zoom_factor}x{temp_info}")
                        
                        # Update device last detection time
                        await self.update_device_last_detection(device_id)
                        return target_bird, result.get('detection_id')
                        
                    else:
                        error_text = await response.text()
                        logger.error(f"❌ Failed to save detection to database for device {device_ip} ({camera_source}): {response.status} - {error_text}")
            
            return target_bird, None
                        
        except Exception as e:
            logger.error(f"Error saving detection to database ({camera_source}): {e}")
            return None, None
    
    async def get_temperature_for_device(self, device: Dict) -> Optional[float]:
        """Holt die aktuelle Temperatur für ein Gerät basierend auf User-Settings"""
        try:
            # Zuerst versuchen, User-Settings zu holen
            owner_id = device.get('owner')
            if not owner_id:
                logger.warning(f"Device {device.get('_id')} hat keinen Owner, überspringe Temperaturabfrage")
                return None
            
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.get(
                    f"{self.api_url}/api/users/{owner_id}/settings",
                    headers=headers
                ) as user_response:
                    if user_response.status == 200:
                        user_data = await user_response.json()
                        weather_settings = user_data.get('settings', {}).get('weather', {})
                        
                        if weather_settings.get('enabled') and weather_settings.get('apiKey'):
                            logger.info(f"🌡️ Wetter-API konfiguriert für User {owner_id}, rufe Temperatur ab...")
                            # Verwende User-Settings
                            provider = weather_settings.get('provider', 'openweathermap')
                            api_key = weather_settings.get('apiKey')
                            location = weather_settings.get('location', {})
                            lat = location.get('lat')
                            lng = location.get('lng')
                            
                            if lat and lng:
                                logger.info(f"📍 Koordinaten: lat={lat}, lng={lng}, Provider={provider}")
                                temperature = await self._fetch_temperature_from_api(provider, api_key, lat, lng)
                                if temperature is not None:
                                    logger.info(f"✅ Temperatur erfolgreich abgerufen: {temperature}°C")
                                    return temperature
                                else:
                                    logger.warning(f"❌ Temperatur-Abfrage fehlgeschlagen für User {owner_id}")
                            else:
                                logger.warning(f"User {owner_id} hat keine Koordinaten in Wetter-Settings (lat: {lat}, lng: {lng})")
                        else:
                            enabled = weather_settings.get('enabled', False)
                            has_key = bool(weather_settings.get('apiKey'))
                            logger.debug(f"Wetter-API nicht aktiviert (enabled: {enabled}) oder kein API-Key (has_key: {has_key}) für User {owner_id}")
                    else:
                        logger.warning(f"Konnte User-Settings nicht abrufen: {user_response.status}")
                        error_text = await user_response.text()
                        logger.warning(f"Fehler-Details: {error_text}")
            
            return None
            
        except Exception as e:
            logger.error(f"Fehler beim Abrufen der Temperatur: {e}")
            return None

    async def _fetch_temperature_from_api(self, provider: str, api_key: str, lat: float, lng: float) -> Optional[float]:
        """Holt Temperatur von Wetter-API"""
        try:
            if provider == 'openweathermap':
                url = f"https://api.openweathermap.org/data/2.5/weather?lat={lat}&lon={lng}&appid={api_key}&units=metric"
            elif provider == 'weatherapi':
                url = f"http://api.weatherapi.com/v1/current.json?key={api_key}&q={lat},{lng}"
            else:
                logger.error(f"Unbekannter Wetter-API Provider: {provider}")
                return None
            
            async with aiohttp.ClientSession() as session:
                async with session.get(url, timeout=aiohttp.ClientTimeout(total=5)) as response:
                    if response.status == 200:
                        data = await response.json()
                        
                        if provider == 'openweathermap':
                            temperature = data.get('main', {}).get('temp')
                        elif provider == 'weatherapi':
                            temperature = data.get('current', {}).get('temp_c')
                        
                        if temperature is not None:
                            logger.info(f"🌡️ Temperatur abgerufen: {temperature}°C (Provider: {provider})")
                            return float(temperature)
                        else:
                            logger.warning(f"⚠️ Temperatur nicht in API-Antwort gefunden. Response: {json.dumps(data, indent=2)[:500]}")
                    else:
                        error_text = await response.text()
                        logger.error(f"❌ Wetter-API Fehler: {response.status} - {error_text}")
                        # Log more details for debugging
                        try:
                            error_data = json.loads(error_text)
                            logger.error(f"❌ API-Fehler-Details: {json.dumps(error_data, indent=2)}")
                        except:
                            logger.error(f"❌ API-Fehler-Text: {error_text}")
            
            return None
            
        except asyncio.TimeoutError:
            logger.error("Timeout beim Abrufen der Temperatur")
            return None
        except Exception as e:
            logger.error(f"Fehler beim Abrufen der Temperatur von API: {e}")
            return None
    
    async def update_device_last_detection(self, device_id: str):
        """Update device last detection time"""
        try:
            headers = {'Authorization': f'Bearer {self.service_token}'}
            async with aiohttp.ClientSession() as session:
                async with session.put(
                    f"{self.api_url}/api/devices/{device_id}",
                    json={"lastDetection": datetime.now().isoformat()},
                    headers=headers
                ) as response:
                    if response.status == 200:
                        logger.debug(f"Updated last detection time for device {device_id}")
                    else:
                        logger.warning(f"Failed to update last detection time for device {device_id}: {response.status}")
                        
        except Exception as e:
            logger.error(f"Error updating device last detection: {e}")
    
    def _enrich_detections_esp_angles(
        self,
        device: Dict,
        detections: List[Dict],
        target_bird: Optional[Dict],
        image_info: Dict,
        zoom_factor: float,
        current_rotation: float,
        current_tilt: float,
        camera_source: Optional[str] = None,
    ) -> None:
        """Add esp_rot, esp_tilt and is_target_bird (uses shared cv-service angle_helper)."""
        camera_position = {'rotation': current_rotation, 'tilt': current_tilt}
        camera_config = device.get('camera', {}) or {}
        raspberry_pi_image_info = image_info.get('raspberry_pi') if isinstance(image_info.get('raspberry_pi'), dict) else None
        shared_enrich_detections_esp_angles(
            detections,
            target_bird,
            camera_position,
            image_info,
            zoom_factor,
            camera_config,
            camera_source,
            raspberry_pi_image_info,
        )

    async def trigger_shoot(self, device: Dict, target_bird: Dict = None, detection_id: str = None):
        """Trigger shoot on device, optionally aiming at target bird first.
        If postShotFovCalibrate is enabled, run image-match FOV sample onto Detection after shoot.
        """
        try:
            if not self.layout_has_motion(device):
                logger.info("📷 Layout cam_only — skip shoot")
                return
            if (
                target_bird
                and target_bird.get('reaction') != 'save_and_shoot'
                and not _is_bird_det(target_bird)
            ):
                logger.info(
                    "⏭️ Skip shoot — target is not a bird (cat/chip is save-only)"
                )
                return

            # Get IP from taubenschiesser.ip (nested structure)
            taubenschiesser_config = device.get('taubenschiesser', {})
            device_ip = taubenschiesser_config.get('ip') if isinstance(taubenschiesser_config, dict) else None
            owner_id = device.get('owner')
            mqtt_client = await self.get_mqtt_client_for_user(owner_id)
            
            if not mqtt_client:
                logger.warning(f"No MQTT client available for user {owner_id}, skipping shoot")
                return
            
            topic = f"taubenschiesser/{device_ip}"
            post_shot_cal = bool(
                isinstance(taubenschiesser_config, dict)
                and taubenschiesser_config.get('postShotFovCalibrate')
            )
            
            # If we have a target bird, aim at it first
            if target_bird and target_bird.get('bbox'):
                logger.info(f"🎯 Aiming at target bird before shooting...")
                
                # Get current position from device state
                # TODO: We need to track current position - for now use route position
                actions = device.get('actions', {})
                if actions.get('mode') == 'route':
                    route_coordinates = actions.get('route', {}).get('coordinates', [])
                    route_index = self.get_arrived_route_index(device_ip, len(route_coordinates)) if device_ip else 0
                    if route_index < len(route_coordinates):
                        current_pos = route_coordinates[route_index]
                        original_rotation = current_pos.get('rotation', 0)
                        original_tilt = current_pos.get('tilt', 0)
                        # Apply position inversion if enabled
                        current_rotation, current_tilt = self.apply_position_inversion(device, original_rotation, original_tilt)
                        zoom_factor = current_pos.get('zoom', 1.0)
                        
                        # Calculate adjustment needed
                        # BBox is from zoomed image
                        camera_config = device.get('camera', {})
                        use_local = camera_config.get('useLocalImage', False)
                        
                        # Get image dimensions (zoomed image dimensions)
                        # For zoom 3x on 1280x720: zoomed is ~426x240
                        # But bbox is relative to zoomed image
                        image_info = getattr(self, 'last_image_info', {})
                        zoomed_size = image_info.get('zoomed_size', {})
                        img_width = zoomed_size.get('width', 426)
                        img_height = zoomed_size.get('height', 240)

                        # Use FOV from device settings for the camera that produced target_bird
                        cam_source = target_bird.get('camera_source') if isinstance(target_bird, dict) else None
                        camera_config = self._camera_config_for_target(device, target_bird)
                        rot_adjust, tilt_adjust = shared_calculate_angle_adjustment(
                            target_bird['bbox'],
                            img_width,
                            img_height,
                            zoom_factor,
                            camera_config,
                            cam_source,
                        )
                        
                        # Calculate new position (absolute degrees; ESP "move" expects absolute, not relative)
                        target_rotation = current_rotation + rot_adjust
                        target_tilt = current_tilt + tilt_adjust

                        logger.info(f"🎯 Moving from ({current_rotation}°, {current_tilt}°) to ({target_rotation:.1f}°, {target_tilt:.1f}°)")

                        # Move to target (ESP interprets "move" as absolute rot/tilt)
                        aim_command = {
                            "type": "move",
                            "position": {
                                "rot": int(target_rotation),
                                "tilt": int(target_tilt)
                            },
                            "speed": 1
                        }
                        mqtt_client.publish(topic, json.dumps(aim_command))
                        self.device_moving[device_ip] = True
                        
                        # Wait for movement
                        await self.wait_for_movement_complete(device_ip, timeout=10)
                        await asyncio.sleep(0.5)  # Brief stabilization

                        # Foto vor Vertreibung: stills at aim pose, before shoot
                        await self.capture_pre_shoot_photos(
                            device,
                            detection_id,
                            pose={
                                'rotation': int(target_rotation),
                                'tilt': int(target_tilt),
                            },
                        )

                        image_info = getattr(self, 'last_image_info', {})
                        shoot_means = self._shoot_means(target_bird, taubenschiesser_config)
                        use_laser = shoot_means['laser'] and resolve_shoot_use_laser(
                            taubenschiesser_config,
                            current_pos,
                            target_bird,
                            zoom_factor,
                            image_info,
                        )
                        use_audio = shoot_means['audio'] and resolve_shoot_use_audio(
                            taubenschiesser_config,
                            current_pos,
                            target_bird,
                            zoom_factor,
                            image_info,
                        )
                        use_flash = shoot_means['flash'] and resolve_shoot_use_flash(
                            taubenschiesser_config,
                            current_pos,
                            target_bird,
                            zoom_factor,
                            image_info,
                        )
                        if shoot_means['laser'] and not use_laser:
                            logger.info(
                                f"🔦 Laser disabled for shoot: no laser zone or target outside zone "
                                f"(route point {route_index + 1})"
                            )
                        if shoot_means['audio'] and not use_audio:
                            logger.info(
                                f"🔊 Audio disabled for shoot: outside audio zone or off for route point "
                                f"{route_index + 1}"
                            )
                        if shoot_means['flash'] and not use_flash:
                            logger.info(
                                f"💥 Flash disabled for shoot: no flash zone or target outside zone "
                                f"(route point {route_index + 1})"
                            )

                        # Shoot (duration, laser, audio and flash from device settings + zones)
                        shoot_command = build_shoot_command(
                            taubenschiesser_config,
                            overrides={
                                "useLaser": use_laser,
                                "useAudio": use_audio,
                                "useFlash": use_flash,
                                "useWater": shoot_means['water'],
                            },
                        )
                        duration_ms = shoot_command.get("duration", 500)
                        mqtt_payload = json.dumps(shoot_command)
                        mqtt_client.publish(topic, mqtt_payload)
                        logger.info(f"💥 Shot fired at target bird! (duration: {duration_ms} ms)")
                        logger.info(f"📤 MQTT shoot: topic={topic} payload={mqtt_payload}")
                        
                        await asyncio.sleep(1.5)  # Wait for shoot to complete

                        # Optional: FOV sample via image match while still near aim (no device FOV write).
                        # returnToScan is handled by the API; on failure we fall back to MQTT return.
                        if post_shot_cal and detection_id:
                            await self.run_post_shot_fov_calibrate(
                                device,
                                detection_id,
                                direct_aim=True,
                                source='post_shot',
                            )
                        else:
                            if post_shot_cal and not detection_id:
                                logger.warning(
                                    "FOV bei Erkennung aktiv, aber keine detection_id — Kalibrierung übersprungen"
                                )
                            # Return to original position
                            return_command = {
                                "type": "move",
                                "position": {
                                    "rot": int(current_rotation),
                                    "tilt": int(current_tilt)
                                },
                                "speed": 1
                            }
                            mqtt_client.publish(topic, json.dumps(return_command))
                            self.device_moving[device_ip] = True
                            logger.info(f"🔄 Returning to original position ({current_rotation}°, {current_tilt}°)")
                            
                            await self.wait_for_movement_complete(device_ip, timeout=10)
                        return

            # No shoot: we only shoot when we can aim at a target bird
            device_id = device.get('_id') or device.get('deviceId')
            device_name = device.get('name', 'unknown')
            actions = device.get('actions', {})
            mode = actions.get('mode', 'unknown')
            route_coords = actions.get('route', {}).get('coordinates', [])
            route_index = self.get_arrived_route_index(device_ip, len(route_coords)) if device_ip else 0
            has_target = bool(target_bird)
            has_bbox = bool(target_bird and target_bird.get('bbox')) if target_bird else False
            image_info = getattr(self, 'last_image_info', None)
            logger.error(
                "Shoot skipped: no valid target/aim. Only shooting when we can aim at a target bird. "
                "device_ip=%s device_id=%s device_name=%s owner_id=%s "
                "target_bird_present=%s target_bird_has_bbox=%s mode=%s "
                "route_len=%s route_index=%s last_image_info=%s",
                device_ip, device_id, device_name, owner_id,
                has_target, has_bbox, mode,
                len(route_coords), route_index, "yes" if image_info else "no"
            )
            # Still calibrate on detection if enabled (gun stayed at scan pose)
            if post_shot_cal and detection_id and has_bbox:
                await self.run_post_shot_fov_calibrate(
                    device,
                    detection_id,
                    direct_aim=False,
                    source='on_detection',
                )

        except Exception as e:
            logger.error(f"Error triggering shoot: {e}")

    def _camera_config_for_target(self, device: Dict, target_bird: Optional[Dict]) -> Dict:
        camera_id = target_bird.get('camera_id') if isinstance(target_bird, dict) else None
        cameras = device.get('cameras') if isinstance(device.get('cameras'), list) else []
        cam = next((item for item in cameras if isinstance(item, dict) and item.get('id') == camera_id), None)
        if not cam:
            return device.get('camera', {}) or {}
        return {
            'type': cam.get('type'),
            'tapo': cam.get('tapo') or {},
            'raspberryPi': cam.get('raspberryPi') or {},
            'esp32P4': cam.get('esp32P4') or {},
        }

    def _resolve_detection_camera(self, device: Dict) -> Tuple[Dict, Optional[Dict]]:
        """
        Resolve Master from cameras[] into a legacy-shaped camera config.
        Returns (camera_config, master_entry_or_None).
        """
        cameras = device.get('cameras') or []
        if isinstance(cameras, list) and cameras:
            master = next(
                (c for c in cameras if isinstance(c, dict) and c.get('role') == 'master'),
                None,
            )
            if master is None:
                master = next((c for c in cameras if isinstance(c, dict)), None)
            if master:
                cam_type = master.get('type') or 'tapo'
                config = {
                    'type': cam_type,
                    'tapo': master.get('tapo') or {},
                    'raspberryPi': master.get('raspberryPi') or {},
                    'esp32P4': master.get('esp32P4') or {},
                    'directUrl': master.get('directUrl') or '',
                    'useLocalImage': bool(master.get('useLocalImage')),
                    'localImagePath': master.get('localImagePath') or '',
                    'rtspUrl': master.get('directUrl') or '',
                }
                return config, master
        return device.get('camera') or {}, None

    def _cameras_for_pre_shoot(self, device: Dict) -> list:
        """Cameras with Foto vor Vertreibung enabled (cameras[])."""
        cameras = device.get('cameras') or []
        selected = []
        if isinstance(cameras, list) and cameras:
            for cam in cameras:
                if not isinstance(cam, dict):
                    continue
                flag = cam.get('photoBeforeDeterrence')
                if flag is None:
                    flag = cam.get('photoAfterDetection')
                if not flag:
                    continue
                selected.append(cam)
            return selected

        # Legacy single camera: no per-cam flag → nothing
        return []

    def _resolve_http_cam_host(self, pi_config: Dict) -> Optional[tuple]:
        """Return (resolved_ip, port) for PiCam / ESP-P4 HTTP still API."""
        if not isinstance(pi_config, dict):
            return None
        pi_ip = pi_config.get('ip')
        if not pi_ip:
            return None
        pi_port = pi_config.get('port', 8080)
        resolved_ip = pi_ip
        try:
            socket.inet_aton(pi_ip)
        except socket.error:
            try:
                resolved_ip = socket.gethostbyname(pi_ip)
            except socket.gaierror:
                resolved_ip = pi_ip
        return resolved_ip, pi_port

    def _build_http_still_url(self, pi_config: Dict, zoom_factor: float = 1.0) -> Optional[str]:
        """Build PiCam / ESP-P4 still URL from config (square/resolution defaults)."""
        host = self._resolve_http_cam_host(pi_config)
        if not host:
            return None
        resolved_ip, pi_port = host
        pi_endpoint = pi_config.get('endpoint', '/image.jpg')
        pi_flip = pi_config.get('flip', False)
        pi_angle = pi_config.get('angle', 0)
        pi_square = bool(pi_config.get('square', True))
        pi_resolution = pi_config.get('resolution')

        resolution_param = self._device_resolution_param(pi_resolution)
        base_url = f"http://{resolved_ip}:{pi_port}{pi_endpoint}"
        query_params = []
        if pi_flip:
            query_params.append("flip=true")
        if isinstance(pi_angle, (int, float)) and pi_angle not in (0, 0.0):
            query_params.append(f"angle={pi_angle}")
        query_params.append("square=true" if pi_square else "square=false")
        query_params.append(f"resolution={resolution_param}")
        return f"{base_url}?{'&'.join(query_params)}" if query_params else base_url

    def _build_http_health_url(self, pi_config: Dict) -> Optional[str]:
        """ESP-P4 / PiCam health JSON (sensor chip etc.)."""
        host = self._resolve_http_cam_host(pi_config)
        if not host:
            return None
        resolved_ip, pi_port = host
        return f"http://{resolved_ip}:{pi_port}/health"

    async def fetch_http_cam_sensor(self, pi_config: Dict) -> Optional[str]:
        """GET /health and return sensor chip name (e.g. SC2336, OV5647, IMX708)."""
        health_url = self._build_http_health_url(pi_config)
        if not health_url:
            return None
        try:
            timeout = aiohttp.ClientTimeout(total=5, connect=3)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(health_url) as response:
                    if response.status != 200:
                        logger.warning(f"HTTP cam /health status {response.status}: {health_url}")
                        return None
                    data = await response.json(content_type=None)
                    sensor = (data or {}).get('sensor')
                    if isinstance(sensor, str) and sensor.strip():
                        return sensor.strip()
                    return None
        except Exception as e:
            logger.warning(f"HTTP cam /health failed ({health_url}): {e}")
            return None

    def _slave_cameras(self, device: Dict) -> list:
        """Non-master cameras from cameras[] (scan companion stills)."""
        cameras = device.get('cameras') or []
        if not isinstance(cameras, list):
            return []
        return [
            c for c in cameras
            if isinstance(c, dict) and (c.get('role') or 'slave') != 'master'
        ]

    async def _capture_camera_frame(
        self,
        cam: Dict,
        zoom_factor: float = 1.0,
    ) -> Optional[np.ndarray]:
        """Capture one still from a cameras[] entry (HTTP still / Tapo / direct)."""
        cam_type = (cam.get('type') or '').lower()
        cam_name = cam.get('name') or cam_type or 'Kamera'

        if cam_type in ('raspberry-pi', 'esp32-p4'):
            if cam_type == 'esp32-p4':
                pi_cfg = cam.get('esp32P4') or cam.get('raspberryPi') or {}
            else:
                pi_cfg = cam.get('raspberryPi') or cam.get('esp32P4') or {}
            image_url = self._build_http_still_url(pi_cfg, zoom_factor=zoom_factor)
            if not image_url:
                logger.warning(f"Capture skip {cam_name}: HTTP still IP not configured")
                return None
            logger.info(f"📷 Capture ({cam_name}): {image_url}")
            return await self.capture_frame_from_http(image_url)

        if cam_type == 'tapo':
            tapo = cam.get('tapo') or {}
            tapo_ip = tapo.get('ip')
            tapo_user = tapo.get('username')
            tapo_pass = tapo.get('password')
            tapo_stream = tapo.get('stream') or 'stream1'
            if not (tapo_ip and tapo_user and tapo_pass):
                logger.warning(f"Capture skip {cam_name}: Tapo config incomplete")
                return None
            rtsp_url = f"rtsp://{tapo_user}:{tapo_pass}@{tapo_ip}:554/{tapo_stream}"
            logger.info(f"📷 Capture Tapo ({cam_name}): {tapo_ip}/{tapo_stream}")
            return await self.capture_frame(rtsp_url, device_id=None)

        if cam_type == 'direct':
            rtsp_url = (cam.get('directUrl') or '').strip()
            if not rtsp_url:
                logger.warning(f"Capture skip {cam_name}: no directUrl")
                return None
            logger.info(f"📷 Capture direct RTSP ({cam_name})")
            return await self.capture_frame(rtsp_url, device_id=None)

        logger.info(f"Capture skip {cam_name}: type={cam_type} not supported")
        return None

    async def _collect_camera_photos(
        self,
        device: Dict,
        cams: list,
        *,
        pose: Optional[Dict] = None,
        zoom_factor: float = 1.0,
        event_name: str = 'companion_capture',
        event_label: str = 'Foto',
    ) -> list:
        """Capture stills from camera entries → list of photo payloads for API."""
        photos = []
        for cam in cams:
            if not isinstance(cam, dict):
                continue
            cam_type = (cam.get('type') or '').lower()
            cam_id = cam.get('id') or ''
            cam_name = cam.get('name') or cam_type or 'Kamera'
            role = cam.get('role') or 'slave'

            await self.send_monitor_event(device, event_name, {
                'message': f'{event_label}: {cam_name}',
                'camera': cam_type,
                'camera_id': cam_id,
                'camera_name': cam_name,
            })

            frame = await self._capture_camera_frame(cam, zoom_factor=zoom_factor)
            if frame is None:
                logger.warning(f"{event_label} capture failed for {cam_name}")
                continue

            sensor = None
            if cam_type == 'esp32-p4':
                pi_cfg = cam.get('esp32P4') or cam.get('raspberryPi') or {}
                sensor = await self.fetch_http_cam_sensor(pi_cfg)
                if sensor:
                    logger.info(f"📷 {cam_name} sensor from /health: {sensor}")

            _, buffer = cv2.imencode('.jpg', frame)
            image_b64 = base64.b64encode(buffer).decode('utf-8')
            entry = {
                'cameraId': cam_id,
                'cameraName': cam_name,
                'cameraType': cam_type,
                'role': role,
                'image': f'data:image/jpeg;base64,{image_b64}',
                'pose': pose or {},
                'capturedAt': datetime.now().isoformat(),
            }
            if sensor:
                entry['sensor'] = sensor
            photos.append(entry)
        return photos

    @staticmethod
    def _decode_data_url_image(data_url: str) -> Optional[np.ndarray]:
        if not data_url or not isinstance(data_url, str):
            return None
        raw_b64 = data_url.split(',', 1)[1] if data_url.startswith('data:') and ',' in data_url else data_url
        try:
            raw = base64.b64decode(raw_b64, validate=False)
            arr = np.frombuffer(raw, dtype=np.uint8)
            return cv2.imdecode(arr, cv2.IMREAD_COLOR)
        except Exception:
            return None

    @staticmethod
    def _hardware_model_name_from_cv_service(service: Optional[str]) -> str:
        name = (service or 'YOLO').strip()
        if name.endswith('-Optimized'):
            name = f"{name[:-len('-Optimized')]}-Hardware"
        elif name and not name.endswith('-Hardware'):
            name = f"{name}-Hardware"
        return name

    async def _cloud_yolo_candidates_on_frame(self, frame: np.ndarray) -> Tuple[List[Dict], Dict, str, float]:
        """Same CV path as live master: detect_birds_optimized, boxes on full frame pixels."""
        model_w, model_h = await self.get_model_input_size()
        saved_h, saved_w = frame.shape[:2]
        model_frame = self._resize_for_model(frame, model_w, model_h)
        _, buffer = cv2.imencode('.jpg', model_frame)
        jpeg_bytes = buffer.tobytes()

        cv_request_url = f"{self.cv_service_url}/detect_birds_optimized"
        timeout = aiohttp.ClientTimeout(total=30)
        async with aiohttp.ClientSession() as session:
            data = aiohttp.FormData()
            data.add_field('file', jpeg_bytes, filename='scan.jpg', content_type='image/jpeg')
            async with session.post(cv_request_url, data=data, timeout=timeout) as response:
                if response.status != 200:
                    body = await response.text()
                    raise RuntimeError(f"CV {response.status}: {body[:200]}")
                result = await response.json()

        detections = result.get('detections', []) or []
        sent_h, sent_w = model_frame.shape[:2]
        self._scale_detections_to_saved(detections, sent_w, sent_h, saved_w, saved_h)
        kept = [d for d in detections if isinstance(d, dict) and _is_candidate_det(d)]
        service = self._hardware_model_name_from_cv_service(result.get('service'))
        _pt_raw = result.get('processing_time', 0)
        try:
            processing_time_ms = float(_pt_raw or 0)
        except (TypeError, ValueError):
            processing_time_ms = 0.0
        image_info = {'width': saved_w, 'height': saved_h}
        return kept, image_info, service, processing_time_ms

    async def _enrich_scan_photos_cloud_yolo(self, photos: list) -> list:
        """Run cloud YOLO26m on scan stills — same model as master, for unified model UI."""
        if not photos:
            return photos
        enriched = []
        for photo in photos:
            if not isinstance(photo, dict):
                continue
            entry = dict(photo)
            frame = self._decode_data_url_image(entry.get('image') or '')
            if frame is None:
                enriched.append(entry)
                continue
            try:
                dets, image_info, model_name, processing_ms = await self._cloud_yolo_candidates_on_frame(frame)
                entry['cloudYolo'] = {
                    'model': {'name': model_name, 'version': '1.0.0'},
                    'detections': dets,
                    'imageInfo': image_info,
                    'processingTime': processing_ms,
                }
                classes = [d.get('class') for d in dets]
                logger.info(
                    f"📷 Scan companion YOLO ({entry.get('cameraName', '?')}): "
                    f"{len(dets)} candidate(s) classes={classes}"
                )
            except Exception as exc:
                logger.warning(
                    f"Scan companion YOLO failed for {entry.get('cameraName', '?')}: {exc}"
                )
            enriched.append(entry)
        return enriched

    async def capture_scan_photos(
        self,
        device: Dict,
        pose: Optional[Dict] = None,
    ) -> list:
        """Slave stills at scan/route pose; cloud YOLO added in _enrich_scan_photos_cloud_yolo."""
        slaves = self._slave_cameras(device)
        if not slaves:
            return []
        zoom_factor = self.get_route_zoom_factor(device)
        logger.info(f"📷 Scan companion capture: {len(slaves)} slave camera(s)")
        return await self._collect_camera_photos(
            device,
            slaves,
            pose=pose,
            zoom_factor=zoom_factor,
            event_name='scan_capture',
            event_label='Scan-Foto',
        )

    async def capture_pre_shoot_photos(
        self,
        device: Dict,
        detection_id: Optional[str],
        pose: Optional[Dict] = None,
    ):
        """Capture stills for cameras with photoBeforeDeterrence, after aim / before shoot."""
        cams = self._cameras_for_pre_shoot(device)
        if not cams:
            return
        if not detection_id:
            logger.warning("Pre-shoot photos skipped: no detection_id")
            return

        photos = await self._collect_camera_photos(
            device,
            cams,
            pose=pose,
            zoom_factor=1.0,
            event_name='pre_shoot_capture',
            event_label='Foto vor Vertreibung',
        )
        if not photos:
            return

        headers = {'Authorization': f'Bearer {self.service_token}'}
        try:
            timeout = aiohttp.ClientTimeout(total=60)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(
                    f"{self.api_url}/api/hardware/detection/{detection_id}/pre-shoot-photos",
                    json={'photos': photos},
                    headers=headers,
                ) as response:
                    body = await response.text()
                    if response.status == 200:
                        logger.info(
                            f"✅ Pre-shoot photos saved for detection {detection_id}: "
                            f"{len(photos)} camera(s)"
                        )
                        await self.send_monitor_event(device, 'pre_shoot_saved', {
                            'detection_id': detection_id,
                            'count': len(photos),
                        })
                    else:
                        logger.error(
                            f"❌ Failed to save pre-shoot photos for {detection_id}: "
                            f"{response.status} - {body[:300]}"
                        )
        except Exception as e:
            logger.error(f"Error saving pre-shoot photos: {e}")

    async def run_post_shot_fov_calibrate(
        self,
        device: Dict,
        detection_id: str,
        *,
        direct_aim: bool = True,
        source: str = 'post_shot',
    ):
        """Call server calibrate-auto: persist fovCalibration on Detection, return to scan.

        direct_aim=True: already near aim (after shoot). False: start from scan/waypoint.
        source: post_shot | on_detection (stored on Detection.fovCalibration).
        """
        device_id = device.get('_id') or device.get('deviceId')
        if not device_id or not detection_id:
            logger.warning("FOV calibrate skipped: missing device_id or detection_id")
            return
        headers = {'Authorization': f'Bearer {self.service_token}'}
        payload = {
            'detectionId': str(detection_id),
            'saveFov': False,
            'directAim': bool(direct_aim),
            'returnToScan': True,
            'source': source if source in ('post_shot', 'on_detection', 'auto') else 'on_detection',
            'maxIterations': 6,
            'pixelThreshold': 8,
        }
        try:
            logger.info(
                f"📐 FOV calibrate ({payload['source']}, directAim={payload['directAim']}) "
                f"for detection {detection_id} (device {device_id})"
            )
            timeout = aiohttp.ClientTimeout(total=180)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(
                    f"{self.api_url}/api/devices/{device_id}/shoot-test/calibrate-auto",
                    json=payload,
                    headers=headers,
                ) as response:
                    body = await response.text()
                    if response.status == 200:
                        try:
                            data = json.loads(body) if body else {}
                        except Exception:
                            data = {}
                        logger.info(
                            f"✅ FOV sample saved on detection {detection_id}: "
                            f"converged={data.get('converged')} "
                            f"fovH={data.get('fov', {}).get('fovH')} "
                            f"fovV={data.get('fov', {}).get('fovV')}"
                        )
                    else:
                        logger.warning(
                            f"⚠️ FOV calibrate failed ({response.status}): {body[:400]}"
                        )
                        # API may have left the gun at aim — return to waypoint
                        raise RuntimeError(f"calibrate-auto HTTP {response.status}")
        except Exception as e:
            logger.error(f"FOV calibrate error: {e}")
            # Best-effort: try to return to waypoint via MQTT if API left gun mid-aim
            try:
                taub = device.get('taubenschiesser') or {}
                device_ip = taub.get('ip') if isinstance(taub, dict) else None
                actions = device.get('actions') or {}
                coords = actions.get('route', {}).get('coordinates', []) if actions.get('mode') == 'route' else []
                route_index = self.get_arrived_route_index(device_ip, len(coords)) if device_ip else 0
                if device_ip and route_index < len(coords):
                    pos = coords[route_index]
                    rot, tilt = self.apply_position_inversion(
                        device, pos.get('rotation', 0), pos.get('tilt', 0)
                    )
                    owner_id = device.get('owner')
                    mqtt_client = await self.get_mqtt_client_for_user(owner_id)
                    if mqtt_client:
                        mqtt_client.publish(
                            f"taubenschiesser/{device_ip}",
                            json.dumps({
                                "type": "move",
                                "position": {"rot": int(rot), "tilt": int(tilt)},
                                "speed": 1,
                            }),
                        )
                        self.device_moving[device_ip] = True
                        await self.wait_for_movement_complete(device_ip, timeout=10)
            except Exception as ret_err:
                logger.warning(f"FOV calibrate return-to-scan fallback failed: {ret_err}")
    
    async def monitor_devices(self):
        """Monitor hardware devices and send status updates"""
        while True:
            try:
                # Get list of devices from API
                async with aiohttp.ClientSession() as session:
                    async with session.get(f"{self.api_url}/api/devices") as response:
                        if response.status == 200:
                            devices = await response.json()
                            
                            for device in devices:
                                await self.check_device_status(device)
                
                await asyncio.sleep(30)  # Check every 30 seconds
                
            except Exception as e:
                logger.error(f"Error monitoring devices: {e}")
                await asyncio.sleep(60)
    
    async def check_device_status(self, device: Dict):
        """Check status of a specific device"""
        try:
            device_id = device.get('_id') or device.get('deviceId')
            
            # Simulate hardware communication
            # In real implementation, this would communicate with actual hardware
            status = await self.get_hardware_status(device_id)
            
            if status:
                # Send status update to API
                await self.send_device_status(device_id, status)
                
        except Exception as e:
            logger.error(f"Error checking device {device.get('deviceId', 'unknown')}: {e}")
    
    async def get_hardware_status(self, device_id: str) -> Optional[Dict]:
        """Get status from hardware device"""
        try:
            # Simulate hardware communication
            # In real implementation, this would use actual hardware protocols
            
            return {
                'status': 'online',
                'lastSeen': datetime.now().isoformat()
            }
            
        except Exception as e:
            logger.error(f"Error getting hardware status for {device_id}: {e}")
            return None
    
    async def send_device_status(self, device_id: str, status: Dict):
        """Send device status to API"""
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.api_url}/api/devices/{device_id}/status",
                    json=status
                ) as response:
                    if response.status == 200:
                        logger.info(f"Status updated for device {device_id}")
                    else:
                        logger.error(f"Failed to update status for device {device_id}: {response.status}")
                        
        except Exception as e:
            logger.error(f"Error sending device status: {e}")
    
    async def process_camera_streams(self):
        """Process camera streams and send images for CV analysis"""
        while True:
            try:
                # Get devices with cameras
                async with aiohttp.ClientSession() as session:
                    async with session.get(f"{self.api_url}/api/devices") as response:
                        if response.status == 200:
                            devices = await response.json()
                            
                            for device in devices:
                                if device.get('camera', {}).get('rtspUrl'):
                                    await self.process_camera_stream(device)
                
                await asyncio.sleep(60)  # Background stream poll (not the main taubenschiesser loop)
                
            except Exception as e:
                logger.error(f"Error processing camera streams: {e}")
                await asyncio.sleep(30)
    
    async def process_camera_stream(self, device: Dict):
        """Process a single camera stream"""
        try:
            rtsp_url = device.get('camera', {}).get('rtspUrl')
            device_id = device.get('_id') or device.get('deviceId')
            
            # Capture frame from RTSP stream (use API endpoint if device_id available)
            frame = await self.capture_frame(rtsp_url, device_id=device_id)
            
            if frame is not None:
                # Send frame for CV analysis
                await self.send_frame_for_analysis(device_id, frame)
                
        except Exception as e:
            logger.error(f"Error processing camera stream for device {device.get('deviceId', 'unknown')}: {e}")
    
    async def capture_frame_from_http(self, image_url: str) -> Optional[np.ndarray]:
        """Capture a frame from HTTP endpoint (e.g. Raspberry Pi)"""
        try:
            # Increase timeout and add connection timeout
            timeout = aiohttp.ClientTimeout(total=15, connect=5)  # 15s total, 5s connect
            connector = aiohttp.TCPConnector(limit=10, limit_per_host=5)
            async with aiohttp.ClientSession(connector=connector, timeout=timeout) as session:
                logger.debug(f"Fetching image from: {image_url}")
                async with session.get(image_url) as response:
                    if response.status == 200:
                        image_data = await response.read()
                        
                        # Convert bytes to numpy array
                        nparr = np.frombuffer(image_data, np.uint8)
                        frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
                        
                        if frame is not None:
                            height, width = frame.shape[:2]
                            logger.debug(f"📸 Frame captured from HTTP: {width}x{height} pixels")
                            return frame
                        else:
                            logger.warning(f"❌ Could not decode image from HTTP response")
                            return None
                    else:
                        logger.warning(f"❌ HTTP request failed with status {response.status}")
                        return None
        except asyncio.TimeoutError:
            logger.warning(f"❌ Timeout while fetching image from {image_url}")
            return None
        except Exception as e:
            logger.error(f"❌ Error capturing frame from HTTP: {e}")
            return None
    
    async def capture_frame(self, rtsp_url: str, device_id: str = None) -> Optional[np.ndarray]:
        """Capture a frame from RTSP stream with timeout
        
        If device_id is provided, uses the API endpoint (same as Dashboard) for consistency.
        Otherwise, falls back to direct cv2.VideoCapture.
        """
        # If device_id is provided, use API endpoint (same logic as Dashboard)
        if device_id:
            try:
                logger.debug(f"Using API endpoint to capture frame for device {device_id}")
                timeout = aiohttp.ClientTimeout(total=15, connect=5)
                connector = aiohttp.TCPConnector(limit=10, limit_per_host=5)
                async with aiohttp.ClientSession(connector=connector, timeout=timeout) as session:
                    image_url = f"{self.api_url}/api/device-image/{device_id}"
                    async with session.get(image_url) as response:
                        if response.status == 200:
                            image_data = await response.read()
                            # Convert bytes to numpy array
                            nparr = np.frombuffer(image_data, np.uint8)
                            frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
                            
                            if frame is not None:
                                height, width = frame.shape[:2]
                                logger.debug(f"📸 Frame captured from API: {width}x{height} pixels")
                                return frame
                            else:
                                logger.warning(f"❌ Could not decode image from API response")
                                # Fall through to direct capture
                        else:
                            logger.warning(f"❌ API request failed with status {response.status}, falling back to direct capture")
                            # Fall through to direct capture
            except Exception as e:
                logger.warning(f"❌ Error using API endpoint: {e}, falling back to direct capture")
                # Fall through to direct capture
        
        # Fallback to direct cv2.VideoCapture
        try:
            # Run synchronous capture in thread pool to avoid blocking
            loop = asyncio.get_event_loop()
            return await asyncio.wait_for(
                loop.run_in_executor(None, self._capture_frame_sync, rtsp_url),
                timeout=15.0  # 15 second timeout for RTSP capture
            )
        except asyncio.TimeoutError:
            logger.warning(f"❌ Timeout while capturing frame from RTSP stream: {rtsp_url}")
            return None
        except Exception as e:
            logger.error(f"❌ Error capturing frame: {e}")
            import traceback
            logger.error(f"Traceback: {traceback.format_exc()}")
            return None
    
    def _capture_frame_sync(self, rtsp_url: str) -> Optional[np.ndarray]:
        """Synchronous frame capture (called from async with timeout)"""
        with self.camera_lock:
            cap = cv2.VideoCapture(rtsp_url)
            
            if not cap.isOpened():
                logger.warning(f"❌ Could not open RTSP stream")
                cap.release()
                return None
            
            ret, frame = cap.read()
            
            # Manche Kameras liefern nicht sofort ein gültiges Frame – ein paar Versuche erlauben
            attempt = 1
            while (not ret or frame is None) and attempt < 6:
                time.sleep(0.1)
                ret, frame = cap.read()
                attempt += 1
            
            cap.release()
            
            if ret and frame is not None:
                height, width = frame.shape[:2]
                logger.debug(f"📸 Frame captured from RTSP: {width}x{height} pixels (attempt {attempt})")
                return frame
            else:
                logger.warning(f"❌ Could not read frame from RTSP stream after {attempt} attempts (ret={ret})")
                return None
    
    async def load_local_image(self, image_path: str) -> Optional[np.ndarray]:
        """Load image from local file"""
        try:
            # Support both absolute and relative paths
            if not os.path.isabs(image_path):
                # Relative path - resolve from project root (one level up from hardware-monitor)
                project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
                image_path = os.path.join(project_root, image_path)
                logger.info(f"Resolved relative path to: {image_path}")
            
            if not os.path.exists(image_path):
                logger.error(f"❌ Local image file not found: {image_path}")
                return None
            
            # Load image using OpenCV
            frame = cv2.imread(image_path)
            
            if frame is not None:
                height, width = frame.shape[:2]
                logger.info(f"✅ Loaded local image: {width}x{height} pixels from {image_path}")
                return frame
            else:
                logger.error(f"❌ Could not load image from {image_path}")
                return None
                
        except Exception as e:
            logger.error(f"❌ Error loading local image: {e}")
            return None
    
    async def send_frame_for_analysis(self, device_id: str, frame: np.ndarray):
        """Send frame to CV service for analysis"""
        try:
            # Encode frame as JPEG
            _, buffer = cv2.imencode('.jpg', frame)
            
            # Create form data
            data = aiohttp.FormData()
            data.add_field('image', buffer.tobytes(), filename='camera.jpg', content_type='image/jpeg')
            data.add_field('deviceId', device_id)
            
            # Send to CV service
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.api_url}/api/cv/detect",
                    data=data
                ) as response:
                    if response.status == 200:
                        result = await response.json()
                        logger.info(f"CV analysis completed for device {device_id}: {result.get('detections', [])}")
                    else:
                        logger.error(f"CV analysis failed for device {device_id}: {response.status}")
                        
        except Exception as e:
            logger.error(f"Error sending frame for analysis: {e}")
    
    async def health_check(self):
        """Health check for the service"""
        while True:
            try:
                # Check API connectivity with proper endpoint
                headers = {'Authorization': f'Bearer {self.service_token}'}
                async with aiohttp.ClientSession() as session:
                    async with session.get(f"{self.api_url}/api/devices", headers=headers) as response:
                        if response.status == 200:
                            logger.info("Health check: API is reachable")
                        else:
                            logger.warning(f"Health check: API returned status {response.status}")
                
                await asyncio.sleep(300)  # Check every 5 minutes
                
            except Exception as e:
                logger.error(f"Health check failed: {e}")
                await asyncio.sleep(60)

async def main():
    """Main function"""
    monitor = HardwareMonitor()
    await monitor.start()

if __name__ == "__main__":
    asyncio.run(main())

# HardwareMonitor class is available for import
