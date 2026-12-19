/**
 * Helpers for YOLO training export from Detection docs.
 * Positives = confirmed pigeon boxes; negatives = rejected pigeon images.
 */

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function copyBbox(bbox) {
  if (!bbox || (bbox.x == null && bbox.width == null)) return undefined;
  const x = num(bbox.x);
  const y = num(bbox.y);
  const width = num(bbox.width);
  const height = num(bbox.height);
  if (x == null || y == null || width == null || height == null) return undefined;
  if (width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

function bboxFromBird(bird) {
  const direct = copyBbox(bird?.bbox);
  if (direct) return direct;
  const position = bird?.position;
  if (!position) return undefined;
  const cx = num(position.center_x);
  const cy = num(position.center_y);
  const width = num(position.width);
  const height = num(position.height);
  if (cx == null || cy == null || width == null || height == null) return undefined;
  if (width <= 0 || height <= 0) return undefined;
  return { x: cx - width / 2, y: cy - height / 2, width, height };
}

function hasStoredUrl(url) {
  return typeof url === 'string' && url.length > 32;
}

/** Prefer zoomed frame (boxes belong there), then camera-specific, then original. */
function pickImageUrl(doc) {
  const fields = [
    'zoomed_image',
    'tapo_zoomed_image',
    'raspberry_pi_zoomed_image',
    'image',
    'tapo_image',
    'raspberry_pi_image'
  ];
  for (const field of fields) {
    const url = doc?.[field]?.url;
    if (hasStoredUrl(url)) return { field, url };
  }
  return null;
}

const {
  isConfirmedPigeon,
  isRejectedPigeon,
  isConfirmedStatus,
  isCatClass,
  isRejectedStatus,
  normalizeReviewStatus,
  docClassOf
} = require('./reviewStatus');

function espParallelHasHit(espParallel) {
  if (!Array.isArray(espParallel)) return false;
  return espParallel.some((entry) => {
    if (!entry || typeof entry !== 'object' || entry.pending) return false;
    const count = Number(entry.count);
    if (Number.isFinite(count) && count > 0) return true;
    return Array.isArray(entry.birds) && entry.birds.length > 0;
  });
}

function birdClassName(bird, doc) {
  if (bird?.class) return bird.class;
  if (bird?.role === 'main') return docClassOf(doc);
  return 'bird';
}

/** Confirmed pigeon, including tooFar. Those stay pigeons and are not negatives. */
function isReviewedPigeon(bird, doc) {
  if (!isConfirmedStatus(bird?.review?.status)) return false;
  if (bird?.review?.status === 'confirmed_chip') return false;
  if (bird?.review?.status === 'confirmed_pigeon' || bird?.review?.status === 'too_far') return true;
  return !isCatClass(birdClassName(bird, doc));
}

/**
 * P4 reported a bird, the frame is fully reviewed, and no bird is a pigeon.
 * Example: P4 said bird, review says chip. Export that frame as an empty label.
 */
function isP4FalsePositiveNegative(doc) {
  if (!espParallelHasHit(doc?.esp_parallel)) return false;
  if (positiveBoxesFromDoc(doc).length > 0) return false;

  const birds = Array.isArray(doc?.birds) ? doc.birds : [];
  if (birds.length > 0) {
    if (birds.some((bird) => !normalizeReviewStatus(bird?.review?.status))) return false;
    if (birds.some((bird) => isReviewedPigeon(bird, doc))) return false;
    return true;
  }

  const status = normalizeReviewStatus(doc?.classification_status);
  if (!status) return false;
  if (
    doc?.classification_status === 'confirmed_pigeon'
    || doc?.classification_status === 'too_far'
    || (status === 'confirmed' && !isCatClass(docClassOf(doc)))
  ) {
    return false;
  }
  return status === 'rejected' || isCatClass(docClassOf(doc));
}

function positiveBoxesFromDoc(doc) {
  const birds = Array.isArray(doc?.birds) ? doc.birds : [];
  const boxes = [];
  for (const bird of birds) {
    if (!isConfirmedPigeon(bird, doc)) continue;
    const bbox = bboxFromBird(bird);
    if (bbox) boxes.push(bbox);
  }
  if (boxes.length) return boxes;

  // Legacy: no birds[], but doc classified as pigeon with a target box
  const legacyPigeon = doc?.classification_status === 'confirmed_pigeon'
    || (doc?.classification_status === 'confirmed' && !isCatClass(docClassOf(doc)));
  if (legacyPigeon && doc.tooFar !== true) {
    const bbox = bboxFromBird(doc.target_bird) || copyBbox(doc.target_bird?.bbox);
    if (bbox) return [bbox];
  }
  return [];
}

function isNonTrainStatus(status) {
  return isRejectedStatus(status);
}

function isNegativeDoc(doc, positiveCount) {
  if (positiveCount > 0) return false;
  const birds = Array.isArray(doc?.birds) ? doc.birds : [];
  if (birds.length > 0) {
    const pigeons = birds.filter((bird) => !isCatClass(
      bird.class || (bird.role === 'main' ? docClassOf(doc) : 'bird')
    ));
    if (!pigeons.length) return false;
    return pigeons.every((bird) => isRejectedPigeon(bird, doc));
  }
  return isRejectedStatus(doc?.classification_status) && !isCatClass(docClassOf(doc));
}

function classifyExportDoc(doc) {
  if (!pickImageUrl(doc)) {
    return { kind: 'skip', reason: 'no_image', boxes: [] };
  }
  const boxes = positiveBoxesFromDoc(doc);
  if (boxes.length > 0) {
    return { kind: 'positive', boxes, reason: null };
  }
  if (isNegativeDoc(doc, 0) || isP4FalsePositiveNegative(doc)) {
    return { kind: 'negative', boxes: [], reason: null };
  }
  return { kind: 'skip', reason: 'unreviewed', boxes: [] };
}

function looksNormalized(bbox) {
  return (
    bbox.width <= 1.5
    && bbox.height <= 1.5
    && bbox.x <= 1.5
    && bbox.y <= 1.5
    && bbox.x >= -0.1
    && bbox.y >= -0.1
  );
}

/** YOLO line: class cx cy w h (all normalized 0–1). */
function bboxToYoloLine(bbox, imgWidth, imgHeight, classId = 0) {
  if (!bbox || !imgWidth || !imgHeight) return null;
  let x = bbox.x;
  let y = bbox.y;
  let w = bbox.width;
  let h = bbox.height;
  if (!looksNormalized(bbox)) {
    x /= imgWidth;
    y /= imgHeight;
    w /= imgWidth;
    h /= imgHeight;
  }
  const cx = x + w / 2;
  const cy = y + h / 2;
  const clamp = (v) => Math.min(1, Math.max(0, v));
  return `${classId} ${clamp(cx).toFixed(6)} ${clamp(cy).toFixed(6)} ${clamp(w).toFixed(6)} ${clamp(h).toFixed(6)}`;
}

function labelsFromBoxes(boxes, imgWidth, imgHeight) {
  const lines = [];
  for (const bbox of boxes) {
    const line = bboxToYoloLine(bbox, imgWidth, imgHeight, 0);
    if (line) lines.push(line);
  }
  return `${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

function resolveImageSize(doc, buffer) {
  const zoomed = doc?.image_info?.zoomed_size;
  if (zoomed?.width && zoomed?.height) {
    return { width: zoomed.width, height: zoomed.height };
  }
  const original = doc?.image_info?.original_size;
  if (original?.width && original?.height) {
    return { width: original.width, height: original.height };
  }
  return imageSizeFromBuffer(buffer);
}

function imageSizeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0xd9) {
        i += 2;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xc3) {
        return {
          height: buf.readUInt16BE(i + 5),
          width: buf.readUInt16BE(i + 7)
        };
      }
      i += 2 + len;
    }
    return null;
  }
  // PNG
  if (
    buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20)
    };
  }
  return null;
}

function decodeImageBuffer(url) {
  if (!url || typeof url !== 'string') return null;
  const { readStoredImageBuffer, isFileRef } = require('./detectionImageStore');
  if (isFileRef(url)) return readStoredImageBuffer(url);
  if (url.startsWith('data:') && url.includes(',')) {
    const raw = url.slice(url.indexOf(',') + 1);
    try {
      return Buffer.from(raw, 'base64');
    } catch {
      return null;
    }
  }
  // Raw base64 (no data: prefix)
  if (url.length > 200 && !url.startsWith('http') && !url.startsWith('/')) {
    try {
      return Buffer.from(url, 'base64');
    } catch {
      return null;
    }
  }
  return null;
}

function imageExtension(buffer, url) {
  if (Buffer.isBuffer(buffer)) {
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'png';
    if (buffer[0] === 0x52 && buffer[1] === 0x49) return 'webp';
  }
  if (typeof url === 'string') {
    if (url.includes('image/png')) return 'png';
    if (url.includes('image/webp')) return 'webp';
  }
  return 'jpg';
}

function clampValRatio(value, fallback = 0.2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0.5, Math.max(0.05, n));
}

/** Last valRatio of chronologically sorted items → val. */
function temporalSplit(items, valRatio) {
  const ratio = clampValRatio(valRatio);
  const sorted = [...items].sort((a, b) => {
    const ta = a.processedAt ? new Date(a.processedAt).getTime() : 0;
    const tb = b.processedAt ? new Date(b.processedAt).getTime() : 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
  const n = sorted.length;
  let valCount = n === 0 ? 0 : Math.max(1, Math.round(n * ratio));
  if (valCount >= n && n > 1) valCount = n - 1;
  if (n <= 1) valCount = 0;
  const splitAt = n - valCount;
  return {
    train: sorted.slice(0, splitAt).map((item) => ({ ...item, split: 'train' })),
    val: sorted.slice(splitAt).map((item) => ({ ...item, split: 'val' })),
    valRatio: ratio
  };
}

function dataYamlContent() {
  return [
    '# Taubenschießer YOLO export',
    'path: .',
    'train: train/images',
    'val: val/images',
    'names:',
    '  0: bird',
    ''
  ].join('\n');
}

/** Relative short side of bbox (0–1). Uses image size when bbox is in pixels. */
function shortSideRatio(bbox, imageInfo) {
  if (!bbox) return null;
  let w = Number(bbox.width);
  let h = Number(bbox.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  if (looksNormalized(bbox)) {
    return Math.min(w, h);
  }
  const zoomed = imageInfo?.zoomed_size;
  const original = imageInfo?.original_size;
  const imgW = Number(zoomed?.width || original?.width);
  const imgH = Number(zoomed?.height || original?.height);
  if (!imgW || !imgH) return null;
  return Math.min(w / imgW, h / imgH);
}

function clampMinShortSide(value, fallback = 0.04) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0.5, Math.max(0.005, n));
}

module.exports = {
  pickImageUrl,
  positiveBoxesFromDoc,
  classifyExportDoc,
  bboxToYoloLine,
  labelsFromBoxes,
  resolveImageSize,
  decodeImageBuffer,
  imageExtension,
  clampValRatio,
  temporalSplit,
  dataYamlContent,
  hasStoredUrl,
  bboxFromBird,
  looksNormalized,
  shortSideRatio,
  clampMinShortSide,
  isNonTrainStatus,
  isNegativeDoc,
  isP4FalsePositiveNegative,
  espParallelHasHit
};
