const { listModels } = require('./modelCatalog');

const REACTIONS = new Set(['save', 'save_and_shoot']);

function httpError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function classKey(name) {
  return String(name || '').trim().toLowerCase();
}

function onnxFile(model) {
  const artifact = (model?.artifacts || []).find((entry) => entry.runtime === 'onnx' && entry.present && entry.file);
  return artifact ? artifact.file : null;
}

function espFile(model) {
  const artifact = (model?.artifacts || []).find((entry) => entry.runtime === 'esp-p4' && entry.file);
  return artifact ? artifact.file : null;
}

function modelClasses(model) {
  const classes = Array.isArray(model?.classes) ? model.classes : [];
  return classes.map((name) => String(name || '').trim()).filter(Boolean);
}

function hostMatch(host, ip, port) {
  return String(host?.ip || '') === String(ip || '')
    && Number(host?.port || 8080) === Number(port || 8080);
}

/**
 * Validate and store the per-device model checks.
 * Empty list means the monitor keeps the previous fixed bird/cat path.
 */
function deviceShootCaps(taubenschiesser) {
  const config = taubenschiesser && typeof taubenschiesser === 'object' ? taubenschiesser : null;
  if (!config) return null;
  return {
    water: config.shootUseWater !== false,
    laser: config.shootUseLaser !== false,
    audio: config.shootUseAudio === true,
    flash: config.shootUseFlash === true
  };
}

function normalizeDetectionChecks(raw, taubenschiesser) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw httpError('Erkennungsmodelle müssen eine Liste sein');

  const catalog = listModels();
  const seen = new Set();
  return raw.map((entry, index) => {
    const modelId = String(entry?.modelId || '').trim();
    if (!modelId) throw httpError(`Modell ${index + 1}: Modell fehlt`);
    if (seen.has(modelId)) throw httpError(`Modell ${modelId} ist doppelt eingetragen`);
    seen.add(modelId);

    const model = catalog.find((item) => item.id === modelId);
    if (!model) throw httpError(`Modell ${modelId} ist nicht in der Modellsammlung`);

    const allowed = new Set(modelClasses(model).map(classKey));
    const classesIn = Array.isArray(entry?.classes) ? entry.classes : [];
    const classes = [];
    const seenClasses = new Set();
    classesIn.forEach((item) => {
      const name = String(item?.name || '').trim();
      const key = classKey(name);
      if (!key || seenClasses.has(key)) return;
      if (allowed.size && !allowed.has(key)) {
        throw httpError(`Klasse ${name} gehört nicht zu ${model.name || modelId}`);
      }
      const reaction = REACTIONS.has(item?.reaction) ? item.reaction : 'save';
      seenClasses.add(key);
      const nextClass = { name, reaction };
      if (reaction === 'save_and_shoot') {
        const shoot = item?.shoot && typeof item.shoot === 'object' ? item.shoot : {};
        nextClass.shoot = {
          water: shoot.water === true,
          laser: shoot.laser === true,
          audio: shoot.audio === true,
          flash: shoot.flash === true
        };
        if (!nextClass.shoot.water && !nextClass.shoot.laser && !nextClass.shoot.audio && !nextClass.shoot.flash) {
          throw httpError(`${model.name || modelId}: ${name} braucht mindestens ein Schussmittel`);
        }
      }
      classes.push(nextClass);
    });
    if (!classes.length) {
      throw httpError(`${model.name || modelId}: mindestens eine Klasse prüfen`);
    }

    const check = { modelId, classes };
    if (model.role === 'esp' || espFile(model)) {
      const hosts = Array.isArray(model.hosts) ? model.hosts : [];
      if (!hosts.length) throw httpError(`${model.name || modelId}: keine ESP-IP hinterlegt`);
      const hostIp = String(entry?.hostIp || '').trim();
      const hostPort = Number(entry?.hostPort) || 8080;
      const host = hostIp
        ? hosts.find((item) => hostMatch(item, hostIp, hostPort))
        : (hosts.length === 1 ? hosts[0] : null);
      if (!host) throw httpError(`${model.name || modelId}: ESP-IP aus der Modellsammlung wählen`);
      check.hostIp = host.ip;
      check.hostPort = Number(host.port) || 8080;
      if (!espFile(model)) throw httpError(`${model.name || modelId}: keine .espdl-Datei`);
    } else if (!onnxFile(model)) {
      throw httpError(`${model.name || modelId}: ONNX-Datei fehlt`);
    }
    return check;
  });
}

/** Attach runtime details the monitor needs. Missing models stay visible with an error. */
function resolveDetectionChecks(checks) {
  if (!Array.isArray(checks) || !checks.length) return [];
  const catalog = listModels();
  return checks.map((check) => {
    const model = catalog.find((item) => item.id === check.modelId);
    if (!model) {
      return { ...check, runtime: null, error: 'Modell fehlt in der Sammlung' };
    }
    const esp = model.role === 'esp' || Boolean(espFile(model));
    return {
      modelId: check.modelId,
      name: model.name || check.modelId,
      classes: check.classes || [],
      modelClasses: modelClasses(model),
      runtime: esp ? 'esp-p4' : 'onnx',
      onnxFile: esp ? null : onnxFile(model),
      espFile: esp ? espFile(model) : null,
      hostIp: check.hostIp || null,
      hostPort: check.hostPort || 8080,
      present: esp ? Boolean(espFile(model)) : Boolean(onnxFile(model))
    };
  });
}

function cameraHasChecks(camera) {
  return Array.isArray(camera?.detectionChecks) && camera.detectionChecks.length > 0;
}

function camerasHaveChecks(cameras) {
  return Array.isArray(cameras) && cameras.some(cameraHasChecks);
}

/** Store checks on each camera. Legacy device checks move onto the master if no camera has any. */
function normalizeCameraDetectionChecks(cameras, taubenschiesser, legacyChecks) {
  const list = Array.isArray(cameras) ? cameras : [];
  const useLegacy = !camerasHaveChecks(list) && Array.isArray(legacyChecks) && legacyChecks.length > 0;
  return list.map((camera) => {
    const plain = camera && typeof camera.toObject === 'function' ? camera.toObject() : camera;
    const raw = useLegacy && plain?.role === 'master' ? legacyChecks : plain?.detectionChecks;
    return {
      ...plain,
      detectionChecks: normalizeDetectionChecks(raw || [], taubenschiesser)
    };
  });
}

function flattenCameraDetectionChecks(cameras) {
  const flat = [];
  (Array.isArray(cameras) ? cameras : []).forEach((camera) => {
    (camera?.detectionChecks || []).forEach((check) => {
      flat.push({ ...check, cameraId: camera.id || null });
    });
  });
  return flat;
}

function plainTaub(taubenschiesser) {
  if (!taubenschiesser) return {};
  if (typeof taubenschiesser.toObject === 'function') return taubenschiesser.toObject();
  return { ...taubenschiesser };
}

function syncChecksToGlobalShoot(checks, previousTaub, nextTaub) {
  const previous = deviceShootCaps(plainTaub(previousTaub));
  const next = deviceShootCaps(plainTaub(nextTaub));
  if (!next) return Array.isArray(checks) ? checks : [];
  return (Array.isArray(checks) ? checks : []).map((check) => ({
    ...check,
    classes: (check.classes || []).map((item) => {
      if (item?.reaction !== 'save_and_shoot') return item;
      const shoot = { ...(item.shoot || {}) };
      ['water', 'laser', 'audio', 'flash'].forEach((key) => {
        if (!next[key]) shoot[key] = false;
        else if (previous && !previous[key] && next[key]) shoot[key] = true;
        else shoot[key] = shoot[key] === true;
      });
      return { ...item, shoot };
    })
  }));
}

/** Keep per-class shot means aligned with the device switches, including HA changes. */
function syncDeviceShootMeans(device, previousTaub) {
  if (!device) return device;
  const nextTaub = plainTaub(device.taubenschiesser);
  const cameras = Array.isArray(device.cameras) ? device.cameras : [];
  device.cameras = cameras.map((camera) => {
    const plain = camera && typeof camera.toObject === 'function' ? camera.toObject() : camera;
    return {
      ...plain,
      detectionChecks: syncChecksToGlobalShoot(plain?.detectionChecks, previousTaub, nextTaub)
    };
  });
  if (Array.isArray(device.detectionChecks) && device.detectionChecks.length) {
    device.detectionChecks = syncChecksToGlobalShoot(device.detectionChecks, previousTaub, nextTaub);
  }
  return device;
}

function attachCameraDetectionChecks(deviceObj) {
  if (!deviceObj) return deviceObj;
  const cameras = Array.isArray(deviceObj.cameras) ? deviceObj.cameras : [];
  if (!camerasHaveChecks(cameras) && Array.isArray(deviceObj.detectionChecks) && deviceObj.detectionChecks.length) {
    const master = cameras.find((camera) => camera?.role === 'master') || cameras[0];
    if (master) master.detectionChecks = deviceObj.detectionChecks;
  }
  cameras.forEach((camera) => {
    if (!camera) return;
    camera.detectionChecks = Array.isArray(camera.detectionChecks) ? camera.detectionChecks : [];
    camera.detectionChecksResolved = resolveDetectionChecks(camera.detectionChecks);
  });
  deviceObj.cameras = cameras;
  deviceObj.detectionChecks = flattenCameraDetectionChecks(cameras);
  deviceObj.detectionChecksResolved = cameras.flatMap((camera) => (
    (camera.detectionChecksResolved || []).map((check) => ({
      ...check,
      cameraId: camera.id || null,
      cameraName: camera.name || null,
      cameraType: camera.type || null,
      cameraRole: camera.role || null
    }))
  ));
  return deviceObj;
}

module.exports = {
  normalizeDetectionChecks,
  resolveDetectionChecks,
  normalizeCameraDetectionChecks,
  attachCameraDetectionChecks,
  camerasHaveChecks,
  syncDeviceShootMeans,
  deviceShootCaps
};
