/**
 * Persist YOLO26m batch cat boxes into detection.model_runs (Cloud YOLO26m layer).
 * Reads notebooks/yolo-cat-scan-yolo26m.json; merges into live YOLO26m when cloud authority.
 *
 * Usage: node scripts/import-yolo-cat-scan-runs.js
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Detection = require('../models/Detection');
const { attachYoloChipBirdLayer } = require('../utils/detectionBirds');

const REPORT = path.join(__dirname, '../../notebooks/yolo-cat-scan-yolo26m.json');
const MODEL_NAME = 'YOLO26m-Hardware';
const BATCH_RUN_ID = 'yolo26m-cloud';
const IOU_DEDUPE = 0.45;

function apiMongoUri() {
  const listen = execSync('lsof -nP -iTCP:5001 -sTCP:LISTEN -t', { encoding: 'utf8' }).trim().split('\n')[0];
  if (!listen) throw new Error('API not listening on 5001');
  const ps = execSync(`ps eww -p ${listen}`, { encoding: 'utf8' });
  const match = ps.match(/MONGODB_URI=(\S+)/);
  if (!match) throw new Error('API mongo env missing');
  if (/localhost|127\.0\.0\.1/.test(match[1])) throw new Error('API mongo points at localhost');
  return match[1];
}

function boxOf(value) {
  if (!value) return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function iou(a, b) {
  const ax2 = a.x + a.width;
  const ay2 = a.y + a.height;
  const bx2 = b.x + b.width;
  const by2 = b.y + b.height;
  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function positionFromBbox(bbox) {
  return {
    center_x: bbox.x + bbox.width / 2,
    center_y: bbox.y + bbox.height / 2,
    width: bbox.width,
    height: bbox.height
  };
}

function isYolo26Run(run) {
  return /yolo26/i.test(String(run?.model?.name || ''));
}

function hitToBoxes(hit) {
  const camera = hit.camera || 'raspberry-pi';
  const list = Array.isArray(hit.catBoxes) && hit.catBoxes.length ? hit.catBoxes : [];
  if (!list.length && hit.bbox) {
    list.push({ confidence: hit.maxCatConfidence, bbox: hit.bbox });
  }
  return list.map((entry) => {
    const bbox = boxOf(entry.bbox);
    if (!bbox) return null;
    return {
      class: 'cat',
      confidence: Number(entry.confidence),
      bbox,
      position: positionFromBbox(bbox),
      camera_source: camera,
      review: { status: null }
    };
  }).filter(Boolean);
}

function findCloudYoloRun(detection, imageField) {
  const runs = detection.model_runs || [];
  if (detection.detection_authority === 'cloud') {
    const live = runs.find((r) => r.run_id === 'live' && isYolo26Run(r));
    if (live) return live;
  }
  const batch = runs.find((r) => r.run_id === BATCH_RUN_ID && isYolo26Run(r));
  if (batch) return batch;
  return runs.find(
    (r) => isYolo26Run(r) && (r.image || 'zoomed_image') === imageField
  );
}

function mergeBoxes(targetRun, incoming) {
  if (!Array.isArray(targetRun.boxes)) targetRun.boxes = [];
  let added = 0;
  for (const box of incoming) {
    const bbox = boxOf(box.bbox);
    if (!bbox) continue;
    const dup = targetRun.boxes.some((existing) => {
      const eb = boxOf(existing.bbox);
      if (!eb) return false;
      if (String(existing.class).toLowerCase() === 'cat' && box.class === 'cat') {
        return iou(eb, bbox) >= IOU_DEDUPE;
      }
      return false;
    });
    if (dup) continue;
    targetRun.boxes.push(box);
    added += 1;
  }
  return added;
}

async function main() {
  const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
  if (!report.finishedAt) throw new Error('scan report not finished');
  const hits = Array.isArray(report.hits) ? report.hits : [];
  await mongoose.connect(apiMongoUri(), { serverSelectionTimeoutMS: 20000 });
  console.log('connected', mongoose.connection.host, 'hits', hits.length);

  const summary = { hits: hits.length, merged: 0, addedRun: 0, skipped: 0, missing: 0, empty: 0 };
  const finishedAt = report.finishedAt;

  for (const hit of hits) {
    const incoming = hitToBoxes(hit);
    if (!incoming.length) {
      summary.empty += 1;
      continue;
    }
    const detection = await Detection.findById(hit.id);
    if (!detection) {
      summary.missing += 1;
      continue;
    }
    const imageField = hit.image || 'zoomed_image';
    let run = findCloudYoloRun(detection, imageField);

    if (run) {
      const added = mergeBoxes(run, incoming);
      if (added === 0) summary.skipped += 1;
      else summary.merged += 1;
    } else {
      if (!Array.isArray(detection.model_runs)) detection.model_runs = [];
      detection.model_runs.push({
        run_id: BATCH_RUN_ID,
        kind: 'replay',
        at: new Date(finishedAt),
        image: imageField,
        model: {
          name: MODEL_NAME,
          version: '1.0.0',
          confidence_threshold: report.conf ?? 0.25,
          iou_threshold: report.iou ?? 0.45
        },
        boxes: incoming
      });
      summary.addedRun += 1;
    }
    attachYoloChipBirdLayer(detection);
    detection.markModified('model_runs');
    detection.markModified('birds');
    await detection.save();
  }

  console.log(JSON.stringify(summary));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});