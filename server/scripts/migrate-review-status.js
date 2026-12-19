/**
 * Map legacy review statuses onto confirmed/rejected.
 * The detection class says pigeon vs chip.
 * Usage: node scripts/migrate-review-status.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { isCatClass, normalizeReviewStatus, classFromLegacyStatus } = require('../utils/reviewStatus');

const MONGODB_URI = process.env.MONGODB_URI
  || 'mongodb://admin:password123@localhost:27017/taubenschiesser?authSource=admin';

function nextClass(status, currentClass) {
  if (status === 'confirmed_chip' || status === 'no_chip') return 'cat';
  if (status === 'confirmed_pigeon' || status === 'no_pigeon' || status === 'too_far') return 'bird';
  if (isCatClass(currentClass)) return 'cat';
  return currentClass || 'bird';
}

async function main() {
  console.log('connecting');
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  console.log('connected', mongoose.connection.host);
  const col = mongoose.connection.collection('detections');
  const cursor = col.find({}, {
    projection: {
      classification_status: 1,
      tooFar: 1,
      target_bird: 1,
      detections: 1,
      birds: 1,
      model_runs: 1
    }
  });

  let scanned = 0;
  let changed = 0;
  for await (const doc of cursor) {
    scanned += 1;
    const set = {};
    const birds = Array.isArray(doc.birds) ? doc.birds : [];
    let birdsChanged = false;
    const nextBirds = birds.map((bird) => {
      const status = bird?.review?.status;
      const normalized = normalizeReviewStatus(status);
      const cls = nextClass(status, bird.class || classFromDetection(doc, bird));
      const tooFar = bird.tooFar === true || status === 'too_far';
      if (bird.class === cls && bird.review?.status === normalized && bird.tooFar === tooFar) return bird;
      birdsChanged = true;
      return {
        ...bird,
        class: cls,
        tooFar: normalized === 'confirmed' && cls === 'bird' && tooFar,
        review: {
          ...(bird.review || {}),
          status: normalized
        }
      };
    });
    if (birdsChanged) set.birds = nextBirds;

    const main = nextBirds.find((bird) => bird.role === 'main');
    const legacy = doc.classification_status;
    const normalizedDoc = normalizeReviewStatus(legacy);
    if (legacy !== normalizedDoc && !(legacy == null && normalizedDoc == null)) {
      set.classification_status = normalizedDoc;
    } else if (legacy === 'unclassified') {
      set.classification_status = null;
    }
    if (legacy === 'too_far' || (main && main.tooFar)) set.tooFar = true;

    if (doc.target_bird) {
      const cls = nextClass(legacy, doc.target_bird.class);
      if (doc.target_bird.class !== cls) set['target_bird.class'] = cls;
    }

    const detections = Array.isArray(doc.detections) ? doc.detections : [];
    let detChanged = false;
    const nextDetections = detections.map((det) => {
      const bird = nextBirds.find((entry) => entry.bird_id && entry.bird_id === det.bird_id);
      const cls = bird?.class || (isCatClass(det.class) ? 'cat' : (det.class || 'bird'));
      if (det.class === cls) return det;
      detChanged = true;
      return { ...det, class: cls };
    });
    if (detChanged) set.detections = nextDetections;

    const runs = Array.isArray(doc.model_runs) ? doc.model_runs : [];
    let runsChanged = false;
    const nextRuns = runs.map((run) => {
      const boxes = Array.isArray(run.boxes) ? run.boxes : [];
      const nextBoxes = boxes.map((box) => {
        const status = box?.review?.status;
        const normalized = normalizeReviewStatus(status);
        const bird = nextBirds.find((entry) => entry.bird_id && entry.bird_id === box.bird_id);
        const cls = bird?.class || nextClass(status, box.class);
        if (box.class === cls && box.review?.status === normalized) return box;
        runsChanged = true;
        return {
          ...box,
          class: cls,
          review: box.review ? { ...box.review, status: normalized } : box.review
        };
      });
      return { ...run, boxes: nextBoxes };
    });
    if (runsChanged) set.model_runs = nextRuns;

    if (Object.keys(set).length) {
      await col.updateOne({ _id: doc._id }, { $set: set });
      changed += 1;
    }
    if (scanned % 500 === 0) console.log('progress', scanned, changed);
  }

  const leftover = await col.countDocuments({
    $or: [
      { classification_status: { $in: ['confirmed_pigeon', 'confirmed_chip', 'no_pigeon', 'too_far', 'unclassified'] } },
      { 'birds.review.status': { $in: ['confirmed_pigeon', 'confirmed_chip', 'no_pigeon', 'too_far'] } }
    ]
  });
  console.log(JSON.stringify({ host: mongoose.connection.host, scanned, changed, leftover }));
  await mongoose.disconnect();
}

function classFromDetection(doc, bird) {
  const det = (doc.detections || []).find((entry) => entry && entry.bird_id === bird.bird_id);
  if (det?.class) return det.class;
  if (bird.role === 'main' && doc.target_bird?.class) return doc.target_bird.class;
  return 'bird';
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
