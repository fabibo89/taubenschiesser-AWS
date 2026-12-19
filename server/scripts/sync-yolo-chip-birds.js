/**
 * Backfill: Master YOLO26m batch cat boxes → birds[] + chip review queue fields.
 * Run after import-yolo-cat-scan-runs.js (or re-run to refresh).
 *
 * Usage: node scripts/sync-yolo-chip-birds.js
 */
const { execSync } = require('child_process');
const mongoose = require('mongoose');
const Detection = require('../models/Detection');
const { attachYoloChipBirdLayer, YOLO_CHIP_BATCH_RUN_ID } = require('../utils/detectionBirds');

function apiMongoUri() {
  const listen = execSync('lsof -nP -iTCP:5001 -sTCP:LISTEN -t', { encoding: 'utf8' }).trim().split('\n')[0];
  if (!listen) throw new Error('API not listening on 5001');
  const ps = execSync(`ps eww -p ${listen}`, { encoding: 'utf8' });
  const match = ps.match(/MONGODB_URI=(\S+)/);
  if (!match) throw new Error('API mongo env missing');
  if (/localhost|127\.0\.0\.1/.test(match[1])) throw new Error('API mongo points at localhost');
  return match[1];
}

async function main() {
  const uri = apiMongoUri();
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  console.log('connected', mongoose.connection.host);

  const cursor = Detection.find({
    'model_runs.run_id': YOLO_CHIP_BATCH_RUN_ID
  })
    .cursor();

  let scanned = 0;
  let updated = 0;
  for await (const doc of cursor) {
    scanned += 1;
    const before = JSON.stringify({
      birds: (doc.birds || []).length,
      subjectKind: doc.subjectKind,
      classification_status: doc.classification_status
    });
    attachYoloChipBirdLayer(doc);
    const after = JSON.stringify({
      birds: (doc.birds || []).length,
      subjectKind: doc.subjectKind,
      classification_status: doc.classification_status
    });
    if (before !== after) {
      await doc.save();
      updated += 1;
    }
  }

  console.log(JSON.stringify({ scanned, updated }));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});