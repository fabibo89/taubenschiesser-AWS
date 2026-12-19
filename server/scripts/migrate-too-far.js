/**
 * too_far was a review status. It is now a boolean on a confirmed pigeon.
 * Usage: node scripts/migrate-too-far.js
 */
require('dotenv').config();
const mongoose = require('mongoose');

const MONGODB_URI = process.env.MONGODB_URI
  || 'mongodb://admin:password123@localhost:27017/taubenschiesser?authSource=admin';

async function main() {
  console.log('connecting');
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const host = mongoose.connection.host;
  console.log('connected', host);
  const col = mongoose.connection.collection('detections');

  const before = await col.countDocuments({
    $or: [
      { classification_status: 'too_far' },
      { 'birds.review.status': 'too_far' },
      { 'model_runs.boxes.review.status': 'too_far' }
    ]
  });

  console.log('counted', before);
  const docs = await col.updateMany(
    { classification_status: 'too_far' },
    { $set: { classification_status: 'confirmed_pigeon', tooFar: true } }
  );

  console.log('docs', docs.modifiedCount);
  const birds = await col.updateMany(
    { 'birds.review.status': 'too_far' },
    {
      $set: {
        'birds.$[bird].review.status': 'confirmed_pigeon',
        'birds.$[bird].tooFar': true
      }
    },
    { arrayFilters: [{ 'bird.review.status': 'too_far' }] }
  );

  console.log('birds', birds.modifiedCount);
  const boxes = await col.updateMany(
    { 'model_runs.boxes.review.status': 'too_far' },
    {
      $set: {
        'model_runs.$[].boxes.$[box].review.status': 'confirmed_pigeon',
        'model_runs.$[].boxes.$[box].tooFar': true
      }
    },
    { arrayFilters: [{ 'box.review.status': 'too_far' }] }
  );

  console.log('boxes', boxes.modifiedCount);
  const mainFlag = await col.updateMany(
    { birds: { $elemMatch: { role: 'main', tooFar: true, 'review.status': 'confirmed_pigeon' } } },
    { $set: { tooFar: true, classification_status: 'confirmed_pigeon' } }
  );

  const after = await col.countDocuments({
    $or: [
      { classification_status: 'too_far' },
      { 'birds.review.status': 'too_far' },
      { 'model_runs.boxes.review.status': 'too_far' }
    ]
  });

  console.log(JSON.stringify({
    host,
    before,
    docs: docs.modifiedCount,
    birds: birds.modifiedCount,
    boxes: boxes.modifiedCount,
    mainFlag: mainFlag.modifiedCount,
    after
  }));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
