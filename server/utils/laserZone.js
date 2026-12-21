/**
 * Shoot zone helpers – laser uses a free polygon on the full camera frame.
 */

const DEFAULT_POLYGON_POINTS = [
  { x: 0.25, y: 0.25 },
  { x: 0.75, y: 0.25 },
  { x: 0.75, y: 0.75 },
  { x: 0.25, y: 0.75 }
];

const MIN_POLYGON_POINTS = 3;
const MAX_POLYGON_POINTS = 24;

function clampPoint(point) {
  return {
    x: Math.max(0, Math.min(1, Number(point.x))),
    y: Math.max(0, Math.min(1, Number(point.y)))
  };
}

function clampPolygonPoints(points) {
  if (!Array.isArray(points) || points.length < MIN_POLYGON_POINTS) {
    return DEFAULT_POLYGON_POINTS.map((p) => ({ ...p }));
  }
  return points.slice(0, MAX_POLYGON_POINTS).map((p) => clampPoint(p));
}

function rectToPolygonPoints(x, y, width, height) {
  return clampPolygonPoints([
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height }
  ]);
}

function parseLaserEnabled(zone) {
  return typeof zone.laserEnabled === 'boolean'
    ? zone.laserEnabled
    : zone.enabled !== false;
}

function normalizeLaserZone(zone) {
  if (!zone || typeof zone !== 'object') return null;

  const laserEnabled = parseLaserEnabled(zone);
  let points = null;

  if (Array.isArray(zone.points) && zone.points.length >= MIN_POLYGON_POINTS) {
    const parsed = zone.points.map((p) => ({
      x: Number(p?.x),
      y: Number(p?.y)
    }));
    if (parsed.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) {
      points = clampPolygonPoints(parsed);
    }
  }

  if (!points) {
    const x = Number(zone.x);
    const y = Number(zone.y);
    const width = Number(zone.width);
    const height = Number(zone.height);
    if (![x, y, width, height].every(Number.isFinite)) return null;
    points = rectToPolygonPoints(
      Math.max(0, Math.min(1, x)),
      Math.max(0, Math.min(1, y)),
      Math.max(0.01, Math.min(1, width)),
      Math.max(0.01, Math.min(1, height))
    );
  }

  return {
    enabled: laserEnabled,
    laserEnabled,
    shape: 'polygon',
    points,
    matchMode: normalizeMatchMode(zone.matchMode)
  };
}

function normalizeMatchMode(value) {
  return value === 'box' ? 'box' : 'center';
}

function isLaserRestrictionActive(zone) {
  const normalized = normalizeLaserZone(zone);
  if (!normalized) return false;
  return normalized.laserEnabled;
}

function isPointInPolygon(normX, normY, points) {
  const polygon = clampPolygonPoints(points);
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersects = ((yi > normY) !== (yj > normY))
      && (normX < ((xj - xi) * (normY - yi)) / (yj - yi + 1e-7) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function bboxCenterToNormalized(bbox, zoomFactor, originalWidth, originalHeight) {
  if (!bbox || !originalWidth || !originalHeight) return null;
  const zoom = Math.max(1, Number(zoomFactor) || 1);
  const W = originalWidth;
  const H = originalHeight;
  const Wz = W / zoom;
  const Hz = H / zoom;
  const startX = (W - Wz) / 2;
  const startY = (H - Hz) / 2;

  const cx = startX + Number(bbox.x || 0) + Number(bbox.width || 0) / 2;
  const cy = startY + Number(bbox.y || 0) + Number(bbox.height || 0) / 2;

  return { x: cx / W, y: cy / H };
}

function bboxToNormalizedRect(bbox, zoomFactor, originalWidth, originalHeight) {
  if (!bbox || !originalWidth || !originalHeight) return null;
  const zoom = Math.max(1, Number(zoomFactor) || 1);
  const width = Number(originalWidth);
  const height = Number(originalHeight);
  const zoomWidth = width / zoom;
  const zoomHeight = height / zoom;
  const startX = (width - zoomWidth) / 2;
  const startY = (height - zoomHeight) / 2;
  const x1 = (startX + Number(bbox.x || 0)) / width;
  const y1 = (startY + Number(bbox.y || 0)) / height;
  const x2 = (startX + Number(bbox.x || 0) + Number(bbox.width || 0)) / width;
  const y2 = (startY + Number(bbox.y || 0) + Number(bbox.height || 0)) / height;
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  return {
    x1: Math.min(x1, x2),
    y1: Math.min(y1, y2),
    x2: Math.max(x1, x2),
    y2: Math.max(y1, y2)
  };
}

function segmentsIntersect(a, b, c, d) {
  const orient = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const onSegment = (p, q, r) => (
    Math.min(p.x, r.x) - 1e-9 <= q.x && q.x <= Math.max(p.x, r.x) + 1e-9
    && Math.min(p.y, r.y) - 1e-9 <= q.y && q.y <= Math.max(p.y, r.y) + 1e-9
  );
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (o1 === 0 && onSegment(a, c, b)) return true;
  if (o2 === 0 && onSegment(a, d, b)) return true;
  if (o3 === 0 && onSegment(c, a, d)) return true;
  if (o4 === 0 && onSegment(c, b, d)) return true;
  return (o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0);
}

function bboxTouchesPolygon(rect, points) {
  const polygon = clampPolygonPoints(points);
  const corners = [
    { x: rect.x1, y: rect.y1 },
    { x: rect.x2, y: rect.y1 },
    { x: rect.x2, y: rect.y2 },
    { x: rect.x1, y: rect.y2 }
  ];
  if (corners.some((corner) => isPointInPolygon(corner.x, corner.y, polygon))) return true;
  if (polygon.some((point) => (
    point.x >= rect.x1 && point.x <= rect.x2 && point.y >= rect.y1 && point.y <= rect.y2
  ))) return true;
  const edges = [
    [corners[0], corners[1]],
    [corners[1], corners[2]],
    [corners[2], corners[3]],
    [corners[3], corners[0]]
  ];
  for (let i = 0; i < polygon.length; i += 1) {
    const start = polygon[i];
    const end = polygon[(i + 1) % polygon.length];
    if (edges.some(([a, b]) => segmentsIntersect(a, b, start, end))) return true;
  }
  return false;
}

function isBirdInZone(targetBird, zone, zoomFactor, originalWidth, originalHeight) {
  const normalized = normalizeLaserZone(zone);
  if (!normalized) return false;

  const bbox = targetBird?.bbox;
  if (!bbox) return false;

  if (normalized.matchMode === 'box') {
    const rect = bboxToNormalizedRect(bbox, zoomFactor, originalWidth, originalHeight);
    return !!rect && bboxTouchesPolygon(rect, normalized.points);
  }

  const center = bboxCenterToNormalized(bbox, zoomFactor, originalWidth, originalHeight);
  if (!center) return false;

  return isPointInPolygon(center.x, center.y, normalized.points);
}

function getOriginalDimensions(imageInfo) {
  const origW = imageInfo?.original_size?.width || imageInfo?.originalSize?.width;
  const origH = imageInfo?.original_size?.height || imageInfo?.originalSize?.height;
  return { origW, origH };
}

function resolveShootUseLaser(taubenschiesser, routeCoordinate, targetBird, zoomFactor, imageInfo) {
  const globalLaser = taubenschiesser?.shootUseLaser !== false;
  if (!globalLaser) return false;

  const zone = normalizeLaserZone(routeCoordinate?.laserZone);
  if (!zone || !isLaserRestrictionActive(zone)) return false;

  const { origW, origH } = getOriginalDimensions(imageInfo);
  if (!origW || !origH) return false;

  return isBirdInZone(targetBird, zone, zoomFactor, origW, origH);
}

function parseActionFlag(zone, flagName) {
  if (typeof zone[flagName] === 'boolean') return zone[flagName];
  return zone.enabled !== false;
}

/** Same polygon shape as the laser zone, with a different enable flag. */
function normalizeActionZone(zone, flagName) {
  if (!zone || typeof zone !== 'object') return null;
  const enabled = parseActionFlag(zone, flagName);
  const asLaser = {
    ...zone,
    enabled,
    laserEnabled: enabled
  };
  const normalized = normalizeLaserZone(asLaser);
  if (!normalized) return null;
  return {
    enabled,
    [flagName]: enabled,
    shape: 'polygon',
    points: normalized.points,
    matchMode: normalized.matchMode
  };
}

function normalizeAudioZone(zone) {
  return normalizeActionZone(zone, 'audioEnabled');
}

function normalizeFlashZone(zone) {
  return normalizeActionZone(zone, 'flashEnabled');
}

function isAudioZoneActive(zone) {
  const normalized = normalizeAudioZone(zone);
  return !!(normalized && normalized.enabled);
}

function isFlashZoneActive(zone) {
  const normalized = normalizeFlashZone(zone);
  return !!(normalized && normalized.enabled);
}

function isBirdInActionZone(targetBird, zone, flagName, zoomFactor, imageInfo) {
  const normalized = normalizeActionZone(zone, flagName);
  if (!normalized || !normalized.enabled) return false;
  const { origW, origH } = getOriginalDimensions(imageInfo);
  if (!origW || !origH) return false;
  return isBirdInZone(targetBird, { ...normalized, laserEnabled: true, enabled: true }, zoomFactor, origW, origH);
}

function resolveShootUseAudio(taubenschiesser, routeCoordinate, targetBird, zoomFactor, imageInfo) {
  if (!taubenschiesser?.shootUseAudio) return false;
  if (!routeCoordinate || typeof routeCoordinate !== 'object') return false;

  if (isAudioZoneActive(routeCoordinate.audioZone)) {
    return isBirdInActionZone(targetBird, routeCoordinate.audioZone, 'audioEnabled', zoomFactor, imageInfo);
  }

  if (routeCoordinate.audioEnabled === true) return true;
  return routeCoordinate.laserZone?.audioEnabled === true;
}

function resolveShootUseFlash(taubenschiesser, routeCoordinate, targetBird, zoomFactor, imageInfo) {
  if (!taubenschiesser?.shootUseFlash) return false;
  if (!isFlashZoneActive(routeCoordinate?.flashZone)) return false;
  return isBirdInActionZone(targetBird, routeCoordinate.flashZone, 'flashEnabled', zoomFactor, imageInfo);
}

module.exports = {
  DEFAULT_POLYGON_POINTS,
  normalizeLaserZone,
  normalizeAudioZone,
  normalizeFlashZone,
  isLaserRestrictionActive,
  isAudioZoneActive,
  isFlashZoneActive,
  isPointInPolygon,
  bboxCenterToNormalized,
  isBirdInZone,
  resolveShootUseLaser,
  resolveShootUseAudio,
  resolveShootUseFlash
};
