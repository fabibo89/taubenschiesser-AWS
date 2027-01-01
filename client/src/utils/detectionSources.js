/**
 * Model evaluations on a stored detection.
 * New rows carry modelChecks. Older rows fall back to the single live model
 * and, when present, a parallel ESP hit.
 */

function espParallelHasHit(espParallel) {
  if (!Array.isArray(espParallel)) return false;
  return espParallel.some((ep) => {
    if (!ep || typeof ep !== 'object' || ep.pending) return false;
    const count = Number(ep.count);
    if (Number.isFinite(count) && count > 0) return true;
    return Array.isArray(ep.birds) && ep.birds.length > 0;
  });
}

export function shortModelName(name, modelId) {
  const raw = String(name || modelId || '').replace(/-Hardware$/i, '').trim();
  if (!raw) return 'Modell';
  if (/^yolo26m/i.test(raw)) return 'YOLO26m';
  if (/espdet_bird/i.test(raw)) return 'ESP';
  return raw;
}

function isEspCheck(check) {
  if (!check) return false;
  if (check.runtime === 'esp-p4') return true;
  const name = `${check.name || ''} ${check.modelId || ''}`.toLowerCase();
  return name.includes('espdet') || name.includes('esp');
}

function legacyChecks(detection) {
  const checks = [];
  const modelName = detection?.model?.name || '';
  const authority = detection?.detection_authority;
  const espHit = espParallelHasHit(detection?.esp_parallel);
  const espOnly = authority === 'esp' || /espdet/i.test(modelName);

  if (!espOnly) {
    checks.push({
      modelId: 'legacy-cloud',
      name: modelName || 'YOLO26m',
      runtime: 'onnx',
      ok: true,
      processingTime: detection?.processingTime,
      detections: detection?.detections || [],
      legacy: true
    });
  }

  if (espOnly || espHit) {
    const esp = (detection?.esp_parallel || []).find((ep) => ep && !ep.pending) || {};
    checks.push({
      modelId: 'legacy-esp',
      name: espOnly ? (modelName || esp.name || 'ESP') : (esp.name || esp.model || 'ESP'),
      runtime: 'esp-p4',
      ok: esp.ok !== false,
      error: esp.error,
      processingTime: espOnly ? detection?.processingTime : undefined,
      detections: espOnly ? (detection?.detections || []) : (esp.birds || []),
      legacy: true
    });
  }

  if (!checks.length && modelName) {
    checks.push({
      modelId: 'legacy-model',
      name: modelName,
      runtime: /esp/i.test(modelName) ? 'esp-p4' : 'onnx',
      ok: true,
      processingTime: detection?.processingTime,
      detections: detection?.detections || [],
      legacy: true
    });
  }
  return checks;
}

/** Stored model runs, or a legacy stand-in so old rows still name the model. */
export function detectionModelChecks(detection) {
  if (!detection || typeof detection !== 'object') return [];
  if (Array.isArray(detection.modelChecks) && detection.modelChecks.length) {
    return detection.modelChecks;
  }
  return legacyChecks(detection);
}

export function detectionUsesEsp(detection) {
  return detectionModelChecks(detection).some((check) => isEspCheck(check));
}

export function detectionUsesCloud(detection) {
  return detectionModelChecks(detection).some((check) => !isEspCheck(check));
}

/**
 * @returns {{ known: boolean, master: boolean, slave: boolean }}
 * Kept for callers that still filter cloud vs ESP. master = cloud model, slave = ESP model.
 */
export function resolveDetectionSources(detection) {
  const checks = detectionModelChecks(detection);
  if (!checks.length) return { known: false, master: false, slave: false };
  return {
    known: true,
    master: detectionUsesCloud(detection),
    slave: checks.some((check) => isEspCheck(check) && ((check.detections || []).length > 0 || detection?.detection_authority === 'esp'))
  };
}

export function detectionSourceLabels(detection) {
  const checks = detectionModelChecks(detection);
  const cameras = new Set(checks.map((check) => check.cameraId || check.cameraName).filter(Boolean));
  const showCamera = cameras.size > 1;
  return checks.map((check, index) => {
    const short = shortModelName(check.name, check.modelId);
    const hits = (check.detections || []).length;
    const camera = showCamera && check.cameraName ? ` · ${check.cameraName}` : '';
    const failed = check.ok === false;
    return {
      key: `${check.modelId || short}-${check.cameraId || index}`,
      label: `${short}${camera}`,
      title: failed
        ? `${check.name || short}: ${check.error || 'Lauf fehlgeschlagen'}`
        : `${check.name || short}${check.cameraName ? ` auf ${check.cameraName}` : ''}: ${hits} Treffer`,
      kind: isEspCheck(check) ? 'esp' : 'cloud',
      failed
    };
  });
}

/** Same colors as the Erkennung chips: cloud filled primary, ESP outlined secondary. */
export function modelChipProps(kind) {
  const esp = kind === 'esp';
  return {
    color: esp ? 'secondary' : 'primary',
    variant: esp ? 'outlined' : 'filled'
  };
}

export function checkChipKind(check) {
  return isEspCheck(check) ? 'esp' : 'cloud';
}

export function formatProcessingSeconds(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return null;
  return `${(value / 1000).toFixed(2)} s`;
}

export function shootWishLabel(shoot) {
  if (!shoot || typeof shoot !== 'object') return '';
  const names = [];
  if (shoot.water) names.push('Wasser');
  if (shoot.laser) names.push('Laser');
  if (shoot.audio) names.push('Audio');
  if (shoot.flash) names.push('Blitz');
  return names.join(', ');
}
