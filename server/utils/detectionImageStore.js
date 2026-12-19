/**
 * Detection JPEGs live on disk under data/detection-images/<id>/.
 * Mongo keeps a relative ref in image.url. Legacy base64 remains readable.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const logger = require('./logger');

const IMAGE_FIELDS = [
  'image',
  'zoomed_image',
  'tapo_image',
  'tapo_zoomed_image',
  'raspberry_pi_image',
  'raspberry_pi_zoomed_image'
];
const PHOTO_ARRAYS = [
  ['scanPhotos', 'scan'],
  ['preShootPhotos', 'pre']
];
const REF_PREFIX = 'detection-images/';
const REF_RE = /^detection-images\/([a-fA-F0-9]{24})\/([A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp))$/;

function storeRoot() {
  if (process.env.DETECTION_IMAGE_DIR) {
    return path.resolve(process.env.DETECTION_IMAGE_DIR);
  }
  return path.resolve(__dirname, '../../data/detection-images');
}

function isFileRef(url) {
  return typeof url === 'string' && REF_RE.test(url);
}

function isInlineImage(url) {
  if (!url || typeof url !== 'string' || isFileRef(url)) return false;
  if (url.startsWith('data:image/')) return true;
  return url.length > 200 && !url.startsWith('http://') && !url.startsWith('https://') && !url.includes('/');
}

function parseRef(url) {
  const match = typeof url === 'string' ? url.match(REF_RE) : null;
  if (!match) return null;
  return { id: match[1], name: match[2], ref: url };
}

function localPathForRef(url) {
  const parsed = parseRef(url);
  if (!parsed) return null;
  const root = storeRoot();
  const resolved = path.resolve(root, parsed.id, parsed.name);
  if (!resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function detectionDir(id) {
  const safe = String(id || '');
  if (!/^[a-fA-F0-9]{24}$/.test(safe)) {
    throw new Error('invalid detection id');
  }
  return path.join(storeRoot(), safe);
}

function peerSpec(name) {
  const raw = process.env[name];
  if (!raw || typeof raw !== 'string') return null;
  const idx = raw.indexOf(':');
  if (idx <= 0) return null;
  const host = raw.slice(0, idx).trim();
  const remotePath = raw.slice(idx + 1).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(host) || !remotePath.startsWith('/')) return null;
  return { host, remotePath };
}

function pullMissing(url) {
  const parsed = parseRef(url);
  const peer = peerSpec('DETECTION_IMAGE_PULL');
  if (!parsed || !peer) return false;
  const dest = localPathForRef(url);
  if (!dest) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const remote = `${peer.host}:${peer.remotePath}/${parsed.id}/${parsed.name}`;
  try {
    execFileSync('scp', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', remote, dest], {
      stdio: 'ignore',
      timeout: 20000
    });
    return fs.existsSync(dest);
  } catch (err) {
    logger.warn(`Detection image pull failed for ${parsed.ref}: ${err.message}`);
    return false;
  }
}

function pushDetectionDir(id) {
  const peer = peerSpec('DETECTION_IMAGE_PUSH');
  if (!peer) return;
  const dir = detectionDir(id);
  if (!fs.existsSync(dir)) return;
  try {
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', peer.host, `mkdir -p ${peer.remotePath}/${id}`], {
      stdio: 'ignore',
      timeout: 15000
    });
    execFileSync('scp', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-r', `${dir}/.`, `${peer.host}:${peer.remotePath}/${id}/`], {
      stdio: 'ignore',
      timeout: 60000
    });
  } catch (err) {
    logger.warn(`Detection image push failed for ${id}: ${err.message}`);
  }
}

function deleteRemoteDetectionDir(id) {
  const peers = [peerSpec('DETECTION_IMAGE_PUSH'), peerSpec('DETECTION_IMAGE_PULL')].filter(Boolean);
  const seen = new Set();
  for (const peer of peers) {
    const key = `${peer.host}:${peer.remotePath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      execFileSync('ssh', [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=8',
        peer.host,
        `rm -rf ${peer.remotePath}/${id}`
      ], { stdio: 'ignore', timeout: 15000 });
    } catch (err) {
      logger.warn(`Detection image remote delete failed for ${id}: ${err.message}`);
    }
  }
}

function decodeInline(url) {
  if (!isInlineImage(url)) return null;
  const raw = url.startsWith('data:') && url.includes(',') ? url.slice(url.indexOf(',') + 1) : url;
  try {
    const buf = Buffer.from(raw, 'base64');
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

function extensionFor(buffer) {
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'png';
  if (buffer[0] === 0x52 && buffer[1] === 0x49) return 'webp';
  return 'jpg';
}

function mimeFor(buffer, name) {
  if (buffer?.[0] === 0x89 && buffer?.[1] === 0x50) return 'image/png';
  if (buffer?.[0] === 0x52 && buffer?.[1] === 0x49) return 'image/webp';
  if (typeof name === 'string' && name.endsWith('.png')) return 'image/png';
  if (typeof name === 'string' && name.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function readStoredImageBuffer(url) {
  if (!isFileRef(url)) return null;
  const filePath = localPathForRef(url);
  if (!filePath) return null;
  if (!fs.existsSync(filePath)) pullMissing(url);
  try {
    const buf = fs.readFileSync(filePath);
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

function readImageBuffer(url) {
  const stored = readStoredImageBuffer(url);
  if (stored) return stored;
  return decodeInline(url);
}

function toDataUrl(url) {
  if (!url || typeof url !== 'string') return url || null;
  if (url.startsWith('data:image/')) return url;
  const buf = readImageBuffer(url);
  if (!buf) return isFileRef(url) ? null : url;
  return `data:${mimeFor(buf, url)};base64,${buf.toString('base64')}`;
}

function hydrateImageField(image) {
  if (!image || typeof image !== 'object' || !image.url) return image;
  const dataUrl = toDataUrl(image.url);
  if (dataUrl) image.url = dataUrl;
  return image;
}

function hydrateDetectionImages(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  for (const field of IMAGE_FIELDS) {
    if (doc[field]) hydrateImageField(doc[field]);
  }
  for (const [arrayName] of PHOTO_ARRAYS) {
    if (!Array.isArray(doc[arrayName])) continue;
    for (const photo of doc[arrayName]) {
      if (photo?.image) hydrateImageField(photo.image);
    }
  }
  return doc;
}

function presentDetection(detection) {
  if (!detection) return detection;
  const plain = typeof detection.toObject === 'function' ? detection.toObject() : detection;
  return hydrateDetectionImages(plain);
}

function writeBuffer(id, name, buffer) {
  const dir = detectionDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, buffer);
  return `${REF_PREFIX}${id}/${name}`;
}

function persistImageField(doc, field, name) {
  const image = doc[field];
  if (!image?.url || !isInlineImage(image.url)) return false;
  const buffer = decodeInline(image.url);
  if (!buffer) return false;
  const ext = extensionFor(buffer);
  const fileName = name.replace(/\.[a-z0-9]+$/i, '') + `.${ext}`;
  image.url = writeBuffer(doc._id, fileName, buffer);
  image.size = buffer.length;
  if (!image.filename) image.filename = fileName;
  return true;
}

function persistPhotoArray(doc, arrayName, prefix) {
  const photos = doc[arrayName];
  if (!Array.isArray(photos)) return false;
  let changed = false;
  photos.forEach((photo, idx) => {
    if (!photo?.image?.url || !isInlineImage(photo.image.url)) return;
    const buffer = decodeInline(photo.image.url);
    if (!buffer) return;
    const ext = extensionFor(buffer);
    const fileName = `${prefix}-${idx}-${Date.now()}.${ext}`;
    photo.image.url = writeBuffer(doc._id, fileName, buffer);
    photo.image.size = buffer.length;
    if (!photo.image.filename) photo.image.filename = fileName;
    changed = true;
  });
  return changed;
}

/** Write inline images to disk and replace urls with file refs. */
function persistDetectionImages(doc) {
  if (!doc?._id) return false;
  let changed = false;
  for (const field of IMAGE_FIELDS) {
    if (persistImageField(doc, field, `${field}.jpg`)) changed = true;
  }
  for (const [arrayName, prefix] of PHOTO_ARRAYS) {
    if (persistPhotoArray(doc, arrayName, prefix)) changed = true;
  }
  if (changed) pushDetectionDir(doc._id);
  return changed;
}

function deleteStoredRef(url) {
  const filePath = localPathForRef(url);
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function deleteDetectionImageDir(id) {
  const safe = String(id || '');
  if (!/^[a-fA-F0-9]{24}$/.test(safe)) return;
  const dir = path.join(storeRoot(), safe);
  fs.rmSync(dir, { recursive: true, force: true });
  deleteRemoteDetectionDir(safe);
}

function deleteDetectionImageDirs(ids) {
  for (const id of ids || []) deleteDetectionImageDir(id);
}

/** Remove image folders first, then the detection documents. */
async function removeDetectionsAndImages(Detection, filter) {
  const rows = await Detection.find(filter).select('_id').lean();
  const ids = rows.map((row) => row._id);
  if (!ids.length) return { deletedCount: 0 };
  deleteDetectionImageDirs(ids);
  return Detection.deleteMany({ _id: { $in: ids } });
}

module.exports = {
  IMAGE_FIELDS,
  storeRoot,
  isFileRef,
  isInlineImage,
  readImageBuffer,
  readStoredImageBuffer,
  toDataUrl,
  hydrateDetectionImages,
  presentDetection,
  persistDetectionImages,
  deleteStoredRef,
  deleteDetectionImageDir,
  deleteDetectionImageDirs,
  removeDetectionsAndImages
};
