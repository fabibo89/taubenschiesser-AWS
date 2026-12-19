const CAT_CLASSES = new Set(['cat', 'cats', 'katze']);
export const YOLO_CHIP_BATCH_RUN_ID = 'yolo26m-cloud';

export function isYoloChipBird(bird) {
  return bird?.origin_run_id === YOLO_CHIP_BATCH_RUN_ID;
}

export function isCatClass(className) {
  return CAT_CLASSES.has(String(className || '').toLowerCase());
}

export function normalizeReviewStatus(status) {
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

function classFromReviewStatus(status) {
  if (status === 'confirmed_chip' || status === 'no_chip') return 'cat';
  if (status === 'confirmed_pigeon' || status === 'no_pigeon' || status === 'too_far') return 'bird';
  if (status == null) return null;
  return null;
}

/** Doc-level status: only live Main mirrors pigeon verdicts — never YOLO chip doc on ESP Main. */
function docStatusForBird(bird, doc) {
  if (bird?.role !== 'main' || isYoloChipBird(bird)) return null;
  const st = doc?.classification_status;
  if (st == null || st === 'unclassified') return null;
  if (st === 'confirmed_chip' || st === 'no_chip') return null;
  return st;
}

export function birdReviewStatus(bird, doc) {
  if (bird?.review?.status != null && bird.review.status !== '') {
    return bird.review.status;
  }
  return docStatusForBird(bird, doc);
}

export function birdClassOf(bird, doc) {
  const reviewStatus = bird?.review?.status ?? docStatusForBird(bird, doc);
  const fromReview = classFromReviewStatus(reviewStatus);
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
  const det = (doc?.detections || []).find((entry) => entry && entry.bird_id === birdId);
  if (det?.class) return det.class;
  if (bird?.role === 'main' && doc?.target_bird?.class) return doc.target_bird.class;
  return 'bird';
}

export function docClassOf(doc) {
  if (doc?.subjectKind === 'chip') {
    const yolo = (doc?.birds || []).find((bird) => isYoloChipBird(bird));
    if (yolo) return birdClassOf(yolo, doc);
  }
  const main = (doc?.birds || []).find((bird) => bird && bird.role === 'main');
  if (main) return birdClassOf(main, doc);
  if (doc?.target_bird?.class) return doc.target_bird.class;
  const classes = (doc?.detections || []).map((det) => det?.class);
  if (classes.some((name) => isCatClass(name)) && !classes.some((name) => name && !isCatClass(name))) {
    return 'cat';
  }
  if (doc?.classification_status === 'confirmed_chip') return 'cat';
  return 'bird';
}

/** Review lane: pigeon (live) vs chip (YOLO cat candidate). */
export function birdTrackLabel(bird, doc) {
  if (isYoloChipBird(bird)) return 'Chip';
  const cls = birdClassOf(bird, doc);
  return isCatClass(cls) ? 'Chip' : 'Taube';
}

export function reviewLabel(status, className, tooFar) {
  if (status === 'confirmed_pigeon' && tooFar) return 'Taube · zu weit';
  if (status === 'confirmed_pigeon') return 'Taube';
  if (status === 'confirmed_chip') return 'Chip';
  if (status === 'no_pigeon') return 'Keine Taube';
  if (status === 'no_chip') return 'Kein Chip';
  const normalized = normalizeReviewStatus(status);
  const chip = isCatClass(className);
  if (normalized === 'confirmed' && tooFar && !chip) return 'Taube · zu weit';
  if (normalized === 'confirmed') return chip ? 'Chip' : 'Taube';
  if (normalized === 'rejected') return chip ? 'Kein Chip' : 'Keine Taube';
  return 'Offen';
}

/** Status chip in Erkennungen: e.g. „Chip · Offen“ / „Taube · Offen“. */
export function reviewLabelForBird(bird, doc, status, tooFar) {
  const className = birdClassOf(bird, doc);
  const base = reviewLabel(status, className, tooFar);
  if (base !== 'Offen') return base;
  return `${birdTrackLabel(bird, doc)} · Offen`;
}
