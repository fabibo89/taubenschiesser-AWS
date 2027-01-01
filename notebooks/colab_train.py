#!/usr/bin/env python3
"""
Taubenschießer Colab — nur ESPDet Pico, Auflösung wählbar.

Nach Drive-Mount in Colab (T4 GPU):

  %run /content/drive/MyDrive/taubentraining/colab_train.py --imgsz 224

Später Baseline → höher:

  %run /content/drive/MyDrive/taubentraining/colab_train.py --imgsz 640

Bestehendes Modell mit neuem Datensatz nachlernen:

  %run /content/drive/MyDrive/taubentraining/colab_train.py --imgsz 640 --reteach

--reteach nimmt die neueste result/*/espdet_bird_{imgsz}_best.pt.
Eine bestimmte Datei: --reteach --weights /content/drive/MyDrive/taubentraining/result/<lauf>/espdet_bird_640_best.pt

Neueste yolo-dataset-*.zip aus TRAIN_DATA_DIR.
Weights → result/<zip-stem>/espdet_bird_{imgsz}_best.pt
Daneben model.json mit model_id und Zeitstempeln (Dataset, Training).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlretrieve

# === Pfade ===
TRAIN_DATA_DIR = Path("/content/drive/MyDrive/taubentraining/Trainingsdata")
DRIVE_RESULT_ROOT = Path("/content/drive/MyDrive/taubentraining/result")
DRIVE_ZIP_PATH = ""  # optional fixed zip; leer = neueste in TRAIN_DATA_DIR
DATASET_URL = ""  # optional HTTPS; sonst Drive

ESPDET_REPO = "https://github.com/espressif/esp-detection.git"
ESPDET_DIR = Path("/content/esp-detection")
DATASET_ROOT = ESPDET_DIR / "datasets" / "bird"
BIRD_YAML = ESPDET_DIR / "cfg" / "datasets" / "bird.yaml"

ESPDET_EPOCHS = 200
RETEACH_EPOCHS = 60
RETEACH_LR0 = 0.001


def default_batch(imgsz: int) -> int:
    """T4-Defaults: aggressiver Batch (bei OOM --batch verkleinern)."""
    if imgsz <= 224:
        return 64
    if imgsz <= 320:
        return 32
    if imgsz <= 512:
        return 24
    # 640: 16 ist meistlicher Kompromiss; 32 oft OOM auf T4
    if imgsz <= 640:
        return 16
    return 8


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="ESPDet Colab training")
    p.add_argument(
        "--imgsz",
        type=int,
        default=224,
        help="Input size (224 baseline, dann z.B. 640)",
    )
    p.add_argument(
        "--batch",
        type=int,
        default=None,
        help="Batch size (default abhängig von --imgsz)",
    )
    p.add_argument(
        "--epochs",
        type=int,
        default=None,
        help="Epochen (Default 200, bei --reteach 60)",
    )
    p.add_argument(
        "--reteach",
        action="store_true",
        help="Von vorhandener best.pt weiterlernen statt neu von der YAML",
    )
    p.add_argument(
        "--weights",
        default="",
        help="Start-Weights für --reteach. Leer = neueste espdet_bird_{imgsz}_best.pt unter result/",
    )
    p.add_argument(
        "--lr0",
        type=float,
        default=None,
        help="Start-Learning-Rate. Bei --reteach Default 0.001, sonst Ultralytics-Default",
    )
    p.add_argument(
        "--shutdown",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Nach dem Training Colab-Runtime trennen (spart T4-Quota). Default: an.",
    )
    return p.parse_args()


def resolve_zip() -> Path:
    if DATASET_URL.strip():
        dest = Path("/content/yolo-dataset.zip")
        print("Downloading:", DATASET_URL[:120], "...")
        urlretrieve(DATASET_URL.strip(), dest)
        return dest
    if DRIVE_ZIP_PATH.strip():
        src = Path(DRIVE_ZIP_PATH.strip())
        assert src.exists(), f"ZIP nicht gefunden: {src}"
        return src
    zips = sorted(TRAIN_DATA_DIR.glob("yolo-dataset-*.zip"), key=lambda p: p.stat().st_mtime)
    if not zips:
        zips = sorted(TRAIN_DATA_DIR.glob("*.zip"), key=lambda p: p.stat().st_mtime)
    assert zips, f"Keine ZIP in {TRAIN_DATA_DIR}"
    newest = zips[-1]
    print("Neueste ZIP:", newest)
    return newest


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def compact_stamp(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def iso_utc(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def dataset_exported_at_from_stem(stem: str) -> str | None:
    # yolo-dataset-2026-10-08T17-15-42-759Z
    prefix = "yolo-dataset-"
    if not stem.startswith(prefix) or not stem.endswith("Z"):
        return None
    raw = stem[len(prefix) :]
    try:
        date, time_part = raw.split("T", 1)
        hh, mm, ss_ms = time_part[:-1].split("-", 2)
        ss, ms = ss_ms.split("-", 1)
        return f"{date}T{hh}:{mm}:{ss}.{ms}Z"
    except ValueError:
        return None


def load_dataset_meta(dataset_root: Path, zip_src: Path) -> dict:
    for candidate in (dataset_root / "dataset.json", zip_src.with_suffix(".json")):
        if candidate.is_file():
            try:
                data = json.loads(candidate.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                continue
            if isinstance(data, dict):
                return data
    return {
        "dataset_stem": zip_src.stem,
        "exported_at": dataset_exported_at_from_stem(zip_src.stem),
    }


def read_model_json(run_dir: Path) -> dict:
    path = run_dir / "model.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {}
    return data if isinstance(data, dict) else {}


def archive_existing_run(out_dir: Path) -> None:
    names = [
        "model.json",
        "detect_manifest.json",
        *sorted(p.name for p in out_dir.glob("espdet_bird_*_best.pt")),
        *sorted(p.name for p in out_dir.glob("espdet_bird_*_last.pt")),
        *sorted(p.name for p in out_dir.glob("espdet_bird_*_s8_*.espdl")),
    ]
    present = [name for name in names if (out_dir / name).is_file()]
    if not present:
        return
    current = read_model_json(out_dir)
    model_id = current.get("model_id") or "unversioned"
    stamp = compact_stamp(utc_now())
    dest = out_dir / "versions" / f"{model_id}__archived-{stamp}"
    dest.mkdir(parents=True, exist_ok=True)
    for name in present:
        shutil.copy2(out_dir / name, dest / name)
    print("Vorherigen Stand gesichert:", dest)


def reteach_source_id(weights_path: Path) -> str:
    meta = read_model_json(weights_path.parent)
    if meta.get("model_id"):
        return str(meta["model_id"])
    return f"{weights_path.parent.name}/{weights_path.name}"


def resolve_reteach_weights(imgsz: int, weights_arg: str) -> Path:
    if weights_arg.strip():
        path = Path(weights_arg.strip())
        assert path.is_file(), f"Weights nicht gefunden: {path}"
    else:
        matches = sorted(
            DRIVE_RESULT_ROOT.glob(f"*/espdet_bird_{imgsz}_best.pt"),
            key=lambda p: p.stat().st_mtime,
        )
        assert matches, (
            f"Keine espdet_bird_{imgsz}_best.pt unter {DRIVE_RESULT_ROOT}. "
            "Pfad mit --weights angeben."
        )
        path = matches[-1]
        print("Neueste Weights:", path)

    name = path.name
    if name != "best.pt" and f"_{imgsz}_" not in name:
        raise SystemExit(
            f"Weights {name} passen nicht zu --imgsz {imgsz}. "
            "Gleiche Auflösung wie beim Startmodell verwenden."
        )
    return path.resolve()


def main() -> None:
    args = parse_args()
    imgsz = int(args.imgsz)
    batch = int(args.batch) if args.batch is not None else default_batch(imgsz)
    reteach = bool(args.reteach or args.weights.strip())
    if args.weights.strip() and not args.reteach:
        print("--weights gesetzt, starte --reteach")
    epochs = int(args.epochs) if args.epochs is not None else (
        RETEACH_EPOCHS if reteach else ESPDET_EPOCHS
    )
    lr0 = args.lr0 if args.lr0 is not None else (RETEACH_LR0 if reteach else None)

    import torch

    assert torch.cuda.is_available(), "Kein GPU — Runtime → T4 GPU wählen und neu starten"
    print("GPU:", torch.cuda.get_device_name(0))
    mode = "reteach" if reteach else "neu"
    lr_text = f" lr0={lr0}" if lr0 is not None else ""
    print(f"ESPDet only · {mode} · imgsz={imgsz} batch={batch} epochs={epochs}{lr_text}")

    reteach_src = resolve_reteach_weights(imgsz, args.weights) if reteach else None

    if not ESPDET_DIR.exists():
        subprocess.check_call(
            ["git", "clone", "--depth", "1", ESPDET_REPO, str(ESPDET_DIR)]
        )
    else:
        print("Repo vorhanden:", ESPDET_DIR)

    os.chdir(ESPDET_DIR)
    subprocess.check_call(["pip", "install", "-q", "-U", "ultralytics", "onnx", "onnxsim"])

    zip_src = resolve_zip()
    run_name = zip_src.stem  # gleicher Name wie Input-ZIP (ohne .zip)
    out_dir = DRIVE_RESULT_ROOT / run_name
    print("Ergebnis-Ordner:", out_dir)
    if out_dir.exists():
        archive_existing_run(out_dir)

    pretrained = None
    if reteach_src is not None:
        dest_best = (out_dir / f"espdet_bird_{imgsz}_best.pt").resolve()
        if dest_best == reteach_src:
            raise SystemExit(
                "Reteach würde die Start-Weights überschreiben. "
                "Neue YOLO-ZIP exportieren, damit result/<neuer-zip-name>/ entsteht."
            )
        local_weights = Path("/content/reteach_start.pt")
        shutil.copy2(reteach_src, local_weights)
        pretrained = str(local_weights)
        print("Reteach von:", reteach_src)

    zip_local = Path("/content/yolo-dataset.zip")
    if zip_src.resolve() != zip_local.resolve():
        shutil.copy2(zip_src, zip_local)

    if DATASET_ROOT.exists():
        shutil.rmtree(DATASET_ROOT)
    DATASET_ROOT.mkdir(parents=True)

    with zipfile.ZipFile(zip_local, "r") as zf:
        zf.extractall(DATASET_ROOT)

    train_img = DATASET_ROOT / "train" / "images"
    if not train_img.exists():
        kids = [p for p in DATASET_ROOT.iterdir() if p.is_dir()]
        if len(kids) == 1 and (kids[0] / "train" / "images").exists():
            nested = kids[0]
            for item in nested.iterdir():
                shutil.move(str(item), str(DATASET_ROOT / item.name))
            nested.rmdir()

    assert (DATASET_ROOT / "train" / "images").exists(), f"Unerwartetes Layout: {DATASET_ROOT}"
    assert (DATASET_ROOT / "val" / "images").exists(), "val/images fehlt"
    n_train = len(list((DATASET_ROOT / "train" / "images").glob("*")))
    n_val = len(list((DATASET_ROOT / "val" / "images").glob("*")))
    print(f"Dataset: train={n_train} val={n_val}")
    dataset_meta = load_dataset_meta(DATASET_ROOT, zip_src)
    dataset_exported_at = dataset_meta.get("exported_at") or dataset_exported_at_from_stem(run_name)
    print("Dataset exportiert:", dataset_exported_at or "unbekannt")

    BIRD_YAML.parent.mkdir(parents=True, exist_ok=True)
    BIRD_YAML.write_text(
        "path: datasets/bird\n"
        "train: train/images\n"
        "val: val/images\n"
        "names:\n"
        "  0: bird\n",
        encoding="utf-8",
    )

    from train import Train

    train_kwargs = dict(
        device="0",
        batch=batch,
        epochs=epochs,
    )
    if lr0 is not None:
        train_kwargs["lr0"] = lr0

    esp = Train(
        pretrained,
        "cfg/datasets/bird.yaml",
        imgsz,
        **train_kwargs,
    )
    espdet_best = Path(str(esp.save_dir)) / "weights" / "best.pt"
    print("ESPDet best:", espdet_best)

    out_dir.mkdir(parents=True, exist_ok=True)
    trained_at = utc_now()
    model_id = f"espdet-bird-{imgsz}-{compact_stamp(trained_at)}"
    if espdet_best.exists():
        dest = out_dir / f"espdet_bird_{imgsz}_best.pt"
        shutil.copy2(espdet_best, dest)
        print("→", dest)
        # last.pt zusätzlich, falls vorhanden
        espdet_last = espdet_best.parent / "last.pt"
        last_dest = None
        if espdet_last.exists():
            last_dest = out_dir / f"espdet_bird_{imgsz}_last.pt"
            shutil.copy2(espdet_last, last_dest)
            print("→", last_dest)
        record = {
            "model_id": model_id,
            "imgsz": imgsz,
            "classes": ["bird"],
            "class_name": "bird",
            "mode": "reteach" if reteach else "train",
            "dataset_stem": run_name,
            "dataset_exported_at": dataset_exported_at,
            "trained_at": iso_utc(trained_at),
            "reteach_from": reteach_source_id(reteach_src) if reteach_src else None,
            "quantized_at": None,
            "weights": dest.name,
            "weights_sha256": sha256_file(dest),
            "epochs": epochs,
            "lr0": lr0,
            "batch": batch,
        }
        model_path = out_dir / "model.json"
        model_path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        print("→", model_path)
        version_dir = out_dir / "versions" / model_id
        version_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(dest, version_dir / dest.name)
        if last_dest is not None:
            shutil.copy2(last_dest, version_dir / last_dest.name)
        shutil.copy2(model_path, version_dir / "model.json")
        print("Modell:", model_id)
    else:
        print("Warnung: best.pt nicht gefunden")

    print("Fertig. Ergebnisse in:", out_dir)

    if args.shutdown:
        print("Trenne Colab-Runtime (T4 frei)…")
        try:
            from google.colab import runtime

            runtime.unassign()
        except Exception as exc:
            print("Runtime-Trennung fehlgeschlagen:", exc)
            print("Manuell: Runtime → Disconnect and delete runtime")


if __name__ == "__main__":
    main()
