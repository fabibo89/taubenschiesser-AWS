import React, { useState, useEffect } from 'react';
import {
  Box,
  Typography,
  Button,
  Card,
  CardContent,
  Chip,
  IconButton,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  TextField,
  FormControl,
  FormControlLabel,
  InputLabel,
  Select,
  MenuItem,
  Alert,
  Switch,
  Checkbox,
  Radio,
  RadioGroup,
  Divider,
  Stack,
  Collapse
} from '@mui/material';
import {
  Add as AddIcon,
  Edit as EditIcon,
  Delete as DeleteIcon,
  Visibility as ViewIcon,
  CheckCircle as OnlineIcon,
  Error as OfflineIcon,
  Warning as WarningIcon,
  Route as RouteIcon,
  ExpandMore as ExpandMoreIcon
} from '@mui/icons-material';
import { DataGrid } from '@mui/x-data-grid';
import { useNavigate } from 'react-router-dom';
import axios from 'axios';
import { toast } from 'react-toastify';
import RouteEditDialog from './RouteEditDialog';
import { useRouteManagement } from '../hooks/useRouteManagement';
import {
  createCameraEntry,
  normalizeRole,
  legacyCameraFromCameras,
  ensureFormCameras,
  emptyCameraForm,
  defaultTapo,
  defaultRaspberryPi,
  defaultEsp32P4
} from '../utils/deviceCameras';

const CAMERA_TYPE_TITLES = {
  tapo: 'Tapo',
  'raspberry-pi': 'Raspberry Pi',
  'esp32-p4': 'ESP-P4 Cam',
  direct: 'RTSP direkt',
  local: 'Lokales Bild'
};

const RESOLUTION_RECT = [
  { value: '', label: 'Standard (Kamera-Default)' },
  { value: '640x480', label: '640×480 (SD)' },
  { value: '1280x720', label: '1280×720 (HD)' },
  { value: '1920x1080', label: '1920×1080 (Full HD)' },
  { value: '3280x2464', label: '3280×2464 (Full)' }
];

const RESOLUTION_SQUARE = [
  { value: '', label: 'Standard (Kamera-Default)' },
  { value: '640', label: '640×640' },
  { value: '800', label: '800×800' },
  { value: '1024', label: '1024×1024' },
  { value: '1280', label: '1280×1280' },
  { value: '1920', label: '1920×1920' }
];

function resolutionOptions(square) {
  return square ? RESOLUTION_SQUARE : RESOLUTION_RECT;
}

const DEVICE_LAYOUT_OPTIONS = [
  { value: 'cam_only', label: 'Nur Cam' },
  { value: 'motion_only', label: 'Nur Bewegung' },
  { value: 'separate', label: 'Bewegung & Cam separat' },
  { value: 'combined', label: 'Bewegung & Cam in einem Gerät' }
];

function layoutLabel(layout) {
  return DEVICE_LAYOUT_OPTIONS.find((o) => o.value === layout)?.label
    || DEVICE_LAYOUT_OPTIONS.find((o) => o.value === 'separate').label;
}

function layoutHasMotion(layout) {
  return layout === 'motion_only' || layout === 'separate' || layout === 'combined';
}

function layoutHasCameras(layout) {
  return layout === 'cam_only' || layout === 'separate' || layout === 'combined';
}

function formatModelDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('de-DE');
}

function espModelDetail(model) {
  const ips = (model?.hosts || [])
    .map((host) => host?.ip)
    .filter(Boolean);
  const trained = formatModelDate(model?.trained_at);
  const quantized = formatModelDate(model?.quantized_at);
  const parts = [];
  if (ips.length) parts.push(ips.join(', '));
  if (trained) parts.push(`trainiert ${trained}`);
  if (quantized) parts.push(`quantisiert ${quantized}`);
  return parts.join(' · ');
}

function cameraIpLabel(cam, formData) {
  if (formData?.deviceLayout === 'combined' && cam?.role === 'master') {
    return String(formData.taubenschiesser?.ip || '').trim();
  }
  if (cam?.type === 'tapo') return String(cam.tapo?.ip || '').trim();
  if (cam?.type === 'raspberry-pi') return String(cam.raspberryPi?.ip || '').trim();
  if (cam?.type === 'esp32-p4') return String(cam.esp32P4?.ip || '').trim();
  return '';
}

function normalizeResolutionForSquare(resolution, square) {
  const opts = resolutionOptions(square);
  const cur = resolution == null || resolution === ''
    ? (square ? '640' : '640x480')
    : String(resolution);
  if (opts.some((o) => o.value === cur)) return cur;
  // Map common WIDTHxHEIGHT → side when enabling square
  if (square && cur.includes('x')) {
    const [w] = cur.split('x');
    if (opts.some((o) => o.value === w)) return w;
  }
  // Map side → WIDTHxHEIGHT heuristic when disabling square
  if (!square && cur && !cur.includes('x')) {
    const mapped = {
      640: '640x480',
      800: '1280x720',
      1024: '1280x720',
      1280: '1280x720',
      1920: '1920x1080'
    }[cur];
    if (mapped && opts.some((o) => o.value === mapped)) return mapped;
  }
  return '';
}

const Devices = () => {
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [openDialog, setOpenDialog] = useState(false);
  const [editingDevice, setEditingDevice] = useState(null);
  const [expandedCameras, setExpandedCameras] = useState({});
  const [shootTestLoading, setShootTestLoading] = useState(false);
  const [catalogModels, setCatalogModels] = useState([]);
  const [modelToAdd, setModelToAdd] = useState({});
  const [routeDialogOpen, setRouteDialogOpen] = useState(false);
  const [routeDeviceId, setRouteDeviceId] = useState(null);
  const [formData, setFormData] = useState({
    name: '',
    deviceLayout: 'separate',
    location: { name: '', coordinates: { lat: 0, lng: 0 } },
    taubenschiesser: { ip: '', invertRotation: false, invertTilt: false, shootingTimeMs: 500, stabilizeTimeMs: 500, maxWaitBetweenMovesSeconds: 20, shootUseWater: true, shootUseLaser: true, shootUseAudio: false, shootUseFlash: false, shootLaserBlink: false, shootLaserBlinkMs: 100, postShotFovCalibrate: false },
    monitorArmed: false,
    ...emptyCameraForm()
  });
  const navigate = useNavigate();
  const {
    actionsConfig,
    setActionsConfig,
    newCoordinate,
    setNewCoordinate,
    editingIndex,
    updatingImages,
    handleModeChange,
    handleAddCoordinate,
    handleRemoveCoordinate,
    handleEditCoordinate,
    handleUpdateCoordinate,
    handleCancelEdit,
    handleUpdateImage,
    handleUpdateAllImages,
    fetchActionsConfig,
    saveActionsConfig,
    previewImage,
    previewLoading,
    previewError,
    handlePreviewCoordinate,
    clearPreview,
    stitchingInProgress,
    stitchingError,
    panoramaImage,
    panoramaStatistics,
    panoramaTransformationMatrices,
    panoramaImageSizes,
    handleStitchPanorama,
    handleSavePanorama,
    handleSaveRoutePointSettings
  } = useRouteManagement(routeDeviceId);

  useEffect(() => {
    fetchDevices();
  }, []);


  const fetchDevices = async () => {
    try {
      const response = await axios.get('/api/devices');
      setDevices(response.data);
    } catch (error) {
      toast.error('Fehler beim Laden der Geräte');
    } finally {
      setLoading(false);
    }
  };

  const initialExpandedCameras = (cameras) => {
    const list = Array.isArray(cameras) ? cameras : [];
    if (list.length <= 1) {
      return Object.fromEntries(list.map((cam) => [cam.id, true]));
    }
    return {};
  };

  const toggleCameraExpanded = (id) => {
    setExpandedCameras((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleOpenDialog = (device = null) => {
    if (device) {
      setEditingDevice(device);
      const camState = ensureFormCameras(device);
      setExpandedCameras(initialExpandedCameras(camState.cameras));
      setFormData({
        name: device.name,
        deviceLayout: device.deviceLayout || 'separate',
        location: device.location || { name: '', coordinates: { lat: 0, lng: 0 } },
        taubenschiesser: {
          ip: device.taubenschiesser?.ip || '',
          invertRotation: device.taubenschiesser?.invertRotation || false,
          invertTilt: device.taubenschiesser?.invertTilt || false,
          shootingTimeMs: device.taubenschiesser?.shootingTimeMs ?? 500,
          stabilizeTimeMs: device.taubenschiesser?.stabilizeTimeMs ?? 500,
          maxWaitBetweenMovesSeconds: device.taubenschiesser?.maxWaitBetweenMovesSeconds
            ?? device.actions?.waitBetweenMovesSeconds
            ?? 20,
          shootLaserBlink: device.taubenschiesser?.shootLaserBlink ?? false,
          shootLaserBlinkMs: device.taubenschiesser?.shootLaserBlinkMs ?? 100,
          shootUseWater: device.taubenschiesser?.shootUseWater !== false,
          shootUseLaser: device.taubenschiesser?.shootUseLaser !== false,
          shootUseAudio: device.taubenschiesser?.shootUseAudio ?? false,
          shootUseFlash: device.taubenschiesser?.shootUseFlash ?? false,
          postShotFovCalibrate: !!device.taubenschiesser?.postShotFovCalibrate
        },
        monitorArmed: !!device.monitorArmed,
        detectionChecks: [],
        ...camState,
        cameras: hydrateCameraChecks(camState.cameras, device)
      });
    } else {
      setEditingDevice(null);
      const camState = emptyCameraForm();
      setExpandedCameras(initialExpandedCameras(camState.cameras));
      setFormData({
        name: '',
        deviceLayout: 'separate',
        location: { name: '', coordinates: { lat: 0, lng: 0 } },
        taubenschiesser: { ip: '', invertRotation: false, invertTilt: false, shootingTimeMs: 500, stabilizeTimeMs: 500, maxWaitBetweenMovesSeconds: 20, shootUseWater: true, shootUseLaser: true, shootUseAudio: false, shootUseFlash: false, shootLaserBlink: false, shootLaserBlinkMs: 100, postShotFovCalibrate: false },
        monitorArmed: false,
        detectionChecks: [],
        ...camState
      });
    }
    setModelToAdd({});
    setOpenDialog(true);
    axios.get('/api/models')
      .then((response) => setCatalogModels(response.data.models || []))
      .catch(() => setCatalogModels([]));
  };

  const catalogModel = (modelId) => catalogModels.find((model) => model.id === modelId);

  const deviceShootCaps = (taubenschiesser = formData.taubenschiesser || {}) => ([
    { key: 'water', label: 'Wasser', enabled: taubenschiesser.shootUseWater !== false },
    { key: 'laser', label: 'Laser', enabled: taubenschiesser.shootUseLaser !== false },
    { key: 'audio', label: 'Audio', enabled: !!taubenschiesser.shootUseAudio },
    { key: 'flash', label: 'Blitz', enabled: !!taubenschiesser.shootUseFlash }
  ]);

  const defaultShootForDevice = () => ({
    water: true,
    laser: true,
    audio: !!formData.taubenschiesser?.shootUseAudio,
    flash: !!formData.taubenschiesser?.shootUseFlash
  });

  const defaultClassReaction = (name) => {
    const value = String(name || '').trim().toLowerCase();
    if (value === 'cat' || value === 'cats' || value === 'katze') return 'save';
    const birdWords = ['bird', 'birds', 'vogel', 'pigeon', 'dove', 'taube'];
    if (birdWords.includes(value)) return 'save_and_shoot';
    return 'save';
  };

  const hydrateDetectionChecks = (checks, taubenschiesser) => {
    const caps = {
      water: taubenschiesser?.shootUseWater !== false,
      laser: taubenschiesser?.shootUseLaser !== false,
      audio: !!taubenschiesser?.shootUseAudio,
      flash: !!taubenschiesser?.shootUseFlash
    };
    return (Array.isArray(checks) ? checks : []).map((check) => ({
      ...check,
      classes: (check.classes || []).map((item) => {
        if (item.reaction !== 'save_and_shoot') return { name: item.name, reaction: item.reaction || 'save' };
        const stored = item.shoot && typeof item.shoot === 'object';
        return {
          name: item.name,
          reaction: 'save_and_shoot',
          shoot: stored ? {
            water: item.shoot.water === true,
            laser: item.shoot.laser === true,
            audio: item.shoot.audio === true,
            flash: item.shoot.flash === true
          } : {
            water: true,
            laser: true,
            audio: caps.audio,
            flash: caps.flash
          }
        };
      })
    }));
  };

  const hydrateCameraChecks = (cameras, device) => {
    const list = Array.isArray(cameras) ? cameras : [];
    const anyCameraChecks = list.some((camera) => (camera.detectionChecks || []).length);
    return list.map((camera) => {
      const source = (!anyCameraChecks && camera.role === 'master')
        ? (device.detectionChecks || [])
        : (camera.detectionChecks || []);
      return {
        ...camera,
        detectionChecks: hydrateDetectionChecks(source, device.taubenschiesser)
      };
    });
  };

  const deviceHasCameraChecks = (cameras = formData.cameras) => (
    (cameras || []).some((camera) => (camera.detectionChecks || []).length)
  );

  const addDetectionModel = (cameraId) => {
    const model = catalogModel(modelToAdd[cameraId]);
    if (!model) return;
    const camera = (formData.cameras || []).find((item) => item.id === cameraId);
    if ((camera?.detectionChecks || []).some((check) => check.modelId === model.id)) {
      toast.error('Dieses Modell ist an dieser Kamera schon eingetragen');
      return;
    }
    const classes = (model.classes || []).map((name) => {
      const reaction = defaultClassReaction(name);
      return reaction === 'save_and_shoot'
        ? { name, reaction, shoot: defaultShootForDevice() }
        : { name, reaction };
    }).filter((item) => {
      const value = String(item.name || '').toLowerCase();
      return value === 'bird' || value === 'cat' || (model.classes || []).length <= 8;
    });
    const host = (model.hosts || [])[0];
    setFormData((prev) => ({
      ...prev,
      cameras: (prev.cameras || []).map((item) => (
        item.id === cameraId
          ? {
            ...item,
            detectionChecks: [
              ...(item.detectionChecks || []),
              {
                modelId: model.id,
                hostIp: host?.ip || '',
                hostPort: host?.port || 8080,
                classes: classes.length ? classes : (model.classes || []).slice(0, 1).map((name) => {
                  const reaction = defaultClassReaction(name);
                  return reaction === 'save_and_shoot'
                    ? { name, reaction, shoot: defaultShootForDevice() }
                    : { name, reaction };
                })
              }
            ]
          }
          : item
      ))
    }));
    setModelToAdd((prev) => ({ ...prev, [cameraId]: '' }));
  };

  const updateDetectionCheck = (cameraId, modelId, patch) => {
    setFormData((prev) => ({
      ...prev,
      cameras: (prev.cameras || []).map((camera) => (
        camera.id === cameraId
          ? {
            ...camera,
            detectionChecks: (camera.detectionChecks || []).map((check) => (
              check.modelId === modelId ? { ...check, ...patch } : check
            ))
          }
          : camera
      ))
    }));
  };

  const setCameras = (nextListOrFn) => {
    setFormData((prev) => {
      const prevList = prev.cameras || [];
      const nextList = typeof nextListOrFn === 'function' ? nextListOrFn(prevList) : nextListOrFn;
      const cameras = normalizeRole(nextList);
      return {
        ...prev,
        cameras,
        camera: legacyCameraFromCameras(cameras, prev.camera)
      };
    });
  };

  const updateCameraAt = (id, patch) => {
    setCameras((list) => list.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const updateCameraNested = (id, key, nestedPatch) => {
    setCameras((list) => list.map((c) => {
      if (c.id !== id) return c;
      const prevNested = c[key] || (
        key === 'tapo' ? defaultTapo()
          : key === 'esp32P4' ? defaultEsp32P4()
            : defaultRaspberryPi()
      );
      return { ...c, [key]: { ...prevNested, ...nestedPatch } };
    }));
  };

  const addCamera = (type = 'raspberry-pi') => {
    let createdId = '';
    setCameras((list) => {
      const role = list.length === 0 ? 'master' : 'slave';
      const entry = createCameraEntry(type, role);
      createdId = entry.id;
      return [...list, entry];
    });
    if (createdId) {
      setExpandedCameras((prev) => ({ ...prev, [createdId]: true }));
    }
  };

  const removeCamera = (id) => {
    setCameras((list) => {
      const next = list.filter((c) => c.id !== id);
      if (!next.length) {
        toast.warning('Mindestens eine Kamera behalten');
        return list;
      }
      return next;
    });
  };

  const setMasterCamera = (id) => {
    setCameras((list) => list.map((c) => ({
      ...c,
      role: c.id === id ? 'master' : 'slave',
      enabled: true
    })));
  };

  const setDeviceLayout = (nextLayout) => {
    let createdId = '';
    setFormData((prev) => {
      const layout = DEVICE_LAYOUT_OPTIONS.some((o) => o.value === nextLayout)
        ? nextLayout
        : 'separate';
      let next = { ...prev, deviceLayout: layout };
      if (layout === 'combined') {
        let cameras = [...(prev.cameras || [])];
        if (cameras.length === 0) {
          const entry = createCameraEntry('esp32-p4', 'master', 'ESP-P4');
          cameras = [entry];
          createdId = entry.id;
        }
        const ip = (prev.taubenschiesser?.ip || '').trim();
        if (ip) {
          cameras = cameras.map((c) => {
            if (c.role !== 'master') return c;
            if (c.type === 'esp32-p4') {
              return { ...c, esp32P4: { ...(c.esp32P4 || defaultEsp32P4()), ip } };
            }
            if (c.type === 'raspberry-pi') {
              return { ...c, raspberryPi: { ...(c.raspberryPi || defaultRaspberryPi()), ip } };
            }
            if (c.type === 'tapo') {
              return { ...c, tapo: { ...(c.tapo || defaultTapo()), ip } };
            }
            return c;
          });
        }
        cameras = normalizeRole(cameras);
        next = {
          ...next,
          cameras,
          camera: legacyCameraFromCameras(cameras, prev.camera)
        };
      }
      return next;
    });
    if (createdId) {
      setExpandedCameras((prev) => ({ ...prev, [createdId]: true }));
    }
  };

  const setSharedDeviceIp = (ip) => {
    setFormData((prev) => {
      const cameras = (prev.cameras || []).map((c) => {
        if (c.role !== 'master' && (prev.cameras || []).some((x) => x.role === 'master')) {
          return c;
        }
        const isMaster = c.role === 'master'
          || !(prev.cameras || []).some((x) => x.role === 'master');
        if (!isMaster) return c;
        if (c.type === 'esp32-p4') {
          return { ...c, esp32P4: { ...(c.esp32P4 || defaultEsp32P4()), ip } };
        }
        if (c.type === 'raspberry-pi') {
          return { ...c, raspberryPi: { ...(c.raspberryPi || defaultRaspberryPi()), ip } };
        }
        if (c.type === 'tapo') {
          return { ...c, tapo: { ...(c.tapo || defaultTapo()), ip } };
        }
        return c;
      });
      const normalized = normalizeRole(cameras);
      return {
        ...prev,
        taubenschiesser: { ...prev.taubenschiesser, ip },
        cameras: normalized,
        camera: legacyCameraFromCameras(normalized, prev.camera)
      };
    });
  };

  const handleCloseDialog = () => {
    setOpenDialog(false);
    setEditingDevice(null);
  };

  const handleShootTest = async () => {
    if (!editingDevice?._id) return;
    const durationMs = Number(formData.taubenschiesser.shootingTimeMs);
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      toast.error('Bitte eine gültige Schussdauer (ms) eingeben.');
      return;
    }
    const laserBlink = !!formData.taubenschiesser.shootLaserBlink;
    const useWater = formData.taubenschiesser.shootUseWater !== false;
    const useLaser = formData.taubenschiesser.shootUseLaser !== false;
    const useAudio = !!formData.taubenschiesser.shootUseAudio;
    const useFlash = !!formData.taubenschiesser.shootUseFlash;
    let laserBlinkMs = Number(formData.taubenschiesser.shootLaserBlinkMs ?? 100);
    if (laserBlink && useLaser) {
      if (!Number.isFinite(laserBlinkMs)) laserBlinkMs = 100;
      laserBlinkMs = Math.min(500, Math.max(20, laserBlinkMs));
    }
    setShootTestLoading(true);
    try {
      await axios.post(`/api/device-control/${editingDevice._id}/control`, {
        action: 'shoot',
        durationMs,
        useWater,
        useLaser,
        useAudio,
        useFlash,
        ...(useLaser && laserBlink ? { laserBlink: true, laserBlinkMs } : {})
      });
      const parts = [`${durationMs} ms`];
      if (useWater) parts.push('Wasser an');
      else parts.push('Wasser aus');
      if (useLaser) parts.push(laserBlink ? `Laser blinkend ${laserBlinkMs} ms` : 'Laser fest');
      else parts.push('Laser aus');
      if (useAudio) parts.push('Audio an');
      if (useFlash) parts.push('Blitz an');
      toast.success(`Test-Schuss gesendet (${parts.join(', ')})`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Test-Schuss fehlgeschlagen');
    } finally {
      setShootTestLoading(false);
    }
  };

  const handleRouteDialogOpen = async (deviceId) => {
    setRouteDeviceId(deviceId);
    const result = await fetchActionsConfig(deviceId);
    if (!result.success && result?.message) {
      toast.error(`Fehler beim Laden der Route: ${result.message}`);
      return;
    }
    setRouteDialogOpen(true);
  };

  const handleRouteDialogClose = () => {
    setRouteDialogOpen(false);
    setRouteDeviceId(null);
    handleCancelEdit();
    clearPreview();
  };

  const handleSaveActionsConfig = async () => {
    const result = await saveActionsConfig(routeDeviceId);
    if (result.success) {
      toast.success(result.message);
      handleRouteDialogClose();
    } else {
      toast.error(`Fehler: ${result?.message || 'Route konnte nicht gespeichert werden'}`);
    }
  };

  const handleCoordinateImageUpdate = async (index) => {
    const result = await handleUpdateImage(index, routeDeviceId);
    if (!result?.success && result?.message) {
      toast.error(result.message);
    }
  };

  const handleAllImagesUpdate = async () => {
    const result = await handleUpdateAllImages(routeDeviceId);
    if (!result?.success && result?.message) {
      toast.error(result.message);
    }
  };

  const handlePreviewCoordinateRequest = async () => {
    const result = await handlePreviewCoordinate(routeDeviceId, newCoordinate);
    if (!result?.success && result?.message) {
      toast.error(result.message);
    }
  };

  const handleReorderCoordinates = (draggedIndex, dropIndex) => {
    const newCoordinates = [...actionsConfig.route.coordinates];
    const draggedItem = newCoordinates[draggedIndex];
    newCoordinates.splice(draggedIndex, 1);
    newCoordinates.splice(dropIndex, 0, draggedItem);
    
    // Update order values
    const updatedCoordinates = newCoordinates.map((coord, idx) => ({
      ...coord,
      order: idx
    }));
    
    setActionsConfig(prev => ({
      ...prev,
      route: {
        ...prev.route,
        coordinates: updatedCoordinates
      }
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const layout = formData.deviceLayout || 'separate';
    if (layoutHasMotion(layout) && !(formData.taubenschiesser?.ip || '').trim()) {
      toast.error(layout === 'combined'
        ? 'Geräte-IP ist erforderlich'
        : 'Taubenschiesser-IP ist erforderlich');
      return;
    }
    if (layoutHasCameras(layout) && !(formData.cameras || []).length) {
      toast.error('Mindestens eine Kamera ist erforderlich');
      return;
    }
    const incomplete = (formData.cameras || []).some((camera) => (
      (camera.detectionChecks || []).some((check) => !(check.classes || []).length)
    ));
    if (incomplete) {
      toast.error('Jedes Erkennungsmodell braucht mindestens eine Klasse');
      return;
    }
    const missingShot = (formData.cameras || []).some((camera) => (
      (camera.detectionChecks || []).some((check) => (
        (check.classes || []).some((item) => (
          item.reaction === 'save_and_shoot'
          && !(item.shoot?.water || item.shoot?.laser || item.shoot?.audio || item.shoot?.flash)
        ))
      ))
    ));
    if (missingShot) {
      toast.error('Bei Speichern und schießen mindestens ein Schussmittel wählen');
      return;
    }
    const payload = { ...formData, deviceLayout: layout };
    if (layout === 'motion_only') {
      payload.cameras = [];
    }
    if (layout === 'cam_only') {
      payload.taubenschiesser = { ...payload.taubenschiesser, ip: '' };
    }
    try {
      if (editingDevice) {
        await axios.put(`/api/devices/${editingDevice._id}`, payload);
        toast.success('Gerät erfolgreich aktualisiert');
      } else {
        await axios.post('/api/devices', payload);
        toast.success('Gerät erfolgreich erstellt');
      }
      fetchDevices();
      handleCloseDialog();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Fehler beim Speichern des Geräts');
    }
  };

  const handleDelete = async (deviceId) => {
    if (window.confirm(
      'Gerät wirklich löschen?\n\n'
      + 'Alle zugehörigen Erkennungen, Bilder, Routen- und Panorama-Daten werden unwiderruflich gelöscht.'
    )) {
      try {
        await axios.delete(`/api/devices/${deviceId}`);
        toast.success('Gerät und zugehörige Bilder gelöscht');
        fetchDevices();
      } catch (error) {
        toast.error('Fehler beim Löschen des Geräts');
      }
    }
  };

  const getStatusIcon = (status) => {
    switch (status) {
      case 'online':
        return <OnlineIcon color="success" />;
      case 'offline':
        return <OfflineIcon color="error" />;
      case 'maintenance':
        return <WarningIcon color="warning" />;
      default:
        return <OfflineIcon color="disabled" />;
    }
  };

  const getStatusColor = (status) => {
    switch (status) {
      case 'online':
        return 'success';
      case 'offline':
        return 'error';
      case 'maintenance':
        return 'warning';
      default:
        return 'default';
    }
  };

  const columns = [
    {
      field: 'name',
      headerName: 'Name',
      width: 200,
      renderCell: (params) => (
        <Box display="flex" alignItems="center">
          {getStatusIcon(params.row.status)}
          <Typography sx={{ ml: 1 }}>{params.value}</Typography>
        </Box>
      )
    },
    {
      field: 'status',
      headerName: 'Gesamt-Status',
      width: 120,
      renderCell: (params) => (
        <Chip
          label={params.value}
          size="small"
          color={getStatusColor(params.value)}
        />
      )
    },
    {
      field: 'deviceLayout',
      headerName: 'Layout',
      width: 170,
      renderCell: (params) => (
        <Chip
          label={layoutLabel(params.value || 'separate')}
          size="small"
          variant="outlined"
        />
      )
    },
    {
      field: 'taubenschiesserStatus',
      headerName: 'Taubenschiesser',
      width: 120,
      renderCell: (params) => (
        <Chip
          label={params.value}
          size="small"
          color={getStatusColor(params.value)}
        />
      )
    },
    {
      field: 'cameraStatus',
      headerName: 'Kamera',
      width: 120,
      renderCell: (params) => (
        <Chip
          label={params.value}
          size="small"
          color={getStatusColor(params.value)}
        />
      )
    },
    {
      field: 'lastSeen',
      headerName: 'Letztes Signal',
      width: 180,
      renderCell: (params) => (
        <Typography variant="body2">
          {new Date(params.value).toLocaleString()}
        </Typography>
      )
    },
    {
      field: 'actions',
      headerName: 'Aktionen',
      width: 250,
      sortable: false,
      renderCell: (params) => (
        <Box>
          <IconButton
            size="small"
            onClick={() => navigate(`/devices/${params.row._id}`)}
            title="Gerät anzeigen"
          >
            <ViewIcon />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => handleRouteDialogOpen(params.row._id)}
            title="Route bearbeiten"
          >
            <RouteIcon />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => handleOpenDialog(params.row)}
            title="Gerät bearbeiten"
          >
            <EditIcon />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => handleDelete(params.row._id)}
            color="error"
            title="Gerät löschen"
          >
            <DeleteIcon />
          </IconButton>
        </Box>
      )
    }
  ];

  return (
    <Box>
      <Box display="flex" justifyContent="space-between" alignItems="center" mb={3}>
        <Typography variant="h4">
          Geräte
        </Typography>
        <Button
          variant="contained"
          startIcon={<AddIcon />}
          onClick={() => handleOpenDialog()}
        >
          Neues Gerät
        </Button>
      </Box>

      <Card>
        <CardContent>
          <DataGrid
            rows={devices}
            columns={columns}
            loading={loading}
            getRowId={(row) => row._id}
            pageSizeOptions={[10, 25, 50]}
            initialState={{
              pagination: {
                paginationModel: { pageSize: 10 }
              }
            }}
            disableRowSelectionOnClick
          />
        </CardContent>
      </Card>

      {/* Add/Edit Device Dialog */}
      <Dialog open={openDialog} onClose={handleCloseDialog} maxWidth="sm" fullWidth>
        <DialogTitle>
          {editingDevice ? 'Gerät bearbeiten' : 'Neues Gerät'}
        </DialogTitle>
        <form onSubmit={handleSubmit}>
          <DialogContent>
            {layoutHasCameras(formData.deviceLayout) && !deviceHasCameraChecks() && (
              <Alert severity="warning" sx={{ mb: 1.5 }}>
                Kein Erkennungsmodell eingetragen. Der Monitor prüft das Bild nicht,
                speichert nichts und schießt nicht.
              </Alert>
            )}
            <TextField
              autoFocus
              margin="dense"
              label="Name"
              fullWidth
              variant="outlined"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              required
            />
            <FormControl fullWidth margin="dense">
              <InputLabel id="device-layout-label">Geräte-Layout</InputLabel>
              <Select
                labelId="device-layout-label"
                label="Geräte-Layout"
                value={formData.deviceLayout || 'separate'}
                onChange={(e) => setDeviceLayout(e.target.value)}
              >
                {DEVICE_LAYOUT_OPTIONS.map((o) => (
                  <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>
                ))}
              </Select>
            </FormControl>
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
              {formData.deviceLayout === 'cam_only' && 'Nur Kameras — kein Shooter/Bewegung.'}
              {formData.deviceLayout === 'motion_only' && 'Nur Shooter-ESP — keine Kameras.'}
              {formData.deviceLayout === 'combined' && 'Eine IP für Bewegung und Kamera (typisch ESP-P4).'}
              {(formData.deviceLayout === 'separate' || !formData.deviceLayout) && 'Shooter und Kameras getrennt (bisheriges Standard-Setup).'}
            </Typography>
            <TextField
              margin="dense"
              label="Standort"
              fullWidth
              variant="outlined"
              value={formData.location.name}
              onChange={(e) => setFormData({
                ...formData,
                location: { ...formData.location, name: e.target.value }
              })}
            />
            {/* Motion / Taubenschiesser Configuration */}
            {layoutHasMotion(formData.deviceLayout) && (
            <>
            <TextField
              margin="dense"
              label={formData.deviceLayout === 'combined' ? 'Geräte-IP' : 'Taubenschiesser IP'}
              fullWidth
              variant="outlined"
              value={formData.taubenschiesser.ip}
              onChange={(e) => {
                if (formData.deviceLayout === 'combined') {
                  setSharedDeviceIp(e.target.value);
                } else {
                  setFormData({
                    ...formData,
                    taubenschiesser: { ...formData.taubenschiesser, ip: e.target.value }
                  });
                }
              }}
              placeholder="192.168.1.100"
              required
              helperText={formData.deviceLayout === 'combined'
                ? 'Wird auch als Master-Kamera-IP übernommen'
                : undefined}
            />
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mt: 1.5, flexWrap: 'wrap' }}>
              <TextField
                margin="dense"
                label="Stabilize (ms)"
                type="number"
                variant="outlined"
                value={formData.taubenschiesser.stabilizeTimeMs ?? 500}
                onChange={(e) => setFormData({
                  ...formData,
                  taubenschiesser: { ...formData.taubenschiesser, stabilizeTimeMs: e.target.value === '' ? 500 : Number(e.target.value) }
                })}
                inputProps={{ min: 0, step: 50 }}
                sx={{ width: 140 }}
              />
              <TextField
                margin="dense"
                label="Max Wait zwischen Moves (s)"
                type="number"
                variant="outlined"
                value={formData.taubenschiesser.maxWaitBetweenMovesSeconds ?? 20}
                onChange={(e) => setFormData({
                  ...formData,
                  taubenschiesser: {
                    ...formData.taubenschiesser,
                    maxWaitBetweenMovesSeconds: Math.min(300, Math.max(5, Number(e.target.value) || 20))
                  }
                })}
                inputProps={{ min: 5, max: 300, step: 1 }}
                sx={{ width: 190 }}
              />
            </Box>
            <Box sx={{ mt: 2, p: 2, border: 1, borderColor: 'divider', borderRadius: 1 }}>
              <Typography variant="subtitle2" sx={{ mb: 0.5, fontWeight: 'bold' }}>
                Schuss
              </Typography>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
                Geräteweit, auch bei Frost oder über Home Assistant. Aus sperrt das Mittel bei allen Modellen. Die Auswahl beim Modell bleibt erhalten und gilt wieder, sobald es oben wieder an ist.
              </Typography>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
                <TextField
                  margin="dense"
                  label="Schussdauer (ms)"
                  type="number"
                  variant="outlined"
                  value={formData.taubenschiesser.shootingTimeMs ?? 500}
                  onChange={(e) => setFormData({
                    ...formData,
                    taubenschiesser: { ...formData.taubenschiesser, shootingTimeMs: e.target.value === '' ? 500 : Number(e.target.value) }
                  })}
                  inputProps={{ min: 0, step: 50 }}
                  sx={{ width: 160 }}
                  helperText="Wasser, Laser, Blitz"
                />
                {editingDevice?._id && (
                  <Button
                    variant="outlined"
                    size="small"
                    onClick={handleShootTest}
                    disabled={shootTestLoading}
                  >
                    {shootTestLoading ? 'Sende…' : 'Test-Schuss'}
                  </Button>
                )}
              </Box>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', mt: 0.5 }}>
              <FormControlLabel
                control={
                  <Switch
                    checked={!!formData.monitorArmed}
                    onChange={(e) => setFormData({
                      ...formData,
                      monitorArmed: e.target.checked
                    })}
                    color="error"
                  />
                }
                label="Scharf (Armed)"
              />
              </Box>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>
                Scharf: schießen, wenn eine Klasse „Speichern und schießen“ sagt. Sicher: nur speichern.
              </Typography>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
              <FormControlLabel
                control={
                  <Switch
                    checked={formData.taubenschiesser.shootUseWater !== false}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: {
                        ...formData.taubenschiesser,
                        shootUseWater: e.target.checked
                      }
                    })}
                  />
                }
                label="Wasser"
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={formData.taubenschiesser.shootUseLaser !== false}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: {
                        ...formData.taubenschiesser,
                        shootUseLaser: e.target.checked
                      }
                    })}
                  />
                }
                label="Laser"
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={!!formData.taubenschiesser.shootUseAudio}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: {
                        ...formData.taubenschiesser,
                        shootUseAudio: e.target.checked
                      }
                    })}
                  />
                }
                label="Audio"
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={!!formData.taubenschiesser.shootUseFlash}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: {
                        ...formData.taubenschiesser,
                        shootUseFlash: e.target.checked
                      }
                    })}
                  />
                }
                label="Blitz"
              />
              </Box>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mt: 0.5, flexWrap: 'wrap' }}>
                <FormControlLabel
                  control={
                    <Switch
                      checked={!!formData.taubenschiesser.shootLaserBlink}
                      disabled={formData.taubenschiesser.shootUseLaser === false}
                      onChange={(e) => setFormData({
                        ...formData,
                        taubenschiesser: {
                          ...formData.taubenschiesser,
                          shootLaserBlink: e.target.checked
                        }
                      })}
                    />
                  }
                  label="Laser blinkt"
                />
                <TextField
                  margin="dense"
                  label="Blink-Intervall (ms)"
                  type="number"
                  variant="outlined"
                  value={formData.taubenschiesser.shootLaserBlinkMs ?? 100}
                  onChange={(e) => setFormData({
                    ...formData,
                    taubenschiesser: {
                      ...formData.taubenschiesser,
                      shootLaserBlinkMs: Math.min(500, Math.max(20, Number(e.target.value) || 100))
                    }
                  })}
                  inputProps={{ min: 20, max: 500, step: 10 }}
                  disabled={formData.taubenschiesser.shootUseLaser === false || !formData.taubenschiesser.shootLaserBlink}
                  sx={{ width: 170 }}
                />
              </Box>
            </Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mt: 1.5, flexWrap: 'wrap' }}>
              <FormControlLabel
                control={
                  <Switch
                    checked={!!formData.taubenschiesser.postShotFovCalibrate}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: {
                        ...formData.taubenschiesser,
                        postShotFovCalibrate: e.target.checked
                      }
                    })}
                  />
                }
                label="FOV bei Erkennung kalibrieren"
              />
            </Box>
            {!!formData.taubenschiesser.postShotFovCalibrate && (
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5, mb: 0.5 }}>
                Nach Speichern einer Tauben-Erkennung: Bildabgleich und FOV-Sample auf die Detection
                (bei scharfem Monitor nach dem Schuss am Aim, sonst vom Wegpunkt). Schreibt kein FOV ins Gerät.
              </Typography>
            )}
            <Box sx={{ mt: 2, mb: 1 }}>
              <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 'bold' }}>
                Position-Invertierung
              </Typography>
              <FormControlLabel
                control={
                  <Switch
                    checked={formData.taubenschiesser.invertRotation || false}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: { ...formData.taubenschiesser, invertRotation: e.target.checked }
                    })}
                  />
                }
                label="Rotation invertieren (180° - Wert)"
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={formData.taubenschiesser.invertTilt || false}
                    onChange={(e) => setFormData({
                      ...formData,
                      taubenschiesser: { ...formData.taubenschiesser, invertTilt: e.target.checked }
                    })}
                  />
                }
                label="Kippung invertieren (180° - Wert)"
              />
              <Alert severity="info" sx={{ mt: 1 }}>
                <Typography variant="body2">
                  Wenn aktiviert, werden alle Positionen aus den Routen-Elementen invertiert (180° - Wert).
                  Nützlich, wenn das Gerät in umgekehrter Richtung montiert ist.
                </Typography>
              </Alert>
            </Box>
            </>
            )}

            {/* Multi-camera Configuration */}
            {layoutHasCameras(formData.deviceLayout) && (
            <Box sx={{ mt: 2, mb: 1 }}>
              <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
                <Typography variant="subtitle1">Kameras</Typography>
                <Stack direction="row" spacing={1}>
                  <Button size="small" startIcon={<AddIcon />} onClick={() => addCamera('raspberry-pi')}>
                    PiCam
                  </Button>
                  <Button size="small" startIcon={<AddIcon />} onClick={() => addCamera('esp32-p4')}>
                    ESP-P4
                  </Button>
                  <Button size="small" startIcon={<AddIcon />} onClick={() => addCamera('tapo')}>
                    Tapo
                  </Button>
                  <Button size="small" startIcon={<AddIcon />} onClick={() => addCamera('direct')}>
                    RTSP
                  </Button>
                </Stack>
              </Stack>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
                Genau eine Master-Kamera steuert Aim/FOV/Schuss.
                Jede Kamera prüft ihr eigenes Bild mit den Modellen, die dort eingetragen sind.
                Mit „Foto vor Vertreibung“ macht die Kamera nach dem Aim und vor dem Schuss ein Still.
                „aktiv“ ist vorerst für alle Kameras fest an.
              </Typography>

              <RadioGroup
                value={(formData.cameras || []).find((c) => c.role === 'master')?.id || ''}
                onChange={(e) => setMasterCamera(e.target.value)}
              >
                {(formData.cameras || []).map((cam) => {
                  const cameraOpen = Boolean(expandedCameras[cam.id]);
                  const cameraIp = cameraIpLabel(cam, formData);
                  const typeTitle = CAMERA_TYPE_TITLES[cam.type] || cam.type || '';
                  const camName = String(cam.name || '').trim();
                  const cameraTitle = camName || typeTitle || 'Kamera';
                  const showType = Boolean(typeTitle && camName && camName !== typeTitle);
                  return (
                  <Card key={cam.id} variant="outlined" sx={{ mb: 1.5, p: 1.5 }}>
                    <Stack
                      direction="row"
                      alignItems="center"
                      spacing={1}
                      sx={{ mb: cameraOpen ? 1 : 0, cursor: 'pointer' }}
                      flexWrap="wrap"
                      onClick={() => toggleCameraExpanded(cam.id)}
                    >
                      <IconButton
                        size="small"
                        aria-label={cameraOpen ? 'Kamera zuklappen' : 'Kamera aufklappen'}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleCameraExpanded(cam.id);
                        }}
                        sx={{
                          transform: cameraOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                          transition: 'transform 0.2s'
                        }}
                      >
                        <ExpandMoreIcon fontSize="small" />
                      </IconButton>
                      <Chip
                        size="small"
                        label={cam.role === 'master' ? 'Master' : 'Slave'}
                        color={cam.role === 'master' ? 'primary' : 'default'}
                        variant={cam.role === 'master' ? 'filled' : 'outlined'}
                      />
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {cameraTitle}
                      </Typography>
                      {showType && (
                        <Typography variant="body2" color="text.secondary">
                          {typeTitle}
                        </Typography>
                      )}
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {cameraIp || '—'}
                      </Typography>
                      <Box sx={{ flex: 1 }} />
                      <IconButton
                        size="small"
                        color="error"
                        onClick={(event) => {
                          event.stopPropagation();
                          removeCamera(cam.id);
                        }}
                        disabled={(formData.cameras || []).length <= 1}
                        title="Kamera entfernen"
                      >
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Stack>

                    <Collapse in={cameraOpen} timeout="auto" unmountOnExit>
                    <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 0.5 }} flexWrap="wrap">
                      <FormControlLabel
                        value={cam.id}
                        control={<Radio size="small" />}
                        label="Master"
                      />
                      <FormControlLabel
                        control={(
                          <Switch
                            size="small"
                            checked
                            disabled
                          />
                        )}
                        label="aktiv"
                        title="Vorerst immer aktiv"
                      />
                      <FormControlLabel
                        control={(
                          <Checkbox
                            size="small"
                            checked={!!cam.photoBeforeDeterrence}
                            onChange={(e) => updateCameraAt(cam.id, {
                              photoBeforeDeterrence: e.target.checked
                            })}
                          />
                        )}
                        label="Foto vor Vertreibung"
                        title="Still nach Aim, bevor geschossen/vertrieben wird"
                      />
                    </Stack>
                    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
                      <TextField
                        size="small"
                        label="Name"
                        fullWidth
                        value={cam.name || ''}
                        onChange={(e) => updateCameraAt(cam.id, { name: e.target.value })}
                      />
                      <FormControl size="small" fullWidth>
                        <InputLabel>Typ</InputLabel>
                        <Select
                          label="Typ"
                          value={cam.type}
                          onChange={(e) => {
                            const type = e.target.value;
                            updateCameraAt(cam.id, {
                              type,
                              name: CAMERA_TYPE_TITLES[type] || cam.name,
                              useLocalImage: type === 'local'
                            });
                          }}
                        >
                          {Object.entries(CAMERA_TYPE_TITLES).map(([value, label]) => (
                            <MenuItem key={value} value={value}>{label}</MenuItem>
                          ))}
                        </Select>
                      </FormControl>
                    </Stack>

                    {cam.type === 'tapo' && (
                      <>
                        <TextField
                          margin="dense"
                          size="small"
                          label="Kamera IP"
                          fullWidth
                          value={formData.deviceLayout === 'combined' && cam.role === 'master'
                            ? (formData.taubenschiesser.ip || '')
                            : (cam.tapo?.ip || '')}
                          onChange={(e) => updateCameraNested(cam.id, 'tapo', { ip: e.target.value })}
                          placeholder="192.168.1.101"
                          disabled={formData.deviceLayout === 'combined' && cam.role === 'master'}
                          helperText={formData.deviceLayout === 'combined' && cam.role === 'master'
                            ? 'IP kommt vom Geräte-Layout (ein Gerät)'
                            : undefined}
                        />
                        <TextField
                          margin="dense"
                          size="small"
                          label="Benutzername"
                          fullWidth
                          value={cam.tapo?.username || ''}
                          onChange={(e) => updateCameraNested(cam.id, 'tapo', { username: e.target.value })}
                        />
                        <TextField
                          margin="dense"
                          size="small"
                          label="Passwort"
                          fullWidth
                          type="text"
                          value={cam.tapo?.password || ''}
                          onChange={(e) => updateCameraNested(cam.id, 'tapo', { password: e.target.value })}
                          helperText="Passwort ist sichtbar für Bearbeitung"
                        />
                        <FormControl fullWidth margin="dense" size="small">
                          <InputLabel>Stream</InputLabel>
                          <Select
                            label="Stream"
                            value={cam.tapo?.stream || 'stream1'}
                            onChange={(e) => updateCameraNested(cam.id, 'tapo', { stream: e.target.value })}
                          >
                            <MenuItem value="stream1">stream1</MenuItem>
                            <MenuItem value="stream2">stream2</MenuItem>
                          </Select>
                        </FormControl>
                        <TextField
                          margin="dense"
                          size="small"
                          label="Diagonal FOV (°)"
                          type="number"
                          fullWidth
                          value={cam.tapo?.fov ?? 110}
                          onChange={(e) => updateCameraNested(cam.id, 'tapo', {
                            fov: parseFloat(e.target.value) || 110
                          })}
                        />
                      </>
                    )}

                    {cam.type === 'raspberry-pi' && (
                      <>
                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems="flex-start" sx={{ mb: 1 }}>
                          <TextField
                            size="small"
                            label="PiCam IP / Hostname"
                            fullWidth
                            value={formData.deviceLayout === 'combined' && cam.role === 'master'
                              ? (formData.taubenschiesser.ip || '')
                              : (cam.raspberryPi?.ip || '')}
                            onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', { ip: e.target.value })}
                            placeholder="PiCam oder 192.168.x.x"
                            disabled={formData.deviceLayout === 'combined' && cam.role === 'master'}
                            helperText={formData.deviceLayout === 'combined' && cam.role === 'master'
                              ? 'IP kommt vom Geräte-Layout (ein Gerät)'
                              : undefined}
                          />
                          <TextField
                            size="small"
                            label="Port"
                            type="number"
                            sx={{ width: { xs: '100%', sm: 120 }, flexShrink: 0 }}
                            value={cam.raspberryPi?.port ?? 8080}
                            onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', {
                              port: parseInt(e.target.value, 10) || 8080
                            })}
                          />
                        </Stack>
                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
                          <TextField
                            size="small"
                            label="Bild-Endpoint"
                            fullWidth
                            value={cam.raspberryPi?.endpoint || '/image.jpg'}
                            onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', { endpoint: e.target.value })}
                          />
                          <TextField
                            size="small"
                            label="Stream-Endpoint"
                            fullWidth
                            value={cam.raspberryPi?.streamEndpoint || '/stream.mjpeg'}
                            onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', {
                              streamEndpoint: e.target.value
                            })}
                          />
                        </Stack>
                        <FormControlLabel
                          control={(
                            <Switch
                              checked={!!cam.raspberryPi?.flip}
                              onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', {
                                flip: e.target.checked
                              })}
                            />
                          )}
                          label="Bild um 180° drehen (flip)"
                        />
                        <TextField
                          margin="dense"
                          size="small"
                          label="FOV (°)"
                          type="number"
                          fullWidth
                          value={cam.raspberryPi?.fov ?? 75}
                          onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', {
                            fov: parseFloat(e.target.value) || 75
                          })}
                        />
                        <TextField
                          margin="dense"
                          size="small"
                          label="Drehwinkel (°)"
                          type="number"
                          fullWidth
                          value={cam.raspberryPi?.angle ?? 0}
                          onChange={(e) => {
                            const raw = parseFloat(e.target.value);
                            updateCameraNested(cam.id, 'raspberryPi', {
                              angle: Number.isNaN(raw) ? 0 : raw
                            });
                          }}
                        />
                        <FormControlLabel
                          control={(
                            <Switch
                              checked={cam.raspberryPi?.square == null ? true : !!cam.raspberryPi.square}
                              onChange={(e) => {
                                const square = e.target.checked;
                                updateCameraNested(cam.id, 'raspberryPi', {
                                  square,
                                  resolution: normalizeResolutionForSquare(
                                    cam.raspberryPi?.resolution,
                                    square
                                  )
                                });
                              }}
                            />
                          )}
                          label="Quadratischer Ausschnitt"
                        />
                        <FormControl fullWidth margin="dense" size="small">
                          <InputLabel>Auflösung</InputLabel>
                          <Select
                            label="Auflösung"
                            value={normalizeResolutionForSquare(
                              cam.raspberryPi?.resolution,
                              cam.raspberryPi?.square == null ? true : !!cam.raspberryPi.square
                            )}
                            onChange={(e) => updateCameraNested(cam.id, 'raspberryPi', {
                              resolution: e.target.value
                            })}
                          >
                            {resolutionOptions(cam.raspberryPi?.square == null ? true : !!cam.raspberryPi.square).map((o) => (
                              <MenuItem key={`pi-${o.value || 'default'}`} value={o.value}>
                                {o.label}
                              </MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                      </>
                    )}

                    {cam.type === 'esp32-p4' && (
                      <>
                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems="flex-start" sx={{ mb: 1 }}>
                          <TextField
                            size="small"
                            label="ESP-P4 IP / Hostname"
                            fullWidth
                            value={formData.deviceLayout === 'combined' && cam.role === 'master'
                              ? (formData.taubenschiesser.ip || '')
                              : (cam.esp32P4?.ip || '')}
                            onChange={(e) => updateCameraNested(cam.id, 'esp32P4', { ip: e.target.value })}
                            placeholder="ESP-P4 oder 192.168.x.x"
                            disabled={formData.deviceLayout === 'combined' && cam.role === 'master'}
                            helperText={formData.deviceLayout === 'combined' && cam.role === 'master'
                              ? 'IP kommt vom Geräte-Layout (ein Gerät)'
                              : undefined}
                          />
                          <TextField
                            size="small"
                            label="Port"
                            type="number"
                            sx={{ width: { xs: '100%', sm: 120 }, flexShrink: 0 }}
                            value={cam.esp32P4?.port ?? 8080}
                            onChange={(e) => updateCameraNested(cam.id, 'esp32P4', {
                              port: parseInt(e.target.value, 10) || 8080
                            })}
                          />
                        </Stack>
                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
                          <TextField
                            size="small"
                            label="Bild-Endpoint"
                            fullWidth
                            value={cam.esp32P4?.endpoint || '/image.jpg'}
                            onChange={(e) => updateCameraNested(cam.id, 'esp32P4', { endpoint: e.target.value })}
                          />
                          <TextField
                            size="small"
                            label="Stream-Endpoint"
                            fullWidth
                            value={cam.esp32P4?.streamEndpoint || '/stream.mjpeg'}
                            onChange={(e) => updateCameraNested(cam.id, 'esp32P4', {
                              streamEndpoint: e.target.value
                            })}
                          />
                        </Stack>
                        <FormControlLabel
                          control={(
                            <Switch
                              checked={!!cam.esp32P4?.flip}
                              onChange={(e) => updateCameraNested(cam.id, 'esp32P4', {
                                flip: e.target.checked
                              })}
                            />
                          )}
                          label="Bild um 180° drehen (flip)"
                        />
                        <TextField
                          margin="dense"
                          size="small"
                          label="FOV (°)"
                          type="number"
                          fullWidth
                          value={cam.esp32P4?.fov ?? 75}
                          onChange={(e) => updateCameraNested(cam.id, 'esp32P4', {
                            fov: parseFloat(e.target.value) || 75
                          })}
                        />
                        <TextField
                          margin="dense"
                          size="small"
                          label="Drehwinkel (°)"
                          type="number"
                          fullWidth
                          value={cam.esp32P4?.angle ?? 0}
                          onChange={(e) => {
                            const raw = parseFloat(e.target.value);
                            updateCameraNested(cam.id, 'esp32P4', {
                              angle: Number.isNaN(raw) ? 0 : raw
                            });
                          }}
                        />
                        <FormControlLabel
                          control={(
                            <Switch
                              checked={cam.esp32P4?.square == null ? true : !!cam.esp32P4.square}
                              onChange={(e) => {
                                const square = e.target.checked;
                                updateCameraNested(cam.id, 'esp32P4', {
                                  square,
                                  resolution: normalizeResolutionForSquare(
                                    cam.esp32P4?.resolution,
                                    square
                                  )
                                });
                              }}
                            />
                          )}
                          label="Quadratischer Ausschnitt"
                        />
                        <FormControl fullWidth margin="dense" size="small">
                          <InputLabel>Auflösung</InputLabel>
                          <Select
                            label="Auflösung"
                            value={normalizeResolutionForSquare(
                              cam.esp32P4?.resolution,
                              cam.esp32P4?.square == null ? true : !!cam.esp32P4.square
                            )}
                            onChange={(e) => updateCameraNested(cam.id, 'esp32P4', {
                              resolution: e.target.value
                            })}
                          >
                            {resolutionOptions(cam.esp32P4?.square == null ? true : !!cam.esp32P4.square).map((o) => (
                              <MenuItem key={`p4-${o.value || 'default'}`} value={o.value}>
                                {o.label}
                              </MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                      </>
                    )}

                    {cam.type === 'direct' && (
                      <TextField
                        margin="dense"
                        size="small"
                        label="RTSP URL"
                        fullWidth
                        value={cam.directUrl || ''}
                        onChange={(e) => updateCameraAt(cam.id, { directUrl: e.target.value })}
                        placeholder="rtsp://user:pass@ip:554/stream"
                      />
                    )}

                    {cam.type === 'local' && (
                      <TextField
                        margin="dense"
                        size="small"
                        label="Pfad zum Bild"
                        fullWidth
                        value={cam.localImagePath || ''}
                        onChange={(e) => updateCameraAt(cam.id, {
                          localImagePath: e.target.value,
                          useLocalImage: true
                        })}
                        placeholder="/Users/name/Documents/test.jpg"
                      />
                    )}

                    <Divider sx={{ my: 1.5 }} />
                    <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Erkennung</Typography>
                    <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
                      Modelle prüfen das Bild dieser Kamera. Geschossen wird nur, wenn das Modell,
                      das die Klasse gefunden hat, „Speichern und schießen“ erlaubt, und nur mit den Mitteln,
                      die dort angehakt sind. Ohne Modell wird dieses Bild nicht geprüft.
                    </Typography>
                    <Stack direction="row" spacing={1} sx={{ mb: 1.5 }}>
                      <FormControl size="small" fullWidth>
                        <InputLabel>Modell</InputLabel>
                        <Select
                          label="Modell"
                          value={modelToAdd[cam.id] || ''}
                          onChange={(e) => setModelToAdd((prev) => ({ ...prev, [cam.id]: e.target.value }))}
                        >
                          {catalogModels.map((model) => (
                            <MenuItem key={model.id} value={model.id} sx={{ alignItems: 'flex-start', whiteSpace: 'normal' }}>
                              <Box>
                                <Typography variant="body2">
                                  {model.name || model.id}
                                  {model.role === 'live' || model.isLiveFile ? ' · Produktiv' : ''}
                                  {model.role === 'esp' ? ' · ESP' : ''}
                                </Typography>
                                {model.role === 'esp' && espModelDetail(model) && (
                                  <Typography variant="caption" color="text.secondary" display="block">
                                    {espModelDetail(model)}
                                  </Typography>
                                )}
                              </Box>
                            </MenuItem>
                          ))}
                        </Select>
                      </FormControl>
                      <Button variant="outlined" onClick={() => addDetectionModel(cam.id)} disabled={!modelToAdd[cam.id]}>
                        Hinzufügen
                      </Button>
                    </Stack>
                    {(cam.detectionChecks || []).map((check) => {
                      const model = catalogModel(check.modelId);
                      const classNames = model?.classes?.length
                        ? model.classes
                        : (check.classes || []).map((item) => item.name);
                      const hosts = model?.hosts || [];
                      return (
                        <Card key={check.modelId} variant="outlined" sx={{ mb: 1.5, p: 1.5 }}>
                          <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
                            <Typography variant="body2" sx={{ fontWeight: 600, flex: 1 }}>
                              {model?.name || check.modelId}
                            </Typography>
                            {(model?.role === 'live' || model?.isLiveFile) && (
                              <Chip size="small" color="primary" label="Produktiv" />
                            )}
                            <IconButton
                              size="small"
                              color="error"
                              onClick={() => updateCameraAt(cam.id, {
                                detectionChecks: (cam.detectionChecks || []).filter((item) => item.modelId !== check.modelId)
                              })}
                              title="Modell entfernen"
                            >
                              <DeleteIcon fontSize="small" />
                            </IconButton>
                          </Stack>
                          {model?.role === 'esp' && espModelDetail(model) && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
                              {espModelDetail({
                                ...model,
                                hosts: check.hostIp
                                  ? [{ ip: check.hostIp }]
                                  : model.hosts
                              })}
                            </Typography>
                          )}
                          {(model?.role === 'esp' || hosts.length > 0) && (
                            <FormControl size="small" fullWidth sx={{ mb: 1 }}>
                              <InputLabel>ESP-IP</InputLabel>
                              <Select
                                label="ESP-IP"
                                value={check.hostIp ? `${check.hostIp}:${check.hostPort || 8080}` : ''}
                                onChange={(e) => {
                                  const [hostIp, port] = String(e.target.value).split(':');
                                  updateDetectionCheck(cam.id, check.modelId, {
                                    hostIp,
                                    hostPort: Number(port) || 8080
                                  });
                                }}
                              >
                                {hosts.map((host) => (
                                  <MenuItem key={`${host.ip}:${host.port || 8080}`} value={`${host.ip}:${host.port || 8080}`}>
                                    {host.ip}:{host.port || 8080}
                                  </MenuItem>
                                ))}
                              </Select>
                            </FormControl>
                          )}
                          {(classNames.length <= 8 ? classNames : (check.classes || []).map((item) => item.name)).map((name) => {
                            const current = (check.classes || []).find((item) => item.name === name);
                            return (
                              <React.Fragment key={name}>
                                <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
                                  <FormControlLabel
                                    sx={{ flex: 1, mr: 0 }}
                                    control={(
                                      <Checkbox
                                        size="small"
                                        checked={!!current}
                                        onChange={(e) => {
                                          const next = (check.classes || []).filter((item) => item.name !== name);
                                          if (e.target.checked) {
                                            const reaction = defaultClassReaction(name);
                                            next.push(reaction === 'save_and_shoot'
                                              ? { name, reaction, shoot: defaultShootForDevice() }
                                              : { name, reaction });
                                          }
                                          updateDetectionCheck(cam.id, check.modelId, { classes: next });
                                        }}
                                      />
                                    )}
                                    label={name}
                                  />
                                  <FormControl size="small" sx={{ minWidth: 190 }} disabled={!current}>
                                    <Select
                                      value={current?.reaction || 'save'}
                                      onChange={(e) => updateDetectionCheck(cam.id, check.modelId, {
                                        classes: (check.classes || []).map((item) => {
                                          if (item.name !== name) return item;
                                          const reaction = e.target.value;
                                          return reaction === 'save_and_shoot'
                                            ? { ...item, reaction, shoot: item.shoot || defaultShootForDevice() }
                                            : { name: item.name, reaction };
                                        })
                                      })}
                                    >
                                      <MenuItem value="save">Speichern</MenuItem>
                                      <MenuItem value="save_and_shoot">Speichern und schießen</MenuItem>
                                    </Select>
                                  </FormControl>
                                </Stack>
                                {current?.reaction === 'save_and_shoot' && (
                                  <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ mb: 1, pl: 4 }}>
                                    {deviceShootCaps().map((item) => (
                                      <FormControlLabel
                                        key={item.key}
                                        disabled={!item.enabled}
                                        control={(
                                          <Checkbox
                                            size="small"
                                            disabled={!item.enabled}
                                            checked={item.enabled && !!current.shoot?.[item.key]}
                                            onChange={(e) => updateDetectionCheck(cam.id, check.modelId, {
                                              classes: (check.classes || []).map((entry) => (
                                                entry.name === name
                                                  ? { ...entry, shoot: { ...(entry.shoot || {}), [item.key]: e.target.checked } }
                                                  : entry
                                              ))
                                            })}
                                          />
                                        )}
                                        label={item.label}
                                      />
                                    ))}
                                  </Stack>
                                )}
                              </React.Fragment>
                            );
                          })}
                          {classNames.length > 8 && (
                            <FormControl size="small" fullWidth>
                              <InputLabel>Klasse hinzufügen</InputLabel>
                              <Select
                                label="Klasse hinzufügen"
                                value=""
                                onChange={(e) => {
                                  const name = e.target.value;
                                  if (!name || (check.classes || []).some((item) => item.name === name)) return;
                                  const reaction = defaultClassReaction(name);
                                  updateDetectionCheck(cam.id, check.modelId, {
                                    classes: [...(check.classes || []), reaction === 'save_and_shoot'
                                      ? { name, reaction, shoot: defaultShootForDevice() }
                                      : { name, reaction }]
                                  });
                                }}
                              >
                                {classNames
                                  .filter((name) => !(check.classes || []).some((item) => item.name === name))
                                  .map((name) => (
                                    <MenuItem key={name} value={name}>{name}</MenuItem>
                                  ))}
                              </Select>
                            </FormControl>
                          )}
                        </Card>
                      );
                    })}
                    </Collapse>
                  </Card>
                  );
                })}
              </RadioGroup>
              <Divider sx={{ my: 1 }} />
            </Box>
            )}

          </DialogContent>
          <DialogActions>
            <Button onClick={handleCloseDialog}>Abbrechen</Button>
            <Button type="submit" variant="contained">
              {editingDevice ? 'Aktualisieren' : 'Erstellen'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Route Bearbeitungs Dialog */}
      <RouteEditDialog
        open={routeDialogOpen}
        onClose={handleRouteDialogClose}
        onSave={handleSaveActionsConfig}
        actionsConfig={actionsConfig}
        newCoordinate={newCoordinate}
        setNewCoordinate={setNewCoordinate}
        editingIndex={editingIndex}
        updatingImages={updatingImages}
        previewImage={previewImage}
        previewLoading={previewLoading}
        previewError={previewError}
        onModeChange={handleModeChange}
        onWaitBetweenMovesChange={() => {}}
        onAddCoordinate={handleAddCoordinate}
        onUpdateCoordinate={handleUpdateCoordinate}
        onCancelEdit={handleCancelEdit}
        onRemoveCoordinate={handleRemoveCoordinate}
        onEditCoordinate={handleEditCoordinate}
        onUpdateImage={(index) => handleCoordinateImageUpdate(index)}
        onUpdateAllImages={handleAllImagesUpdate}
        onPreviewCoordinate={handlePreviewCoordinateRequest}
        onReorderCoordinates={handleReorderCoordinates}
        maxZoom={3}
        stitchingInProgress={stitchingInProgress}
        stitchingError={stitchingError}
        panoramaImage={panoramaImage}
        panoramaStatistics={panoramaStatistics}
        panoramaTransformationMatrices={panoramaTransformationMatrices}
        panoramaImageSizes={panoramaImageSizes}
        onStitchPanorama={(showBorders) => handleStitchPanorama(routeDeviceId, showBorders)}
        onSavePanorama={async () => {
          const result = await handleSavePanorama(routeDeviceId);
          if (result.success) {
            toast.success(result.message || 'Panorama erfolgreich gespeichert');
          } else {
            toast.error(result.message || 'Fehler beim Speichern des Panoramas');
          }
        }}
        onSaveRoutePointSettings={handleSaveRoutePointSettings}
      />
    </Box>
  );
};

export default Devices;
