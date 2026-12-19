/**
 * Backfill subjectKind (pigeon|chip) from main bird / target class for fast list filters.
 * Usage: node scripts/migrate-subject-kind.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { subjectKindOfDoc } = require('../utils/reviewStatus');

const MONGODB_URI = process.env.MONGODB_URI
  || 'mongodb://admin:password123@localhost:27017/taubenschiesser?authSource=admin';

const CAT_CLASS = { $in: ['cat', 'cats', 'katze', 'Cat'] };
const CAT_DOC = {
  $or: [
    { 'target_bird.class': CAT_CLASS },
    { birds: { $elemMatch: { role: 'main', class: CAT_CLASS } } },
    { classification_status: { $in: ['confirmed_chip', 'no_chip'] } }
  ]
};

async function main() {
  console.log('connecting');
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  console.log('connected', mongoose.connection.host);
  const col = mongoose.connection.collection('detections');

  const missingBefore = await col.countDocuments({
    $or: [{ subjectKind: { $exists: false } }, { subjectKind: null }]
  });

  const pigeonBulk = await col.updateMany(
    {
      $and: [
        { $or: [{ subjectKind: { $exists: false } }, { subjectKind: null }] },
        { $nor: [CAT_DOC] }
      ]
    },
    { $set: { subjectKind: 'pigeon' } }
  );

  const chipBulk = await col.updateMany(CAT_DOC, { $set: { subjectKind: 'chip' } });

  let repaired = 0;
  const bulk = [];
  const cursor = col.find(
    { $or: [{ subjectKind: { $exists: false } }, { subjectKind: null }] },
    {
      projection: {
        subjectKind: 1,
        classification_status: 1,
        target_bird: 1,
        detections: 1,
        birds: 1,
        model_runs: 1
      }
    }
  );
  for await (const doc of cursor) {
    const next = subjectKindOfDoc(doc);
    repaired += 1;
    bulk.push({
      updateOne: {
        filter: { _id: doc._id },
        update: { $set: { subjectKind: next } }
      }
    });
    if (bulk.length >= 200) {
      await col.bulkWrite(bulk, { ordered: false });
      bulk.length = 0;
    }
  }
  if (bulk.length) await col.bulkWrite(bulk, { ordered: false });

  await col.createIndex({ device: 1, subjectKind: 1, classification_status: 1, processedAt: -1 });

  const stats = {
    missingBefore,
    pigeonBulk: pigeonBulk.modifiedCount,
    chipBulk: chipBulk.modifiedCount,
    repairedRemainder: repaired,
    missingAfter: await col.countDocuments({
      $or: [{ subjectKind: { $exists: false } }, { subjectKind: null }]
    }),
    pigeon: await col.countDocuments({ subjectKind: 'pigeon' }),
    chip: await col.countDocuments({ subjectKind: 'chip' }),
    confirmedChip: await col.countDocuments({
      subjectKind: 'chip',
      classification_status: { $in: ['confirmed', 'confirmed_chip'] }
    })
  };
  console.log(JSON.stringify(stats));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});