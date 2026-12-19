/**
 * Mark detections whose YOLO26m scan found a cat.
 * Sets the overlapping bird (or the main bird) to class cat / subjectKind chip
 * with open review (not auto-confirmed). Already confirmed chips stay confirmed.
 *
 * Usage: node scripts/mark-yolo-cats.js
 * Mongo URI comes from the API process on port 5001 and is not printed.
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Detection = require('../models/Detection');
const { attachLiveBirdLayer, setBirdClass, applyMainReview } = require('../utils/detectionBirds');
const { isCatClass, normalizeReviewStatus } = require('../utils/reviewStatus');

const REPORT = path.join(__dirname, '../../notebooks/yolo-cat-scan-yolo26m.json');
const IOU_MIN = 0.25;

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

function centerInside(cat, bird) {
  const cx = cat.x + cat.width / 2;
  const cy = cat.y + cat.height / 2;
  return cx >= bird.x && cx <= bird.x + bird.width && cy >= bird.y && cy <= bird.y + bird.height;
}

function overlaps(cat, bird) {
  return iou(cat, bird) >= IOU_MIN || centerInside(cat, bird);
}

async function main() {
  const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
  if (!report.finishedAt) throw new Error('scan is not finished');
  const hits = Array.isArray(report.hits) ? report.hits : [];
  await mongoose.connect(apiMongoUri(), { serverSelectionTimeoutMS: 20000 });
  console.log('connected', mongoose.connection.host, 'hits', hits.length);

  const summary = {
    hits: hits.length,
    marked: 0,
    alreadyChip: 0,
    reopenedConfirmedPigeon: 0,
    missing: 0,
    noBird: 0
  };

  for (const hit of hits) {
    const detection = await Detection.findById(hit.id);
    if (!detection) {
      summary.missing += 1;
      continue;
    }
    attachLiveBirdLayer(detection);
    const cats = (hit.catBoxes || []).map((box) => boxOf(box.bbox)).filter(Boolean);
    const birds = detection.birds || [];
    const matched = birds.filter((bird) => {
      const birdBox = boxOf(bird.bbox);
      return birdBox && cats.some((cat) => overlaps(cat, birdBox));
    });
    const targets = matched.length
      ? matched
      : birds.filter((bird) => bird.role === 'main');

    if (!targets.length) {
      summary.noBird += 1;
      continue;
    }

    const main = birds.find((bird) => bird.role === 'main');
    const mainStatus = normalizeReviewStatus(main?.review?.status || detection.classification_status);
    const alreadyChip = targets.every((bird) => isCatClass(bird.class))
      && detection.subjectKind === 'chip'
      && mainStatus === 'confirmed';
    if (alreadyChip) {
      summary.alreadyChip += 1;
      continue;
    }

    let mainTouched = false;
    for (const bird of targets) {
      if (bird.role === 'main' && mainStatus === 'confirmed' && !isCatClass(bird.class)) {
        summary.reopenedConfirmedPigeon += 1;
      }
      if (!isCatClass(bird.class) || bird.role === 'main') {
        setBirdClass(detection, { birdId: bird.bird_id, className: 'cat' });
      }
      if (bird.role === 'main') mainTouched = true;
    }
    if (!mainTouched) {
      const mainBird = birds.find((bird) => bird.role === 'main');
      if (mainBird) {
        setBirdClass(detection, { birdId: mainBird.bird_id, className: 'cat' });
        mainTouched = true;
      }
    }
    if (!mainTouched) {
      summary.noBird += 1;
      continue;
    }
    applyMainReview(detection, { status: null });
    await detection.save();
    summary.marked += 1;
  }

  console.log(JSON.stringify(summary));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
