/**
 * ESP model identity: one model_id plus timestamps from dataset export
 * through training and INT8 quantization.
 *
 * Stable filenames (espdet_bird_640_best.pt, *.espdl) stay in place for the
 * rest of the pipeline. Previous runs are copied to versions/<model_id>/.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MODEL_JSON = 'model.json';
const MANIFEST_JSON = 'detect_manifest.json';

function compactStamp(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function modelIdFor({ imgsz, trainedAt }) {
  const stamp = compactStamp(trainedAt);
  const size = Number(imgsz) || 640;
  if (!stamp) return null;
  return `espdet-bird-${size}-${stamp}`;
}

function datasetExportedAtFromStem(stem) {
  const match = String(stem || '').match(
    /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/
  );
  if (!match) return null;
  return `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
}

function sha256File(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function fileMtimeIso(filePath) {
  try {
    return fs.statSync(filePath).mtime.toISOString();
  } catch {
    return null;
  }
}

function readJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readDatasetMeta(datasetStem, zipPath) {
  const candidates = [];
  if (zipPath) {
    candidates.push(zipPath.replace(/\.zip$/i, '.json'));
  }
  for (const candidate of candidates) {
    const meta = readJson(candidate);
    if (meta) return meta;
  }
  if (!datasetStem) return null;
  return {
    dataset_stem: datasetStem,
    exported_at: datasetExportedAtFromStem(datasetStem)
  };
}

function identityFiles(runDir) {
  if (!runDir || !fs.existsSync(runDir)) return [];
  return fs.readdirSync(runDir).filter((name) => (
    name === MODEL_JSON
    || name === MANIFEST_JSON
    || /^espdet_bird_\d+_(best|last)\.pt$/i.test(name)
    || /^espdet_bird_\d+_s8_(p4|s3)\.espdl$/i.test(name)
  ));
}

/**
 * Copy the current run aside before a retrain or requantize overwrites it.
 */
function archiveCurrentRun(runDir) {
  const files = identityFiles(runDir);
  if (!files.length) return null;
  const current = readJson(path.join(runDir, MODEL_JSON)) || {};
  const modelId = current.model_id || 'unversioned';
  const quantStamp = current.quantized_at ? compactStamp(current.quantized_at) : compactStamp(new Date().toISOString());
  let folder = `${modelId}__archived-${quantStamp}`;
  let dest = path.join(runDir, 'versions', folder);
  if (fs.existsSync(dest)) {
    folder = `${folder}-${compactStamp(new Date().toISOString())}`;
    dest = path.join(runDir, 'versions', folder);
  }
  fs.mkdirSync(dest, { recursive: true });
  files.forEach((name) => {
    fs.copyFileSync(path.join(runDir, name), path.join(dest, name));
  });
  return dest;
}

function snapshotVersion(runDir, modelId) {
  if (!runDir || !modelId) return null;
  const dest = path.join(runDir, 'versions', modelId);
  fs.mkdirSync(dest, { recursive: true });
  identityFiles(runDir).forEach((name) => {
    fs.copyFileSync(path.join(runDir, name), path.join(dest, name));
  });
  return dest;
}

function buildManifest(record) {
  const manifest = {
    backend: 'espdet',
    espdl: record.espdl,
    imgsz: record.imgsz,
    score_thr: record.score_thr,
    nms_thr: record.nms_thr,
    target: record.target,
    class_name: record.class_name || 'bird',
    weights: record.weights,
    dataset_stem: record.dataset_stem || null,
    model_id: record.model_id,
    dataset_exported_at: record.dataset_exported_at || null,
    trained_at: record.trained_at || null,
    quantized_at: record.quantized_at || null,
    weights_sha256: record.weights_sha256 || null,
    espdl_sha256: record.espdl_sha256 || null,
    note: 'Copy .espdl + this file into phase1-camera/main/models/p4/ as detect_manifest.json'
  };
  if (record.reteach_from) manifest.reteach_from = record.reteach_from;
  return manifest;
}

/**
 * Load or create the identity for a training run, then stamp quantization.
 */
function recordQuantizedModel({
  runDir,
  weightsPath,
  espdlPath,
  imgsz,
  target,
  scoreThr,
  nmsThr,
  datasetStem,
  datasetZipPath,
  className
}) {
  const existing = readJson(path.join(runDir, MODEL_JSON)) || {};
  const datasetMeta = readDatasetMeta(datasetStem || existing.dataset_stem, datasetZipPath) || {};
  const trainedAt = existing.trained_at || fileMtimeIso(weightsPath);
  const resolvedImgsz = Number(imgsz) || Number(existing.imgsz) || 640;
  const modelId = existing.model_id || modelIdFor({ imgsz: resolvedImgsz, trainedAt });
  const weightsName = path.basename(weightsPath);
  const espdlName = path.basename(espdlPath);
  const record = {
    model_id: modelId,
    imgsz: resolvedImgsz,
    classes: existing.classes || [className || 'bird'],
    class_name: className || existing.class_name || 'bird',
    mode: existing.mode || 'train',
    dataset_stem: datasetStem || existing.dataset_stem || datasetMeta.dataset_stem || null,
    dataset_exported_at: existing.dataset_exported_at
      || datasetMeta.exported_at
      || datasetExportedAtFromStem(datasetStem || existing.dataset_stem),
    trained_at: trainedAt,
    reteach_from: existing.reteach_from || null,
    quantized_at: new Date().toISOString(),
    target: target || existing.target || 'esp32p4',
    score_thr: Number.isFinite(Number(scoreThr)) ? Number(scoreThr) : 0.25,
    nms_thr: Number.isFinite(Number(nmsThr)) ? Number(nmsThr) : 0.7,
    weights: weightsName,
    espdl: espdlName,
    weights_sha256: sha256File(weightsPath),
    espdl_sha256: sha256File(espdlPath),
    epochs: existing.epochs || null,
    lr0: existing.lr0 || null
  };
  writeJson(path.join(runDir, MODEL_JSON), record);
  const manifest = buildManifest(record);
  writeJson(path.join(runDir, MANIFEST_JSON), manifest);
  snapshotVersion(runDir, record.model_id);
  return { record, manifest };
}

module.exports = {
  MODEL_JSON,
  MANIFEST_JSON,
  compactStamp,
  modelIdFor,
  datasetExportedAtFromStem,
  sha256File,
  fileMtimeIso,
  readJson,
  writeJson,
  readDatasetMeta,
  archiveCurrentRun,
  snapshotVersion,
  buildManifest,
  recordQuantizedModel
};
