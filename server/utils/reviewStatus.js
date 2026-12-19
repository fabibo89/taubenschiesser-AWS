/**
 * Review is confirmed / rejected / open.
 * The detection class says whether that review is about a pigeon or a chip.
 * Legacy statuses are accepted until migration rewrites them.
 */

const CAT_CLASSES = new Set(['cat', 'cats', 'katze']);
const YOLO_CHIP_BATCH_RUN_ID = 'yolo26m-cloud';

function isYoloChipBird(bird) {
  return bird?.origin_run_id === YOLO_CHIP_BATCH_RUN_ID;
}

function isCatClass(className) {
  return CAT_CLASSES.has(String(className || '').toLowerCase());
}

function reviewKind(className) {
  return isCatClass(className) ? 'chip' : 'pigeon';
}

function normalizeReviewStatus(status) {
  if (
    status === 'confirmed'
    || status === 'confirmed_pigeon'
    || status === 'confirmed_chip'
    || status === 'too_far'
  ) {
    return 'confirmed';
  }
  if (status === 'rejected' || status === 'no_pigeon' || status === 'no_chip') {
    return 'rejected';
  }
  return null;
}

function isConfirmedStatus(status) {
  return normalizeReviewStatus(status) === 'confirmed';
}

function isRejectedStatus(status) {
  return normalizeReviewStatus(status) === 'rejected';
}

function classFromLegacyStatus(status, fallbackClass) {
  if (status === 'confirmed_chip' || status === 'no_chip') return 'cat';
  if (status === 'confirmed_pigeon' || status === 'no_pigeon' || status === 'too_far') return 'bird';
  if (status == null) return fallbackClass ?? null;
  return fallbackClass || 'bird';
}

function docStatusForBird(bird, doc) {
  if (bird?.role !== 'main' || isYoloChipBird(bird)) return null;
  const st = doc?.classification_status;
  if (st == null || st === 'unclassified') return null;
  if (st === 'confirmed_chip' || st === 'no_chip') return null;
  return st;
}

function birdClassOf(bird, doc) {
  const reviewStatus = bird?.review?.status ?? docStatusForBird(bird, doc);
  const fromReview = classFromLegacyStatus(reviewStatus, undefined);
  if (fromReview != null) return fromReview;
  if (bird?.class) {
    if (
      bird.role === 'main'
      && !isYoloChipBird(bird)
      && doc?.detection_authority === 'esp'
      && isCatClass(bird.class)
      && bird.review?.status !== 'confirmed_chip'
      && bird.review?.status !== 'no_chip'
    ) {
      return 'bird';
    }
    return bird.class;
  }
  const birdId = bird?.bird_id;
  if (birdId && Array.isArray(doc?.detections)) {
    const det = doc.detections.find((entry) => entry && entry.bird_id === birdId);
    if (det?.class) return det.class;
  }
  if (birdId && Array.isArray(doc?.model_runs)) {
    for (const run of doc.model_runs) {
      const box = (run?.boxes || []).find((entry) => entry && entry.bird_id === birdId);
      if (box?.class) return box.class;
    }
  }
  if (bird?.role === 'main' && doc?.target_bird?.class) return doc.target_bird.class;
  return 'bird';
}

function docClassOf(doc) {
  if (doc?.subjectKind === 'chip') {
    const yolo = (doc?.birds || []).find((bird) => isYoloChipBird(bird));
    if (yolo) return birdClassOf(yolo, doc);
  }
  const main = (doc?.birds || []).find((bird) => bird && bird.role === 'main');
  if (main) return birdClassOf(main, doc);
  if (doc?.target_bird?.class) return doc.target_bird.class;
  return classFromLegacyStatus(doc?.classification_status, 'bird');
}

function isPigeonBird(bird, doc) {
  return !isCatClass(birdClassOf(bird, doc));
}

function isConfirmedPigeon(bird, doc) {
  if (!isConfirmedStatus(bird?.review?.status) || bird?.tooFar === true) return false;
  if (bird?.review?.status === 'confirmed_chip') return false;
  if (bird?.review?.status === 'confirmed_pigeon' || bird?.review?.status === 'too_far') return true;
  return isPigeonBird(bird, doc);
}

function isRejectedPigeon(bird, doc) {
  if (!isRejectedStatus(bird?.review?.status)) return false;
  if (bird?.review?.status === 'no_chip') return false;
  if (bird?.review?.status === 'no_pigeon') return true;
  return isPigeonBird(bird, doc);
}

function subjectKindOfDoc(doc) {
  return reviewKind(docClassOf(doc));
}

/** Mutates query for GET /detections (needs denormalized subjectKind on documents). */
function applyListClassificationFilter(query, classificationStatus) {
  if (!classificationStatus) return;
  const openStatus = {
    $or: [
      { classification_status: null },
      { classification_status: { $exists: false } },
      { classification_status: 'unclassified' }
    ]
  };
  switch (classificationStatus) {
    case 'unclassified':
      Object.assign(query, openStatus);
      break;
    case 'confirmed_pigeon':
      query.subjectKind = 'pigeon';
      query.classification_status = { $in: ['confirmed_pigeon', 'confirmed'] };
      break;
    case 'confirmed_chip':
      query.subjectKind = 'chip';
      query.classification_status = { $in: ['confirmed_chip', 'confirmed'] };
      break;
    case 'no_pigeon':
      query.subjectKind = 'pigeon';
      query.classification_status = { $in: ['no_pigeon', 'rejected'] };
      break;
    case 'no_chip':
      query.subjectKind = 'chip';
      query.classification_status = { $in: ['no_chip', 'rejected'] };
      break;
    default:
      query.classification_status = classificationStatus;
  }
}

module.exports = {
  isCatClass,
  isYoloChipBird,
  reviewKind,
  subjectKindOfDoc,
  applyListClassificationFilter,
  normalizeReviewStatus,
  isConfirmedStatus,
  isRejectedStatus,
  classFromLegacyStatus,
  birdClassOf,
  docClassOf,
  isPigeonBird,
  isConfirmedPigeon,
  isRejectedPigeon
};
