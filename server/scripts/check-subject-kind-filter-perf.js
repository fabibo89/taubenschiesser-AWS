/**
 * explain executionStats for chip list filter (no secrets printed).
 * Usage: MONGODB_URI=... node scripts/check-subject-kind-filter-perf.js
 */
const mongoose = require('mongoose');
const { applyListClassificationFilter } = require('../utils/reviewStatus');

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('MONGODB_URI required');
  process.exit(1);
}

function summarize(explain) {
  const ex = explain.executionStats || {};
  const stages = [];
  const walk = (s) => {
    if (!s) return;
    if (s.stage) stages.push(s.stage + (s.indexName ? ':' + s.indexName : ''));
    if (s.inputStage) walk(s.inputStage);
    if (s.inputStages) s.inputStages.forEach(walk);
  };
  walk(explain.queryPlanner?.winningPlan);
  return {
    stages,
    nReturned: ex.nReturned,
    executionTimeMillis: ex.executionTimeMillis,
    totalKeysExamined: ex.totalKeysExamined,
    totalDocsExamined: ex.totalDocsExamined
  };
}

(async () => {
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const col = mongoose.connection.collection('detections');
  const deviceCol = mongoose.connection.collection('devices');
  const deviceIds = (await deviceCol.find({}, { projection: { _id: 1 } }).toArray()).map((d) => d._id);

  const query = { device: { $in: deviceIds } };
  applyListClassificationFilter(query, 'confirmed_chip');

  const projection = {
    _id: 1,
    device: 1,
    processedAt: 1,
    classification_status: 1,
    subjectKind: 1,
    detections: 1,
    target_bird: 1,
    birds: 1
  };

  const findExplain = await col
    .find(query)
    .project(projection)
    .sort({ processedAt: -1 })
    .limit(20)
    .explain('executionStats');
  const countExplain = await col.find(query).explain('executionStats');

  console.log(JSON.stringify({
    query,
    find: summarize(findExplain),
    count: summarize(countExplain)
  }, null, 2));
  await mongoose.disconnect();
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});