const fs = require('fs');
const path = require('path');

function modelsDir() {
  if (process.env.MODELS_DIR) return path.resolve(process.env.MODELS_DIR);
  return path.join(__dirname, '../../models');
}

function catalogPath() {
  return path.join(modelsDir(), 'catalog.json');
}

const ROLES = new Set(['live', 'replay', 'esp']);
const RUNTIMES = new Set(['onnx', 'esp-p4']);

function liveOnnxFile() {
  if (process.env.MODEL_PATH) return path.basename(process.env.MODEL_PATH);
  try {
    const envPath = path.join(__dirname, '../../cv-service/.env');
    const line = fs.readFileSync(envPath, 'utf8')
      .split('\n')
      .find((entry) => entry.startsWith('MODEL_PATH='));
    if (line) {
      const value = line.slice('MODEL_PATH='.length).trim().replace(/^['"]|['"]$/g, '');
      if (value) return path.basename(value);
    }
  } catch {
    // cv-service env is optional; the catalog default remains yolo26m.onnx
  }
  return 'yolo26m.onnx';
}

function readCatalog() {
  const raw = fs.readFileSync(catalogPath(), 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.models)) {
    throw new Error('models/catalog.json has no models array');
  }
  return parsed;
}

function readVarint(buf, index) {
  let value = 0;
  let shift = 0;
  let i = index;
  while (i < buf.length && shift <= 28) {
    const byte = buf[i];
    i += 1;
    value += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) return [value, i];
    shift += 7;
  }
  return null;
}

/** ONNX graph input "images" is NCHW. The shape sits at the end of the file. */
function onnxInputShape(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const tail = Math.min(stat.size, 262144);
  const buf = Buffer.alloc(tail);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, tail, stat.size - tail);
  } finally {
    fs.closeSync(fd);
  }
  const marker = Buffer.from('\n\x06images\x12', 'latin1');
  const at = buf.lastIndexOf(marker);
  if (at < 0) return null;
  const window = buf.subarray(at, Math.min(buf.length, at + 96));
  const dims = [];
  for (let i = 0; i < window.length - 3 && dims.length < 4; i += 1) {
    const len = window[i + 1];
    if (window[i] !== 0x0a || window[i + 2] !== 0x08 || (len !== 2 && len !== 3)) continue;
    const parsed = readVarint(window, i + 3);
    if (!parsed) continue;
    dims.push(parsed[0]);
    i += len;
  }
  if (dims.length < 4) return null;
  return { batch: dims[0], channels: dims[1], height: dims[2], width: dims[3] };
}

const classCache = new Map();

function readTail(filePath, size) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const tail = Math.min(stat.size, size);
  const buf = Buffer.alloc(tail);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, tail, stat.size - tail);
  } finally {
    fs.closeSync(fd);
  }
  return { stat, buf };
}

/** Ultralytics stores class names in ONNX metadata near the end of the file. */
function onnxClassNames(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
  if (classCache.has(cacheKey)) return classCache.get(cacheKey);

  const tail = readTail(filePath, 512 * 1024);
  if (!tail) return null;
  const text = tail.buf.toString('latin1');
  const at = text.lastIndexOf('names');
  const start = at >= 0 ? text.indexOf('{', at) : -1;
  const end = start >= 0 ? text.indexOf('}', start) : -1;
  if (start < 0 || end < 0 || end - start > 200000) {
    classCache.set(cacheKey, null);
    return null;
  }
  const body = text.slice(start, end + 1);
  const found = [];
  const pattern = /(\d+)\s*:\s*(?:'([^']*)'|"([^"]*)")/g;
  let match = pattern.exec(body);
  while (match) {
    found[Number(match[1])] = match[2] != null ? match[2] : match[3];
    match = pattern.exec(body);
  }
  const classes = found.filter((name) => typeof name === 'string' && name.length > 0);
  const result = classes.length ? classes : null;
  classCache.set(cacheKey, result);
  return result;
}

function usedClassNames(classes) {
  if (!Array.isArray(classes)) return [];
  const birdWords = new Set(['bird', 'birds', 'vogel', 'vögel', 'pigeon', 'dove', 'sparrow', 'crow', 'raven', 'eagle', 'hawk', 'taube']);
  return classes.filter((name) => {
    const value = String(name || '').toLowerCase().trim();
    if (value === 'cat' || value === 'cats' || value === 'katze') return true;
    return value.split(/[^a-zäöü]+/).some((word) => birdWords.has(word));
  });
}

function artifactStatus(artifact) {
  const file = path.basename(artifact.file || '');
  const runtime = RUNTIMES.has(artifact.runtime) ? artifact.runtime : 'onnx';
  const full = path.join(modelsDir(), file);
  let present = false;
  let bytes = null;
  let input = null;
  let classes = null;
  if (file) {
    try {
      const stat = fs.statSync(full);
      present = stat.isFile();
      bytes = stat.size;
      if (present && runtime === 'onnx') {
        input = onnxInputShape(full);
        classes = onnxClassNames(full);
      }
    } catch {
      present = false;
    }
  }
  return { runtime, file, present, bytes, input, classes, recorded: runtime === 'esp-p4' };
}

function presentModel(model, liveFile) {
  const artifacts = (model.artifacts || []).map(artifactStatus);
  const fileClasses = artifacts.find((artifact) => Array.isArray(artifact.classes) && artifact.classes.length)?.classes || [];
  const classes = fileClasses.length ? fileClasses : (Array.isArray(model.classes) ? model.classes : []);
  return {
    id: model.id,
    name: model.name,
    role: ROLES.has(model.role) ? model.role : 'replay',
    artifacts,
    classes,
    usedClasses: usedClassNames(classes),
    tests: Array.isArray(model.tests) ? model.tests : [],
    hosts: Array.isArray(model.hosts) ? model.hosts : [],
    backend: model.backend || null,
    imgsz: model.imgsz || null,
    weights: model.weights || null,
    dataset: model.dataset || null,
    model_id: model.model_id || null,
    trained_at: model.trained_at || null,
    quantized_at: model.quantized_at || null,
    dataset_exported_at: model.dataset_exported_at || null,
    isLiveFile: artifacts.some((artifact) => artifact.runtime === 'onnx' && artifact.file === liveFile)
  };
}

function listModels() {
  const liveFile = liveOnnxFile();
  return readCatalog().models.map((model) => presentModel(model, liveFile));
}

function getModel(id) {
  return listModels().find((model) => model.id === id) || null;
}

function onnxPath(model) {
  const artifact = (model?.artifacts || []).find((entry) => entry.runtime === 'onnx' && entry.present);
  if (!artifact) return null;
  return path.join(modelsDir(), artifact.file);
}

function writeCatalog(catalog) {
  const target = catalogPath();
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(catalog, null, 2)}\n`);
  fs.renameSync(tmp, target);
}

function modelIdFromFile(filename) {
  return path.basename(filename, path.extname(filename))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function safeOnnxName(filename) {
  const base = path.basename(String(filename || ''));
  if (!/^[A-Za-z0-9._-]+\.onnx$/i.test(base)) return null;
  return base;
}

function safeEspdlName(filename) {
  const base = path.basename(String(filename || ''));
  if (!/^[A-Za-z0-9._-]+\.espdl$/i.test(base)) return null;
  return base;
}

function espClasses(health) {
  const backend = String(health?.detect_backend || '').toLowerCase();
  if (backend === 'yolo26') return ['bird', 'cat'];
  const raw = String(health?.detect_class || '').trim();
  if (!raw || raw === '-') return [];
  return raw.split(/[,;\s]+/).map((item) => item.trim()).filter(Boolean);
}

function hostKey(host) {
  return `${host.ip}:${host.port || 8080}`;
}

/** Record the .espdl currently reported by an ESP /health response. */
function recordEspModel(health, host) {
  const file = safeEspdlName(health?.detect_model);
  if (!file) {
    const error = new Error('Der ESP meldet kein .espdl-Modell');
    error.statusCode = 422;
    throw error;
  }
  const id = modelIdFromFile(file);
  const catalog = readCatalog();
  const classes = espClasses(health);
  const imgsz = Number(health?.detect_imgsz);
  const nextHost = {
    ip: host.ip,
    port: Number(host.port) || 8080,
    deviceName: host.deviceName || null,
    cameraName: host.cameraName || null,
    ready: health?.detect_ready === true,
    seenAt: new Date().toISOString()
  };
  let entry = catalog.models.find((model) => (
    model.role === 'esp' && (model.artifacts || []).some((artifact) => artifact.file === file)
  ));
  if (!entry) {
    if (catalog.models.some((model) => model.id === id)) {
      const error = new Error('Diese Modell-ID ist schon im Katalog');
      error.statusCode = 409;
      throw error;
    }
    entry = {
      id,
      name: file,
      role: 'esp',
      artifacts: [{ runtime: 'esp-p4', file }],
      classes,
      hosts: [],
      tests: []
    };
    catalog.models.push(entry);
  }
  entry.name = entry.name || file;
  entry.role = 'esp';
  entry.classes = classes.length ? classes : (entry.classes || []);
  entry.backend = health?.detect_backend || entry.backend || null;
  entry.imgsz = Number.isFinite(imgsz) && imgsz > 0 ? imgsz : (entry.imgsz || null);
  entry.weights = health?.detect_weights && health.detect_weights !== '-' ? health.detect_weights : (entry.weights || null);
  entry.dataset = health?.detect_dataset && health.detect_dataset !== '-' ? health.detect_dataset : (entry.dataset || null);
  const modelVersion = health?.detect_model_id && health.detect_model_id !== '-'
    ? health.detect_model_id
    : null;
  if (modelVersion) entry.model_id = modelVersion;
  if (health?.detect_trained_at && health.detect_trained_at !== '-') {
    entry.trained_at = health.detect_trained_at;
  }
  if (health?.detect_quantized_at && health.detect_quantized_at !== '-') {
    entry.quantized_at = health.detect_quantized_at;
  }
  if (health?.detect_dataset_exported_at && health.detect_dataset_exported_at !== '-') {
    entry.dataset_exported_at = health.detect_dataset_exported_at;
  }
  const hosts = Array.isArray(entry.hosts) ? entry.hosts : [];
  entry.hosts = [...hosts.filter((item) => hostKey(item) !== hostKey(nextHost)), nextHost];
  writeCatalog(catalog);
  return getModel(id);
}

function moveUploadedFile(source, destination) {
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.copyFileSync(source, destination);
    fs.unlinkSync(source);
  }
  fs.chmodSync(destination, 0o664);
}

/**
 * Store an uploaded ONNX file and add it to catalog.json.
 * Existing catalog entries and files are left unchanged.
 */
function addUploadedModel({ name, role, originalName, tempPath }) {
  const file = safeOnnxName(originalName);
  if (!file) {
    const error = new Error('Nur .onnx-Dateien mit einfachem Dateinamen sind erlaubt');
    error.statusCode = 400;
    throw error;
  }
  const id = modelIdFromFile(file);
  if (!id) {
    const error = new Error('Aus dem Dateinamen ließ sich keine Modell-ID bilden');
    error.statusCode = 400;
    throw error;
  }
  const displayName = String(name || '').trim() || id;
  if (displayName.length > 80) {
    const error = new Error('Der Modellname ist zu lang');
    error.statusCode = 400;
    throw error;
  }
  const nextRole = role === 'live' ? 'live' : 'replay';
  const catalog = readCatalog();
  if (catalog.models.some((model) => model.id === id || (model.artifacts || []).some((artifact) => artifact.file === file))) {
    const error = new Error('Dieses Modell steht schon im Katalog');
    error.statusCode = 409;
    throw error;
  }
  const destination = path.join(modelsDir(), file);
  if (fs.existsSync(destination)) {
    const error = new Error('Diese Datei liegt schon im Modellordner');
    error.statusCode = 409;
    throw error;
  }

  moveUploadedFile(tempPath, destination);
  const classes = onnxClassNames(destination) || [];
  if (nextRole === 'live') {
    catalog.models.forEach((model) => {
      if (model.role === 'live') model.role = 'replay';
    });
  }
  catalog.models.push({
    id,
    name: displayName,
    role: nextRole,
    artifacts: [{ runtime: 'onnx', file }],
    classes,
    tests: []
  });
  try {
    writeCatalog(catalog);
  } catch (error) {
    fs.unlinkSync(destination);
    throw error;
  }
  return getModel(id);
}

module.exports = {
  listModels,
  getModel,
  onnxPath,
  addUploadedModel,
  recordEspModel
};
