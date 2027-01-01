/**
 * Normalize per-model detection runs stored on a hardware detection.
 */

function shootOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  return {
    water: raw.water === true,
    laser: raw.laser === true,
    audio: raw.audio === true,
    flash: raw.flash === true
  };
}

function bboxOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (![x, y, width, height].every(Number.isFinite)) return undefined;
  return { x, y, width, height };
}

function normalizeCheckDetection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const reaction = raw.reaction === 'save_and_shoot' ? 'save_and_shoot' : (raw.reaction === 'save' ? 'save' : undefined);
  const item = {
    class: raw.class || 'bird',
    confidence: Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : undefined,
    bbox: bboxOf(raw.bbox),
    source_model: raw.source_model || undefined,
    reaction
  };
  if (reaction === 'save_and_shoot') item.shoot = shootOf(raw.shoot);
  return item;
}

function normalizeModelChecks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const modelId = String(entry.modelId || '').trim();
    const name = String(entry.name || modelId || '').trim();
    if (!modelId && !name) return null;
    const processingTime = Number(entry.processingTime);
    return {
      modelId: modelId || name,
      name: name || modelId,
      runtime: entry.runtime ? String(entry.runtime) : undefined,
      cameraId: entry.cameraId ? String(entry.cameraId) : undefined,
      cameraName: entry.cameraName ? String(entry.cameraName) : undefined,
      cameraType: entry.cameraType ? String(entry.cameraType) : undefined,
      ok: entry.ok !== false,
      error: entry.error ? String(entry.error).slice(0, 240) : undefined,
      processingTime: Number.isFinite(processingTime) ? processingTime : 0,
      detections: (Array.isArray(entry.detections) ? entry.detections : [])
        .map(normalizeCheckDetection)
        .filter(Boolean)
    };
  }).filter(Boolean);
}

function longestProcessingTime(checks) {
  const times = (checks || [])
    .map((check) => Number(check?.processingTime))
    .filter((value) => Number.isFinite(value) && value > 0);
  return times.length ? Math.max(...times) : 0;
}

module.exports = {
  normalizeModelChecks,
  longestProcessingTime
};
