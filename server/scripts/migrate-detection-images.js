/**
 * Move embedded detection JPEGs out of Mongo into data/detection-images/<id>/.
 * Usage: MONGODB_URI=... node scripts/migrate-detection-images.js
 * Does not print the URI.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const {
  persistDetectionImages,
  isInlineImage,
  storeRoot
} = require('../utils/detectionImageStore');

const FIELDS = [
  'image',
  'zoomed_image',
  'tapo_image',
  'tapo_zoomed_image',
  'raspberry_pi_image',
  'raspberry_pi_zoomed_image',
  'scanPhotos',
  'preShootPhotos'
];

function needsPersist(doc) {
  for (const field of FIELDS.slice(0, 6)) {
    if (isInlineImage(doc?.[field]?.url)) return true;
  }
  for (const field of ['scanPhotos', 'preShootPhotos']) {
    for (const photo of doc?.[field] || []) {
      if (isInlineImage(photo?.image?.url)) return true;
    }
  }
  return false;
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set');
    process.exit(1);
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  console.log('connected', mongoose.connection.host, mongoose.connection.name);
  console.log('store', storeRoot());

  const col = mongoose.connection.collection('detections');
  const cursor = col.find({}, { projection: Object.fromEntries([['_id', 1], ...FIELDS.map((f) => [f, 1])]) }).batchSize(4);

  let scanned = 0;
  let migrated = 0;
  let skipped = 0;
  let failed = 0;

  for await (const doc of cursor) {
    scanned += 1;
    if (!needsPersist(doc)) {
      skipped += 1;
      continue;
    }
    try {
      persistDetectionImages(doc);
      if (needsPersist(doc)) {
        failed += 1;
        console.error('still inline', String(doc._id));
        continue;
      }
      const $set = {};
      for (const field of FIELDS) {
        if (doc[field] !== undefined) $set[field] = doc[field];
      }
      await col.updateOne({ _id: doc._id }, { $set });
      migrated += 1;
    } catch (err) {
      failed += 1;
      console.error('failed', String(doc._id), err.message);
    }
    if (scanned % 200 === 0) {
      console.log(JSON.stringify({ scanned, migrated, skipped, failed }));
    }
  }

  console.log(JSON.stringify({ scanned, migrated, skipped, failed, done: true }));
  await mongoose.disconnect();
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
