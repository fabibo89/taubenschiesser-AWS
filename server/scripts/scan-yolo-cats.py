#!/usr/bin/env python3
"""Read-only YOLO scan of detection images. Keeps cat boxes only.

Does not update Mongo. Mongo URI is taken from the API process listening on
port 5001 (never from server/.env). Credentials are not printed.
"""
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
CV_DIR = ROOT / "cv-service"
OUT_PATH = ROOT / "notebooks" / "yolo-cat-scan-yolo26m.json"
MODELS = [
    ROOT / "models" / "yolo26m.onnx",
]
CONF = 0.25
IOU = 0.45
CAT_NAMES = {"cat", "cats", "katze"}
CAMERA_OK = {"tapo", "raspberry-pi", "local", "both", "unknown", "direct"}
IMAGE_FIELDS = (
    "zoomed_image",
    "tapo_zoomed_image",
    "raspberry_pi_zoomed_image",
    "tapo_image",
    "raspberry_pi_image",
    "image",
)
PROJECTION = {
    "_id": 1,
    "processedAt": 1,
    "device": 1,
    "camera_source": 1,
    "subjectKind": 1,
    "classification_status": 1,
    "target_bird.class": 1,
    "detections.class": 1,
    "detections.camera_source": 1,
    "birds.role": 1,
    "birds.class": 1,
    "birds.bird_id": 1,
    "birds.bbox": 1,
    "birds.review.status": 1,
    "detections.bbox": 1,
    "target_bird.bbox": 1,
    "zoomed_image.url": 1,
    "image.url": 1,
    "tapo_zoomed_image.url": 1,
    "tapo_image.url": 1,
    "raspberry_pi_zoomed_image.url": 1,
    "raspberry_pi_image.url": 1,
}

sys.path.insert(0, str(CV_DIR))
from yolov8 import YOLOv8  # noqa: E402
from yolov8.utils import class_names  # noqa: E402


def log(msg):
    print(msg, flush=True)


def redact(text):
    text = re.sub(r"mongodb(\+srv)?://\S+", "mongodb://***", str(text))
    return re.sub(r"://[^@\s/]+@", "://***@", text)


def uri_from_api(port=5001):
    try:
        listing = subprocess.check_output(
            ["lsof", "-nP", "-iTCP:%d" % port, "-sTCP:LISTEN"],
            text=True,
            errors="replace",
        )
    except subprocess.CalledProcessError as exc:
        raise SystemExit("no process listening on port %s" % port) from exc
    pid = None
    for line in listing.splitlines()[1:]:
        parts = line.split()
        if len(parts) > 1 and parts[1].isdigit():
            pid = int(parts[1])
            break
    if not pid:
        raise SystemExit("no process listening on port %s" % port)
    env_dump = subprocess.check_output(
        ["ps", "eww", "-p", str(pid)],
        text=True,
        errors="replace",
    )
    match = re.search(r"(?:^|\s)MONGODB_URI=(\S+)", env_dump)
    if not match:
        raise SystemExit("API process has no MONGODB_URI")
    uri = match.group(1)
    host = re.sub(r"^mongodb(\+srv)?://", "", uri).split("@")[-1].split("/")[0]
    if host.startswith("localhost") or host.startswith("127.0.0.1"):
        raise SystemExit("API MONGODB_URI points at localhost; refusing")
    return uri, host, pid


def camera_source_of(doc):
    value = doc.get("camera_source")
    return value if value in CAMERA_OK else "unknown"


def image_url(doc, field):
    value = doc.get(field)
    if not isinstance(value, dict):
        return None
    url = value.get("url")
    if isinstance(url, str) and len(url) >= 32:
        return url
    return None


def add_image(jobs, doc, field, camera):
    url = image_url(doc, field)
    if not url:
        return False
    jobs.append({"image": field, "camera": camera, "url": url})
    return True


def replay_images(doc):
    """Same preference as server/services/modelReplay.js replayImages()."""
    jobs = []
    sources = {
        det.get("camera_source")
        for det in (doc.get("detections") or [])
        if isinstance(det, dict) and det.get("camera_source")
    }
    if "tapo" in sources:
        add_image(jobs, doc, "tapo_zoomed_image", "tapo") or add_image(jobs, doc, "tapo_image", "tapo")
    if "raspberry-pi" in sources:
        add_image(jobs, doc, "raspberry_pi_zoomed_image", "raspberry-pi") or add_image(
            jobs, doc, "raspberry_pi_image", "raspberry-pi"
        )
    if jobs:
        return jobs
    camera = camera_source_of(doc)
    if add_image(jobs, doc, "zoomed_image", camera):
        return jobs
    if add_image(jobs, doc, "tapo_zoomed_image", "tapo"):
        return jobs
    if add_image(jobs, doc, "raspberry_pi_zoomed_image", "raspberry-pi"):
        return jobs
    add_image(jobs, doc, "image", camera)
    return jobs


def decode_image(payload):
    if not payload or not isinstance(payload, str):
        return None
    if payload.startswith("detection-images/"):
        image_path = ROOT / "data" / payload
        if not image_path.is_file():
            return None
        raw = np.frombuffer(image_path.read_bytes(), dtype=np.uint8)
        return cv2.imdecode(raw, cv2.IMREAD_COLOR)
    raw_b64 = payload.split(",", 1)[1] if payload.startswith("data:") and "," in payload else payload
    try:
        raw = np.frombuffer(__import__("base64").b64decode(raw_b64, validate=False), dtype=np.uint8)
    except Exception:
        return None
    return cv2.imdecode(raw, cv2.IMREAD_COLOR)


def infer_cats(detector, image):
    with contextlib.redirect_stdout(io.StringIO()):
        detector(image)
    return cat_boxes(detector)


def cat_boxes(detector):
    found = []
    for box, score, class_id in zip(detector.boxes, detector.scores, detector.class_ids):
        class_id = int(class_id)
        name = class_names[class_id] if 0 <= class_id < len(class_names) else str(class_id)
        if name != "cat":
            continue
        x1, y1, x2, y2 = [float(v) for v in box]
        found.append({
            "confidence": float(score),
            "bbox": {
                "x": x1,
                "y": y1,
                "width": max(0.0, x2 - x1),
                "height": max(0.0, y2 - y1),
            },
        })
    return found


def iso(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    return None


def stored_view(doc):
    classes = []
    target = (doc.get("target_bird") or {}).get("class") if isinstance(doc.get("target_bird"), dict) else None
    if target:
        classes.append(str(target))
    for det in doc.get("detections") or []:
        if isinstance(det, dict) and det.get("class"):
            classes.append(str(det["class"]))
    main_review = None
    for bird in doc.get("birds") or []:
        if not isinstance(bird, dict):
            continue
        if bird.get("class"):
            classes.append(str(bird["class"]))
        if bird.get("role") == "main":
            main_review = ((bird.get("review") or {}).get("status"))
    lowered = {c.lower() for c in classes}
    status = doc.get("classification_status")
    is_chip = (
        doc.get("subjectKind") == "chip"
        or bool(lowered & CAT_NAMES)
        or status in ("confirmed_chip", "no_chip")
    )
    reviewed = status in ("confirmed", "confirmed_chip") and is_chip
    return {
        "subjectKind": doc.get("subjectKind"),
        "classification_status": status,
        "targetClass": target,
        "classes": sorted(set(classes)),
        "mainReview": main_review,
        "isChip": is_chip,
        "reviewedChip": reviewed,
    }


def make_detector(model, providers):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.log_severity_level = 4
    if "CoreMLExecutionProvider" not in providers:
        options.intra_op_num_threads = 4
        options.inter_op_num_threads = 1
    sink = io.StringIO()
    with contextlib.redirect_stdout(sink):
        detector = YOLOv8(
            str(model),
            conf_thres=CONF,
            iou_thres=IOU,
            providers=providers,
            sess_options=options,
        )
        detector(np.zeros((640, 640, 3), dtype=np.uint8))
    active = detector.session.get_providers()
    if providers[0] == "CoreMLExecutionProvider" and "CoreMLExecutionProvider" not in active:
        raise RuntimeError("CoreML provider not active: %s" % active)
    height, width = detector.input_height, detector.input_width
    if not isinstance(height, (int, np.integer)) or not isinstance(width, (int, np.integer)):
        raise RuntimeError("dynamic input %s" % (detector.input_shape,))
    return detector, active, [int(height), int(width)]


def load_detector():
    models = list(MODELS)
    force_cpu = os.environ.get("YOLO_FORCE_CPU", "1") == "1"
    provider_sets = (
        (["CPUExecutionProvider"],)
        if force_cpu
        else (
            ["CoreMLExecutionProvider", "CPUExecutionProvider"],
            ["CPUExecutionProvider"],
        )
    )
    log("loading YOLO models=%s force_cpu=%s" % ([p.name for p in models], force_cpu))
    attempts = []
    for model in models:
        if not model.is_file():
            attempts.append({"model": model.name, "error": "missing"})
            continue
        primary = None
        meta = None
        for providers in provider_sets:
            try:
                detector, active, shape = make_detector(model, providers)
            except Exception as exc:
                attempts.append({
                    "model": model.name,
                    "providers": providers,
                    "error": redact(exc),
                })
                log("model load failed %s %s: %s" % (model.name, providers[0], redact(exc)))
                continue
            if primary is None:
                primary = detector
                meta = {
                    "model": model.name,
                    "providers": active,
                    "input": shape,
                    "attempts": attempts,
                    "fallback": None,
                }
                if "CoreMLExecutionProvider" not in active:
                    return primary, meta
            else:
                meta["fallback"] = "CPUExecutionProvider"
                return primary, {**meta, "cpu": detector}
        if primary is not None:
            return primary, meta
    raise SystemExit("no YOLO model loaded")


def empty_report(meta):
    return {
        "model": meta["model"],
        "providers": meta["providers"],
        "input": meta["input"],
        "loadAttempts": meta["attempts"],
        "conf": CONF,
        "iou": IOU,
        "readOnly": True,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "finishedAt": None,
        "mongoHost": meta["mongoHost"],
        "apiPid": meta["apiPid"],
        "detectionsStreamed": 0,
        "imagesScanned": 0,
        "imagesMissing": 0,
        "decodeErrors": 0,
        "inferErrors": 0,
        "cpuRetries": 0,
        "catDetections": 0,
        "catImages": 0,
        "dbSubjectKindChip": 0,
        "dbStoredChip": 0,
        "dbReviewedChip": 0,
        "yoloOnly": 0,
        "reviewedChipMissedByYolo": 0,
        "lastId": None,
        "mongoResumes": 0,
        "hits": [],
    }


def write_report(report):
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    ranked = sorted(report["hits"], key=lambda hit: hit["maxCatConfidence"], reverse=True)
    payload = dict(report)
    payload["top"] = ranked[:50]
    tmp = OUT_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2))
    os.replace(tmp, OUT_PATH)


def process_doc(doc, report, detector, cpu_detector, started):
    report["detectionsStreamed"] += 1
    if report["detectionsStreamed"] == 1 or report["detectionsStreamed"] % 50 == 0:
        log("streamed detections=%s images=%s" % (
            report["detectionsStreamed"], report["imagesScanned"]
        ))
    stored = stored_view(doc)
    if doc.get("subjectKind") == "chip":
        report["dbSubjectKindChip"] += 1
    if stored["isChip"]:
        report["dbStoredChip"] += 1
    if stored["reviewedChip"]:
        report["dbReviewedChip"] += 1

    jobs = replay_images(doc)
    if not jobs:
        report["imagesMissing"] += 1
        if stored["reviewedChip"]:
            report["reviewedChipMissedByYolo"] += 1
        return

    best = None
    cat_images = 0
    for job in jobs:
        report["imagesScanned"] += 1
        image = decode_image(job["url"])
        job["url"] = None
        if image is None:
            report["decodeErrors"] += 1
            continue
        try:
            boxes = infer_cats(detector, image)
        except Exception:
            boxes = None
            if cpu_detector is not None:
                report["cpuRetries"] += 1
                try:
                    boxes = infer_cats(cpu_detector, image)
                except Exception as exc:
                    report["inferErrors"] += 1
                    if report["inferErrors"] <= 8:
                        log("infer error %s: %s" % (doc["_id"], redact(exc)))
            else:
                report["inferErrors"] += 1
        finally:
            del image
        if not boxes:
            if report["imagesScanned"] % 50 == 0:
                log_progress(report, started)
            continue
        cat_images += 1
        report["catImages"] += 1
        top = max(boxes, key=lambda box: box["confidence"])
        if best is None or top["confidence"] > best["confidence"]:
            best = {
                "confidence": top["confidence"],
                "bbox": top["bbox"],
                "camera": job["camera"],
                "image": job["image"],
                "catBoxes": len(boxes),
                "boxes": [
                    {
                        "confidence": round(box["confidence"], 4),
                        "bbox": {k: round(v, 1) for k, v in box["bbox"].items()},
                    }
                    for box in boxes
                ],
            }
        if report["imagesScanned"] % 50 == 0:
            log_progress(report, started)

    if best:
        report["catDetections"] += 1
        if not stored["reviewedChip"]:
            report["yoloOnly"] += 1
        report["hits"].append({
            "id": str(doc["_id"]),
            "processedAt": iso(doc.get("processedAt")),
            "device": str(doc.get("device")) if doc.get("device") is not None else None,
            "camera": best["camera"],
            "image": best["image"],
            "maxCatConfidence": round(best["confidence"], 4),
            "bbox": {k: round(v, 1) for k, v in best["bbox"].items()},
            "catBoxes": best.get("boxes") or [],
            "catBoxCount": best["catBoxes"],
            "catImages": cat_images,
            "stored": stored,
            "birds": [
                {
                    "bird_id": bird.get("bird_id"),
                    "role": bird.get("role"),
                    "class": bird.get("class"),
                    "bbox": bird.get("bbox"),
                    "review": ((bird.get("review") or {}).get("status")),
                }
                for bird in (doc.get("birds") or [])
                if isinstance(bird, dict)
            ],
        })
    elif stored["reviewedChip"]:
        report["reviewedChipMissedByYolo"] += 1

    if report["imagesScanned"] and report["imagesScanned"] % 50 == 0:
        report["lastId"] = str(doc["_id"])
        write_report(report)


def main():
    uri, host, api_pid = uri_from_api()
    log("api pid %s mongo host %s" % (api_pid, host))
    detector, meta = load_detector()
    cpu_detector = meta.pop("cpu", None)
    meta["mongoHost"] = host
    meta["apiPid"] = api_pid
    log("model %s providers %s input %s cpuFallback=%s" % (
        meta["model"], meta["providers"], meta["input"], bool(cpu_detector)
    ))

    from pymongo import MongoClient

    def connect():
        mongo = MongoClient(
            uri,
            serverSelectionTimeoutMS=15000,
            connectTimeoutMS=15000,
            socketTimeoutMS=120000,
        )
        mongo.admin.command("ping")
        return mongo, mongo.get_default_database().detections

    client, col = connect()
    report = empty_report(meta)
    started = time.perf_counter()
    last_id = None
    failures = 0
    try:
        while True:
            query = {} if last_id is None else {"_id": {"$gt": last_id}}
            cursor = col.find(query, PROJECTION, batch_size=1).sort("_id", 1)
            got = 0
            exhausted = False
            try:
                for doc in cursor:
                    process_doc(doc, report, detector, cpu_detector, started)
                    last_id = doc["_id"]
                    report["lastId"] = str(last_id)
                    got += 1
                    failures = 0
                    if got >= 200:
                        break
                else:
                    exhausted = True
            except Exception as exc:
                failures += 1
                report["mongoResumes"] = report.get("mongoResumes", 0) + 1
                report["error"] = redact(exc)
                log("mongo retry %s after %s: %s" % (failures, report["lastId"], report["error"]))
                write_report(report)
                if failures >= 8:
                    raise
                time.sleep(min(20, 2 ** failures))
                try:
                    client.close()
                except Exception:
                    pass
                client, col = connect()
                continue
            finally:
                cursor.close()
            if exhausted:
                break
            log("checkpoint images=%s lastId=%s" % (report["imagesScanned"], report["lastId"]))
    finally:
        try:
            client.close()
        except Exception:
            pass

    report.pop("error", None)
    report["finishedAt"] = datetime.now(timezone.utc).isoformat()
    report["elapsedSec"] = round(time.perf_counter() - started, 1)
    write_report(report)
    log_progress(report, started)
    log("done images=%s catDetections=%s reviewedChip=%s yoloOnly=%s" % (
        report["imagesScanned"],
        report["catDetections"],
        report["dbReviewedChip"],
        report["yoloOnly"],
    ))


def log_progress(report, started):
    elapsed = max(time.perf_counter() - started, 0.001)
    rate = report["imagesScanned"] / elapsed
    log(
        "progress images=%s detections=%s cats=%s reviewedChip=%s yoloOnly=%s "
        "missing=%s decodeErr=%s inferErr=%s cpuRetry=%s %.2f img/s"
        % (
            report["imagesScanned"],
            report["detectionsStreamed"],
            report["catDetections"],
            report["dbReviewedChip"],
            report["yoloOnly"],
            report["imagesMissing"],
            report["decodeErrors"],
            report["inferErrors"],
            report["cpuRetries"],
            rate,
        )
    )


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        log("fatal: %s" % redact(exc))
        raise SystemExit(1)
