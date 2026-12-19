/**
 * Image catalog + per-image model layers for Erkennungs-Bilder → Modelle.
 */

const FIELD_IMAGE_KEYS = [
  ['zoomed_image', 'zoomed_size'],
  ['image', 'original_size'],
  ['tapo_zoomed_image', 'zoomed_size'],
  ['tapo_image', 'original_size'],
  ['raspberry_pi_zoomed_image', 'zoomed_size'],
  ['raspberry_pi_image', 'original_size']
];

const FIELD_LABELS = {
  zoomed_image: 'Erkennung (gezoomt)',
  image: 'Erkennung (Original)',
  tapo_zoomed_image: 'Tapo (gezoomt)',
  tapo_image: 'Tapo (Original)',
  raspberry_pi_zoomed_image: 'Pi (gezoomt)',
  raspberry_pi_image: 'Pi (Original)'
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function imageUrl(detection, field) {
  return detection?.[field]?.url || null;
}

function imageSize(detection, field, sizeKey) {
  if (field.startsWith('tapo_')) {
    const tapo = detection?.image_info?.tapo || detection?.image_info;
    return tapo?.[sizeKey] || detection?.image_info?.[sizeKey] || null;
  }
  if (field.startsWith('raspberry_pi_')) {
    const pi = detection?.image_info?.raspberry_pi || detection?.image_info;
    return pi?.[sizeKey] || detection?.image_info?.[sizeKey] || null;
  }
  return detection?.image_info?.[sizeKey] || null;
}

function isInferenceField(detection, field) {
  const src = detection?.camera_source || 'unknown';
  if (field === 'zoomed_image' && !detection?.tapo_zoomed_image?.url && !detection?.raspberry_pi_zoomed_image?.url) {
    return true;
  }
  if (src === 'tapo' && (field === 'tapo_zoomed_image' || field === 'zoomed_image')) return true;
  if (src === 'raspberry-pi' && (field === 'raspberry_pi_zoomed_image' || field === 'zoomed_image')) return true;
  return false;
}

/** All stills that can be selected in Modelle tab. */
export function buildDetectionImageOptions(detection) {
  if (!detection) return [];
  const options = [];

  FIELD_IMAGE_KEYS.forEach(([field, sizeKey]) => {
    const src = imageUrl(detection, field);
    if (!src) return;
    const size = imageSize(detection, field, sizeKey);
    const inferenceFrame = isInferenceField(detection, field);
    options.push({
      key: `field:${field}`,
      field,
      label: FIELD_LABELS[field] || field,
      src,
      size: size && size.width && size.height ? size : null,
      inferenceFrame
    });
  });

  (detection.scanPhotos || []).forEach((photo, idx) => {
    const src = photo?.image?.url;
    if (!src) return;
    const cy = photo.cloudYolo;
    const size = cy?.imageInfo || cy?.image_info;
    const role = photo.role === 'master' ? 'Master' : 'Slave';
    options.push({
      key: `scan:${idx}`,
      label: `Scan · ${photo.cameraName || 'Kamera'} (${role})`,
      src,
      size: size?.width && size?.height ? size : null,
      inferenceFrame: false,
      hasStoredYolo: Boolean(cy && (cy.detections || []).length)
    });
  });

  (detection.preShootPhotos || []).forEach((photo, idx) => {
    const src = photo?.image?.url;
    if (!src) return;
    const role = photo.role === 'master' ? 'Master' : 'Slave';
    options.push({
      key: `pre:${idx}`,
      label: `Vor Vertreibung · ${photo.cameraName || 'Kamera'} (${role})`,
      src,
      size: null,
      inferenceFrame: false,
      hasStoredYolo: false
    });
  });

  return options;
}

function runMatchesImage(run, imageKey) {
  if (!imageKey.startsWith('field:')) return false;
  const field = imageKey.slice('field:'.length);
  const runField = run?.image || 'zoomed_image';
  return runField === field;
}

function espBirdsToBoxes(birds, imgW, imgH) {
  if (!Array.isArray(birds) || !birds.length) return [];
  let maxCoord = 0;
  birds.forEach((b) => {
    ['x1', 'x2', 'y1', 'y2'].forEach((k) => {
      const v = num(b?.[k]);
      if (v != null) maxCoord = Math.max(maxCoord, v);
    });
  });
  const infer = 640;
  const w = num(imgW) || infer;
  const scale = maxCoord > 0 && maxCoord <= infer + 2 ? w / infer : 1;

  return birds.map((b, idx) => {
    const x1 = num(b.x1);
    const y1 = num(b.y1);
    const x2 = num(b.x2);
    const y2 = num(b.y2);
    if (x1 == null || y1 == null || x2 == null || y2 == null) return null;
    return {
      class: b.class || 'bird',
      confidence: num(b.score) ?? num(b.confidence),
      bbox: {
        x: x1 * scale,
        y: y1 * scale,
        width: (x2 - x1) * scale,
        height: (y2 - y1) * scale
      },
      _espIdx: idx
    };
  }).filter(Boolean);
}

function isYolo26ModelName(name) {
  return /yolo26/i.test(String(name || ''));
}

function confidencePercent(value) {
  const conf = Number(value);
  if (!Number.isFinite(conf)) return null;
  return (conf <= 1 ? conf * 100 : conf).toFixed(0);
}

/** Raw P4 box from esp_parallel (what the chip actually output). */
export function espParallelBird(detection) {
  for (const ep of detection?.esp_parallel || []) {
    if (!ep || ep.pending) continue;
    const birds = ep.birds || [];
    if (!birds.length) continue;
    const top = birds.reduce((best, b) => {
      const score = Number(b?.score ?? b?.confidence ?? 0);
      const bestScore = Number(best?.score ?? best?.confidence ?? 0);
      return score >= bestScore ? b : best;
    }, birds[0]);
    return {
      class: top?.class || 'bird',
      confidence: top?.score ?? top?.confidence
    };
  }
  return null;
}

/** ESP live layer: always show what P4 sent (bird), not DB class after YOLO mark. */
export function espdetShowsMislabeledCat(layer, box, detection) {
  const model = (layer?.modelName || '').toLowerCase();
  if (!model.includes('espdet')) return false;
  const orig = espParallelBird(detection);
  if (!orig || String(orig.class || '').toLowerCase() !== 'bird') return false;
  return String(box?.class || '').toLowerCase() === 'cat';
}

/** Chip labels for Modelle tab (no implied chip verdict on ESP). */
export function modelBoxChipParts(layer, box, detection) {
  const model = (layer?.modelName || '').toLowerCase();
  const isEsp = model.includes('espdet');
  const orig = isEsp ? espParallelBird(detection) : null;

  if (isEsp && orig) {
    const pct = confidencePercent(orig.confidence ?? box?.confidence);
    const label = pct != null ? `bird ${pct}%` : 'bird';
    return { override: false, single: label, title: label };
  }

  const pct = confidencePercent(box?.confidence);
  const suffix = pct != null ? ` ${pct}%` : '';
  const single = `${box?.class || '?'}${suffix}`;
  return { override: false, single, title: single };
}

export function formatModelBoxLabel(layer, box, detection) {
  return modelBoxChipParts(layer, box, detection).title;
}

function layerRole(detection, run) {
  const name = (run?.model?.name || '').toLowerCase();
  const isEsp = name.includes('espdet') || name.includes('esp');
  const isYolo = isYolo26ModelName(run?.model?.name);
  if (run?.run_id === 'yolo26m-cloud' && isYolo) {
    return 'Master · Cloud YOLO26m (Batch Katze)';
  }
  if (run?.run_id === 'live') {
    if (detection?.detection_authority === 'esp' || isEsp) return 'Slave · Live (Authority)';
    if (isYolo) return 'Master · Live Cloud YOLO26m';
    return 'Master · Live (Cloud)';
  }
  if (isYolo) return `Cloud YOLO26m · ${run?.kind || 'replay'}`;
  return `Replay · ${run?.kind || 'replay'}`;
}

/** Model passes with boxes for one selected image key. */
export function modelLayersForImage(detection, imageKey, sizeHint) {
  if (!detection || !imageKey) return [];

  const layers = [];
  const imgW = sizeHint?.width || 1024;
  const imgH = sizeHint?.height || 1024;

  if (imageKey.startsWith('field:')) {
    const field = imageKey.slice('field:'.length);
    const inference = isInferenceField(detection, field);

    (detection.model_runs || []).forEach((run) => {
      if (!run || !runMatchesImage(run, imageKey)) return;
      const boxes = Array.isArray(run.boxes) ? run.boxes : [];
      layers.push({
        layerId: `run:${run.run_id}:${run.model?.name || 'model'}`,
        modelName: run.model?.name || run.run_id || 'Modell',
        kind: run.kind || 'replay',
        role: layerRole(detection, run),
        at: run.at,
        boxes
      });
    });

    if (inference) {
      const liveAlreadyEsp =
        detection.detection_authority === 'esp'
        && layers.some((l) => (l.modelName || '').toLowerCase().includes('espdet'));
      if (liveAlreadyEsp) {
        return layers;
      }
      (detection.esp_parallel || []).forEach((ep, epIdx) => {
        if (!ep || ep.pending) return;
        const birds = ep.birds || [];
        if (!birds.length && !(Number(ep.count) > 0)) return;
        const boxes = espBirdsToBoxes(birds, imgW, imgH);
        if (!boxes.length) return;
        const parallelOnly = detection.detection_authority !== 'esp';
        layers.push({
          layerId: `esp-parallel:${ep.camera_id || epIdx}`,
          modelName: ep.model || 'espdet',
          kind: 'live',
          role: parallelOnly ? 'Slave · P4 (parallel)' : 'Slave · P4',
          boxes
        });
      });
    }
    return layers;
  }

  if (imageKey.startsWith('scan:')) {
    const idx = Number.parseInt(imageKey.split(':')[1], 10);
    const photo = detection.scanPhotos?.[idx];
    const cy = photo?.cloudYolo;
    if (cy) {
      const boxes = (cy.detections || []).map((det) => ({
        class: det.class,
        confidence: det.confidence,
        bbox: det.bbox,
        proposal: det.proposal
      })).filter((b) => b.bbox);
      layers.push({
        layerId: `scan-cloud-yolo:${idx}`,
        modelName: cy.model?.name || 'YOLO26m-Hardware',
        kind: 'live',
        role: 'Cloud · Scan-Still (YOLO26m)',
        at: photo.capturedAt,
        boxes
      });
    }
    return layers;
  }

  return layers;
}

export function countModelTabImages(detection) {
  const options = buildDetectionImageOptions(detection);
  return options.filter((opt) => modelLayersForImage(detection, opt.key, opt.size).length > 0).length;
}