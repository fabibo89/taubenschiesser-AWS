import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Box,
  Typography,
  Card,
  CardContent,
  Grid,
  Chip,
  Button,
  FormControl,
  Select,
  MenuItem,
  ListItemIcon,
  ListItemText,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  IconButton,
  CircularProgress,
  Tooltip,
  Tabs,
  Tab,
  Paper
} from '@mui/material';
import {
  Close as CloseIcon,
  Favorite as FavoriteIcon,
  Cancel as CancelIcon,
  ArrowBack as ArrowBackIcon,
  ArrowForward as ArrowForwardIcon,
  WaterDrop as WaterDropIcon,
  GpsFixed as LaserIcon,
  VolumeUp as VolumeUpIcon,
  FlashOn as FlashIcon,
  Block as BlockIcon,
  OpenInFull as OpenInFullIcon
} from '@mui/icons-material';
import axios from 'axios';
import { toast } from 'react-toastify';
import { detectionModelChecks, detectionSourceLabels, formatProcessingSeconds, modelChipProps, shootWishLabel } from '../utils/detectionSources';
import {
  buildDetectionImageOptions,
  countModelTabImages,
  formatModelBoxLabel,
  espParallelBird,
  espdetShowsMislabeledCat,
  modelBoxChipParts,
  modelLayersForImage
} from '../utils/detectionModelFrames';
import {
  birdClassOf,
  birdReviewStatus,
  isCatClass,
  isYoloChipBird,
  normalizeReviewStatus,
  reviewLabelForBird
} from '../utils/reviewStatus';

/** Fullscreen-ish preview for detection images (data-URLs or http). */
function ImageLightbox({ open, url, title, onClose }) {
  return (
    <Dialog
      open={Boolean(open && url)}
      onClose={onClose}
      maxWidth={false}
      fullWidth
      // Must sit above DetectionDetailDialog (which uses modal+2)
      sx={{ zIndex: (theme) => theme.zIndex.modal + 20 }}
      PaperProps={{
        sx: {
          m: { xs: 1, sm: 2 },
          width: 'calc(100% - 16px)',
          maxWidth: '96vw',
          maxHeight: '96vh',
          bgcolor: '#111',
          color: '#fff'
        }
      }}
    >
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1, pr: 1 }}>
        <Typography variant="subtitle1" sx={{ flex: 1, minWidth: 0 }} noWrap>
          {title || 'Bild'}
        </Typography>
        <IconButton onClick={onClose} aria-label="Schließen" sx={{ color: '#fff' }}>
          <CloseIcon />
        </IconButton>
      </DialogTitle>
      <DialogContent
        sx={{
          p: { xs: 1, sm: 2 },
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'auto',
          bgcolor: '#000'
        }}
      >
        {url && (
          <Box
            component="img"
            src={url}
            alt={title || 'Bild'}
            sx={{
              display: 'block',
              maxWidth: '100%',
              maxHeight: 'calc(96vh - 96px)',
              width: 'auto',
              height: 'auto',
              objectFit: 'contain'
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Clickable image frame with expand affordance. */
function ExpandableImageFrame({
  src,
  alt,
  title,
  onOpen,
  sx,
  imgSx,
  children
}) {
  if (!src) return null;
  const open = () => {
    if (typeof onOpen === 'function') onOpen(src, title || alt || 'Bild');
  };
  return (
    <Box
      onClick={open}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      }}
      title="Klicken zum Vergrößern"
      sx={{
        position: 'relative',
        cursor: 'zoom-in',
        ...sx
      }}
    >
      <Box
        component="img"
        src={src}
        alt={alt || title || 'Bild'}
        sx={imgSx}
      />
      {children}
      <Tooltip title="Bild vergrößern">
        <IconButton
          size="small"
          onClick={(e) => {
            e.stopPropagation();
            open();
          }}
          sx={{
            position: 'absolute',
            top: 6,
            right: 6,
            bgcolor: 'rgba(0,0,0,0.55)',
            color: '#fff',
            '&:hover': { bgcolor: 'rgba(0,0,0,0.75)' },
            zIndex: 2
          }}
          aria-label="Bild vergrößern"
        >
          <OpenInFullIcon fontSize="small" />
        </IconButton>
      </Tooltip>
    </Box>
  );
}

export function DetectionSourceChips({ detection, size = 'small' }) {
  const labels = detectionSourceLabels(detection);
  if (!labels.length) {
    return (
      <Typography variant="caption" color="text.secondary">—</Typography>
    );
  }
  return (
    <Box display="inline-flex" flexWrap="wrap" gap={0.5} alignItems="center">
      {labels.map((item) => (
        <Tooltip key={item.key} title={item.title}>
          <Chip
            size={size}
            label={item.label}
            color={modelChipProps(item.kind).color}
            variant={modelChipProps(item.kind).variant}
          />
        </Tooltip>
      ))}
    </Box>
  );
}

export function hasFovCalibration(cal) {
  return !!(cal && (
    cal.at
    || cal.fovH != null
    || cal.fovV != null
    || cal.finalPose?.rotation != null
  ));
}

export function fovCalibrationChipProps(cal) {
  if (!hasFovCalibration(cal)) {
    return { label: '—', color: 'default', variant: 'outlined' };
  }
  if (cal.excluded) {
    return { label: 'ungültig', color: 'warning', variant: 'outlined' };
  }
  if (cal.manual || cal.method === 'manual' || cal.source === 'manual') {
    return { label: 'manuell', color: 'secondary', variant: 'filled' };
  }
  if (cal.source === 'post_shot') {
    return { label: 'nach Schuss', color: 'info', variant: 'outlined' };
  }
  if (cal.source === 'on_detection') {
    return { label: 'bei Erkennung', color: 'info', variant: 'outlined' };
  }
  if (cal.converged === false) {
    return { label: 'ja (offen)', color: 'warning', variant: 'filled' };
  }
  return { label: 'ja', color: 'success', variant: 'filled' };
}

function fmtPoseDeg(pose) {
  if (!pose || pose.rotation == null || pose.tilt == null) return null;
  return `R ${Number(pose.rotation).toFixed(0)}° / T ${Number(pose.tilt).toFixed(0)}°`;
}

function formatTimeDiffAtPosition(seconds, direction) {
  if (seconds < 60) {
    const text = `${seconds} Sek`;
    return direction === 'before' ? `Vor ${text} an dieser Position erkannt` : `${text} danach erkannt`;
  }
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  const text = secs > 0 ? `${minutes} Min ${secs} Sek` : `${minutes} Min`;
  return direction === 'before' ? `Vor ${text} an dieser Position erkannt` : `${text} danach erkannt`;
}

function resolveShootActive(detection) {
  const active = detection?.shootActive;
  if (active && typeof active === 'object') {
    return {
      water: active.water === true,
      laser: active.laser === true,
      audio: active.audio === true,
      flash: active.flash === true,
      known: true
    };
  }
  if (detection?.shotFired === true) {
    return { water: true, laser: false, audio: false, flash: false, known: true };
  }
  if (detection?.shotFired === false) {
    return { water: false, laser: false, audio: false, flash: false, known: true };
  }
  return { water: false, laser: false, audio: false, flash: false, known: false };
}

const SHOOT_ICON_COLOR = {
  water: '#0288d1',
  laser: '#2e7d32',
  audio: '#1565c0',
  flash: '#ef6c00'
};

/** Same glyphs and colors as the dashboard shoot icons. Only the means fired for this detection. */
export function ShootActiveIcons({ detection, size = 'small', sx }) {
  const flags = resolveShootActive(detection);
  if (!flags.known) {
    return (
      <Typography variant="caption" color="text.secondary" sx={sx}>—</Typography>
    );
  }

  const fontSize = size === 'small' ? 'small' : 'medium';
  const anyActive = flags.water || flags.laser || flags.audio || flags.flash;
  if (!anyActive) {
    return (
      <Box display="flex" alignItems="center" gap={0.25} sx={sx}>
        <Tooltip title="Kein Schuss">
          <BlockIcon fontSize={fontSize} color="disabled" />
        </Tooltip>
      </Box>
    );
  }

  const tankEmpty = flags.water && detection?.watertank === false;
  const waterTitle = tankEmpty
    ? 'Wasser geplant — Wassertank war leer'
    : detection?.watertank === true
      ? 'Wasser (Tank OK)'
      : 'Wasser';

  return (
    <Box display="flex" alignItems="center" gap={0.25} sx={sx}>
      {flags.water && (
        <Tooltip title={waterTitle}>
          <WaterDropIcon
            fontSize={fontSize}
            sx={{ color: tankEmpty ? 'error.main' : SHOOT_ICON_COLOR.water }}
          />
        </Tooltip>
      )}
      {flags.laser && (
        <Tooltip title="Laser">
          <LaserIcon fontSize={fontSize} sx={{ color: SHOOT_ICON_COLOR.laser }} />
        </Tooltip>
      )}
      {flags.audio && (
        <Tooltip title="Audio">
          <VolumeUpIcon fontSize={fontSize} sx={{ color: SHOOT_ICON_COLOR.audio }} />
        </Tooltip>
      )}
      {flags.flash && (
        <Tooltip title="Blitz">
          <FlashIcon fontSize={fontSize} sx={{ color: SHOOT_ICON_COLOR.flash }} />
        </Tooltip>
      )}
    </Box>
  );
}

function CompanionPhotoCard({ photo, titlePrefix, cardKey, onOpenImage }) {
  const src = photo?.image?.url;
  if (!src) return null;
  const titleParts = [
    titlePrefix,
    photo.cameraName || photo.cameraType,
    photo.role === 'master' ? 'Master' : photo.role === 'slave' ? 'Slave' : null
  ].filter(Boolean);
  const title = titleParts.join(' · ');
  return (
    <Card key={cardKey} sx={{ mb: 1.5 }}>
      <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
        <Typography variant="subtitle2" gutterBottom>
          {title}
        </Typography>
        <Box sx={{ display: 'flex', justifyContent: 'center' }}>
          <ExpandableImageFrame
            src={src}
            alt={photo.cameraName || titlePrefix || 'Foto'}
            title={title}
            onOpen={onOpenImage}
            sx={{
              border: '1px solid #e0e0e0',
              borderRadius: 1,
              overflow: 'hidden',
              backgroundColor: '#000',
              maxWidth: '100%',
              lineHeight: 0
            }}
            imgSx={{
              display: 'block',
              maxWidth: '100%',
              height: 'auto'
            }}
          />
        </Box>
        {(photo.pose?.rotation != null || photo.pose?.tilt != null) && (
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
            Pose: Rot {photo.pose?.rotation ?? '–'}° / Tilt {photo.pose?.tilt ?? '–'}°
          </Typography>
        )}
      </CardContent>
    </Card>
  );
}

const MODEL_RUN_BOX_COLORS = ['#2196f3', '#4caf50', '#ff9800', '#9c27b0', '#00bcd4', '#e91e63'];

/** Master/Slave scan + pre-shoot companions (mirrors Original as Master·Scan when needed). */
function buildCompanionPhotoGroups(detection) {
  const pre = Array.isArray(detection?.preShootPhotos) ? detection.preShootPhotos : [];
  const scan = Array.isArray(detection?.scanPhotos) ? detection.scanPhotos : [];
  const masterScanStored = scan.filter((p) => p?.role === 'master' && p?.image?.url);
  const masterPre = pre.filter((p) => p?.role === 'master' && p?.image?.url);
  const slavePhotos = [
    ...scan.filter((p) => p?.role !== 'master' && p?.image?.url).map((p) => ({ ...p, _kind: 'scan' })),
    ...pre.filter((p) => p?.role !== 'master' && p?.image?.url).map((p) => ({ ...p, _kind: 'pre' }))
  ];
  const masterPhotos = [
    ...masterScanStored.map((p) => ({ ...p, _kind: 'scan' })),
    ...masterPre.map((p) => ({ ...p, _kind: 'pre' }))
  ];
  const hasCompanions = slavePhotos.length > 0 || masterPre.length > 0 || masterScanStored.length > 0;
  if (hasCompanions && !masterScanStored.length && detection?.image?.url) {
    masterPhotos.unshift({
      _kind: 'scan',
      role: 'master',
      cameraName: detection.camera_source || 'Master',
      cameraType: detection.camera_source || 'master',
      image: { url: detection.image.url },
      pose: detection.camera_position
        ? {
            rotation: detection.camera_position.rotation,
            tilt: detection.camera_position.tilt
          }
        : undefined
    });
  }
  return { masterPhotos, slavePhotos };
}

const OVERVIEW_BOX = {
  confirmed: '#00e676',
  chip: '#0277bd',
  rejected: '#ff1744',
  tooFar: '#9c27b0',
  unknown: '#9e9e9e'
};

function reviewColor(status, tooFar, className) {
  if (tooFar) return OVERVIEW_BOX.tooFar;
  const normalized = normalizeReviewStatus(status);
  if (normalized === 'confirmed') return isCatClass(className) ? OVERVIEW_BOX.chip : OVERVIEW_BOX.confirmed;
  if (normalized === 'rejected') return OVERVIEW_BOX.rejected;
  return OVERVIEW_BOX.unknown;
}

/** Border style for Übersicht overlays: Main thicker; color by bird review / classification. */
function getOverviewDetectionBoxStyle(doc, det) {
  const mainBirdId =
    doc?.birds?.find((b) => b?.role === 'main')?.bird_id
    || doc?.target_bird?.bird_id
    || null;
  const isMain = Boolean(
    det?.is_target_bird
    || (mainBirdId && det?.bird_id && det.bird_id === mainBirdId)
  );

  let reviewStatus = null;
  let tooFar = false;
  let className = det?.class || 'bird';
  if (det?.bird_id && Array.isArray(doc?.birds)) {
    const bird = doc.birds.find((b) => b && b.bird_id === det.bird_id);
    reviewStatus = bird?.review?.status || null;
    tooFar = bird?.tooFar === true;
    className = birdClassOf(bird, doc);
  }
  if (!normalizeReviewStatus(reviewStatus) && isMain) {
    reviewStatus = doc?.classification_status || reviewStatus;
    tooFar = doc?.tooFar === true;
  }

  const color = reviewColor(reviewStatus, tooFar, className);

  return {
    border: `${isMain ? 4 : 2}px solid ${color}`,
    pointerEvents: 'none',
    boxSizing: 'border-box'
  };
}

function birdBoxForOverlay(bird, detection) {
  if (bird?.bbox && bird.bbox.x != null) return bird.bbox;
  const det = (detection?.detections || []).find((d) => d && d.bird_id && d.bird_id === bird?.bird_id);
  if (det?.bbox && det.bbox.x != null) return det.bbox;
  return null;
}

function birdOverlayPercents(bbox, detection) {
  if (!bbox || !detection?.image_info?.original_size) return null;
  const imgWidth = detection.image_info.original_size.width || 1;
  const imgHeight = detection.image_info.original_size.height || 1;
  let adjX = bbox.x;
  let adjY = bbox.y;
  if (detection.zoomed_image?.url && detection.image_info?.zoomed_size) {
    const zoomWidth = detection.image_info.zoomed_size.width || imgWidth;
    const zoomHeight = detection.image_info.zoomed_size.height || imgHeight;
    adjX = (imgWidth - zoomWidth) / 2 + bbox.x;
    adjY = (imgHeight - zoomHeight) / 2 + bbox.y;
  }
  return {
    left: (adjX / imgWidth) * 100,
    top: (adjY / imgHeight) * 100,
    width: ((bbox.width || 0) / imgWidth) * 100,
    height: ((bbox.height || 0) / imgHeight) * 100
  };
}

function BirdsReviewPanel({ detection, onUpdated, savingBirdId, setSavingBirdId, onOpenImage }) {
  const birds = Array.isArray(detection?.birds) ? detection.birds.filter(Boolean) : [];
  const sorted = [...birds].sort((a, b) => {
    if (a.role === 'main' && b.role !== 'main') return -1;
    if (b.role === 'main' && a.role !== 'main') return 1;
    return String(a.bird_id || '').localeCompare(String(b.bird_id || ''));
  });

  const setStatus = async (birdId, status, tooFar = false) => {
    if (!detection?._id || !birdId) return;
    setSavingBirdId(birdId);
    try {
      const response = await axios.patch(`/api/cv/detections/${detection._id}/bird-review`, {
        birdId,
        status,
        tooFar: status === 'confirmed_pigeon' && tooFar === true
      });
      if (response.data?.detection) onUpdated(response.data.detection);
      const toastByStatus = {
        confirmed_pigeon: tooFar ? 'Taube bestätigt (zu weit)' : 'Taube bestätigt',
        confirmed_chip: 'Chip bestätigt',
        rejected: 'Abgelehnt'
      };
      if (status == null) toast.info('Review zurückgesetzt');
      else if (toastByStatus[status]) toast.success(toastByStatus[status]);
      else toast.success('Gespeichert');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Speichern fehlgeschlagen');
    } finally {
      setSavingBirdId(null);
    }
  };

  if (!sorted.length) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
        Noch keine Vogel-Einträge. Nach dem ersten Speichern (oder Tinder) erscheinen Main/Side hier.
      </Typography>
    );
  }

  const imgUrl = detection?.image?.url;
  const hasSize = Boolean(detection?.image_info?.original_size);

  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Nummern auf dem Foto entsprechen der Tabelle. Abgelehnte Nebentauben bleiben in der Liste —
        sie fallen nicht aus den Vögeln raus.
      </Typography>

      {imgUrl && (
        <ExpandableImageFrame
          src={imgUrl}
          alt="Vögel"
          title="Vögel"
          onOpen={onOpenImage}
          sx={{
            display: 'inline-block',
            maxWidth: '100%',
            mb: 2.5,
            border: '1px solid #e0e0e0',
            borderRadius: 1,
            overflow: 'hidden',
            backgroundColor: '#000',
            lineHeight: 0
          }}
          imgSx={{ display: 'block', maxWidth: '100%', height: 'auto' }}
        >
          {hasSize && sorted.map((bird, index) => {
            const n = index + 1;
            const bbox = birdBoxForOverlay(bird, detection);
            const pct = birdOverlayPercents(bbox, detection);
            if (!pct) return null;
            const status = birdReviewStatus(bird, detection);
            const tooFar = bird.tooFar === true;
            const className = birdClassOf(bird, detection);
            const isMain = bird.role === 'main';
            const color = reviewColor(status, tooFar, className);
            return (
              <Box
                key={`bird-overlay-${bird.bird_id}`}
                sx={{
                  position: 'absolute',
                  left: `${pct.left}%`,
                  top: `${pct.top}%`,
                  width: `${pct.width}%`,
                  height: `${pct.height}%`,
                  border: `${isMain ? 4 : 2}px solid ${color}`,
                  pointerEvents: 'none',
                  boxSizing: 'border-box'
                }}
              >
                <Box
                  sx={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    transform: 'translate(-15%, -15%)',
                    minWidth: 22,
                    height: 22,
                    px: 0.5,
                    borderRadius: '50%',
                    bgcolor: color,
                    color: '#fff',
                    fontSize: 12,
                    fontWeight: 700,
                    lineHeight: '22px',
                    textAlign: 'center',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.45)'
                  }}
                >
                  {n}
                </Box>
              </Box>
            );
          })}
        </ExpandableImageFrame>
      )}

      <Grid container spacing={2}>
        {sorted.map((bird, index) => {
          const n = index + 1;
          const status = birdReviewStatus(bird, detection);
          const tooFar = bird.tooFar === true;
          const className = birdClassOf(bird, detection);
          const normalized = normalizeReviewStatus(status);
          const isMain = bird.role === 'main';
          const confirmedPigeon = status === 'confirmed_pigeon' || (status === 'confirmed' && !isCatClass(className));
          const confirmedChip = status === 'confirmed_chip';
          const rejected =
            status === 'no_pigeon' || status === 'no_chip' || status === 'rejected';
          const busy = savingBirdId === bird.bird_id;
          const color = reviewColor(status, tooFar, className);
          return (
            <Grid item xs={12} md={6} key={bird.bird_id}>
              <Paper variant="outlined" sx={{ p: 2, borderColor: color, borderWidth: isMain ? 2 : 1 }}>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', mb: 1.5 }}>
                  <Box
                    sx={{
                      minWidth: 28,
                      height: 28,
                      borderRadius: '50%',
                      bgcolor: color,
                      color: '#fff',
                      fontSize: 14,
                      fontWeight: 700,
                      lineHeight: '28px',
                      textAlign: 'center',
                      flexShrink: 0
                    }}
                  >
                    {n}
                  </Box>
                  <Chip
                    size="small"
                    label={isMain ? 'Main' : 'Side'}
                    color={isMain ? 'primary' : 'default'}
                    variant={isMain ? 'filled' : 'outlined'}
                  />
                  <Typography variant="body2" color="text.secondary">
                    {bird.bird_id}
                    {isYoloChipBird(bird) && (
                      <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 0.75 }}>
                        · YOLO26m
                      </Typography>
                    )}
                  </Typography>
                  <Chip
                    size="small"
                    label={reviewLabelForBird(bird, detection, status, tooFar)}
                    sx={{
                      bgcolor: tooFar
                        ? 'rgba(156,39,176,0.12)'
                        : confirmedPigeon && !tooFar
                          ? 'rgba(0,230,118,0.15)'
                          : confirmedChip
                            ? 'rgba(2,119,189,0.15)'
                            : normalized === 'rejected' || rejected
                              ? 'rgba(255,23,68,0.12)'
                              : undefined,
                      borderColor: color
                    }}
                    variant="outlined"
                  />
                </Box>
                {bird.bbox && (
                  <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
                    BBox {Math.round(bird.bbox.x)},{Math.round(bird.bbox.y)} · {Math.round(bird.bbox.width)}×{Math.round(bird.bbox.height)}
                  </Typography>
                )}
                {!isYoloChipBird(bird) && (() => {
                  let yoloConf = bird.yoloCatConfidence;
                  if (yoloConf == null && detection?.model_runs) {
                    const run = detection.model_runs.find((r) => r && r.run_id === 'yolo26m-cloud');
                    const box = (run?.boxes || []).find(
                      (b) => b && b.bird_id === bird.bird_id && isCatClass(b.class)
                    );
                    if (box) yoloConf = box.confidence;
                  }
                  const pct = Number(yoloConf);
                  if (!Number.isFinite(pct)) return null;
                  const display = pct <= 1 ? (pct * 100).toFixed(1) : pct.toFixed(1);
                  return (
                    <Typography variant="caption" color="info.main" display="block" sx={{ mb: 1 }}>
                      YOLO26m an gleicher Stelle: cat {display}% (Tab Modelle)
                    </Typography>
                  );
                })()}
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                  <Button
                    size="small"
                    variant={confirmedPigeon && !tooFar ? 'contained' : 'outlined'}
                    color="success"
                    disabled={busy}
                    startIcon={<FavoriteIcon />}
                    onClick={() => setStatus(bird.bird_id, 'confirmed_pigeon')}
                  >
                    Taube
                  </Button>
                  <Button
                    size="small"
                    variant={confirmedChip ? 'contained' : 'outlined'}
                    color="info"
                    disabled={busy}
                    startIcon={<FavoriteIcon />}
                    onClick={() => setStatus(bird.bird_id, 'confirmed_chip')}
                  >
                    Chip
                  </Button>
                  <Button
                    size="small"
                    variant={rejected ? 'contained' : 'outlined'}
                    color="error"
                    disabled={busy}
                    startIcon={<CancelIcon />}
                    onClick={() => setStatus(bird.bird_id, 'rejected')}
                  >
                    Ablehnen
                  </Button>
                  <Button
                    size="small"
                    variant={normalized == null ? 'contained' : 'outlined'}
                    disabled={busy}
                    onClick={() => setStatus(bird.bird_id, null)}
                  >
                    Offen
                  </Button>
                  {busy && <CircularProgress size={20} sx={{ ml: 1 }} />}
                </Box>
              </Paper>
            </Grid>
          );
        })}
      </Grid>
    </Box>
  );
}

/** Übersicht: bei ESP-Live Vogel statt irreführendem cat in detections[]. */
function overviewObjectChips(doc, det) {
  const storedClass = det?.class || 'bird';
  const confNum = Number(det?.confidence);
  const storedPct = Number.isFinite(confNum) ? (confNum <= 1 ? confNum * 100 : confNum) : null;
  const authority = doc?.detection_authority;
  const esp = espParallelBird(doc);
  if (
    authority === 'esp'
    && esp
    && String(esp.class || '').toLowerCase() === 'bird'
    && isCatClass(storedClass)
  ) {
    const ec = Number(esp.confidence);
    const espPct = Number.isFinite(ec) ? (ec <= 1 ? ec * 100 : ec) : storedPct;
    return {
      classLabel: 'bird',
      confLabel: espPct != null ? `${espPct.toFixed(1)}%` : '—',
      targetLabel: 'Ziel'
    };
  }
  return {
    classLabel: storedClass,
    confLabel: storedPct != null ? `${storedPct.toFixed(1)}%` : '—',
    targetLabel: isCatClass(storedClass) ? 'Ziel (Chip)' : 'Zielvogel'
  };
}

/** YOLO chip birds live in birds[], not detections[] — still show on Übersicht. */
function overviewYoloChipBirds(doc) {
  return (doc?.birds || []).filter((bird) => bird && bird.bbox && isYoloChipBird(bird));
}

function overviewBirdObjectChips(bird) {
  const conf = Number(bird?.confidence);
  const pct = Number.isFinite(conf) ? (conf <= 1 ? conf * 100 : conf) : null;
  return {
    classLabel: 'cat',
    confLabel: pct != null ? `${pct.toFixed(1)}%` : '—',
    targetLabel: 'YOLO26m Chip'
  };
}

function overviewBirdBboxOnOriginal(bird, doc) {
  const pct = birdOverlayPercents(bird.bbox, doc);
  if (!pct) return null;
  return pct;
}

function overviewBirdBboxOnZoomed(bird, doc) {
  const bbox = bird.bbox;
  if (!bbox || !doc?.image_info?.zoomed_size) return null;
  const imgWidth = doc.image_info.zoomed_size.width || 1;
  const imgHeight = doc.image_info.zoomed_size.height || 1;
  return {
    left: ((bbox.x || 0) / imgWidth) * 100,
    top: ((bbox.y || 0) / imgHeight) * 100,
    width: ((bbox.width || 0) / imgWidth) * 100,
    height: ((bbox.height || 0) / imgHeight) * 100
  };
}

/** Modelle tab: pick a still, then see every model pass on that frame. */
function ModelsTabPanel({ detection, onOpenImage }) {
  const imageOptions = useMemo(() => buildDetectionImageOptions(detection), [detection]);
  const [imageKey, setImageKey] = useState('');

  useEffect(() => {
    if (!imageOptions.length) {
      setImageKey('');
      return;
    }
    const preferred =
      imageOptions.find((o) => o.inferenceFrame)
      || imageOptions.find((o) => modelLayersForImage(detection, o.key, o.size).length)
      || imageOptions[0];
    setImageKey(preferred.key);
  }, [detection?._id, imageOptions, detection]);

  const selected = imageOptions.find((o) => o.key === imageKey) || imageOptions[0];
  const layers = useMemo(
    () => (selected ? modelLayersForImage(detection, selected.key, selected.size) : []),
    [detection, selected]
  );

  const mainBirdId =
    detection?.birds?.find((b) => b?.role === 'main')?.bird_id
    || detection?.target_bird?.bird_id
    || null;
  const isMainBox = (box) => {
    if (mainBirdId && box?.bird_id && box.bird_id === mainBirdId) return true;
    return Boolean(box?.is_target_bird);
  };

  if (!imageOptions.length) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
        Keine Bilder für diese Erkennung.
      </Typography>
    );
  }

  const imgW = selected?.size?.width || 1;
  const imgH = selected?.size?.height || 1;

  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        Bild wählen — darunter alle gespeicherten Modell-Läufe auf genau diesem Still (Live, P4 parallel, Replay, Scan-YOLO).
      </Typography>
      <FormControl fullWidth size="small" sx={{ mb: 2 }}>
        <Select
          value={selected?.key || ''}
          onChange={(e) => setImageKey(e.target.value)}
          displayEmpty
        >
          {imageOptions.map((opt) => {
            const layerCount = modelLayersForImage(detection, opt.key, opt.size).length;
            return (
              <MenuItem key={opt.key} value={opt.key}>
                {opt.label}
                {layerCount > 0 ? ` · ${layerCount} Modell(e)` : ' · (kein Modell gespeichert)'}
              </MenuItem>
            );
          })}
        </Select>
      </FormControl>

      {selected?.src && (
        <ExpandableImageFrame
          src={selected.src}
          alt={selected.label}
          title={selected.label}
          onOpen={onOpenImage}
          sx={{
            display: 'inline-block',
            maxWidth: '50%',
            border: '1px solid #e0e0e0',
            borderRadius: 1,
            overflow: 'hidden',
            backgroundColor: '#000',
            lineHeight: 0,
            mb: 2
          }}
          imgSx={{ display: 'block', maxWidth: '100%', width: '100%', height: 'auto' }}
        >
          {selected.size && layers.map((layer, layerIdx) => {
            const color = MODEL_RUN_BOX_COLORS[layerIdx % MODEL_RUN_BOX_COLORS.length];
            return layer.boxes.map((box, boxIdx) => {
              const b = box?.bbox;
              if (!b || b.x == null || b.y == null) return null;
              const main = isMainBox(box);
              const boxColor = main ? '#00e676' : color;
              return (
                <Box
                  key={`${layer.layerId}-${boxIdx}`}
                  sx={{
                    position: 'absolute',
                    left: `${(b.x / imgW) * 100}%`,
                    top: `${(b.y / imgH) * 100}%`,
                    width: `${((b.width || 0) / imgW) * 100}%`,
                    height: `${((b.height || 0) / imgH) * 100}%`,
                    border: `${main ? 3 : 2}px solid ${boxColor}`,
                    pointerEvents: 'none',
                    boxSizing: 'border-box'
                  }}
                  title={`${layer.modelName}: ${formatModelBoxLabel(layer, box, detection)}`}
                />
              );
            });
          })}
        </ExpandableImageFrame>
      )}

      {layers.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Für dieses Bild sind keine Modell-Ergebnisse in der Datenbank (z. B. Scan-Still ohne YOLO, oder Vor-Schuss-Foto).
          Offline-Batch-Katzen (YOLO26m) erscheinen als Lauf „yolo26m-cloud“, sofern importiert.
        </Typography>
      ) : (
        layers.map((layer, layerIdx) => {
          const color = MODEL_RUN_BOX_COLORS[layerIdx % MODEL_RUN_BOX_COLORS.length];
          return (
            <Card key={layer.layerId} sx={{ mb: 1.5 }} variant="outlined">
              <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, mb: 1 }}>
                  <Box
                    sx={{
                      width: 14,
                      height: 14,
                      borderRadius: 0.5,
                      bgcolor: color,
                      border: '1px solid rgba(0,0,0,0.2)'
                    }}
                  />
                  <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                    {layer.modelName}
                  </Typography>
                  <Chip size="small" label={layer.role} variant="outlined" />
                  {layer.kind && (
                    <Chip size="small" label={layer.kind} />
                  )}
                  {formatProcessingSeconds(layer.processingTime) && (
                    <Chip size="small" variant="outlined" label={formatProcessingSeconds(layer.processingTime)} />
                  )}
                </Box>
                {layer.error && (
                  <Typography variant="body2" color="error" sx={{ mb: 1 }}>
                    {layer.error}
                  </Typography>
                )}
                {layer.boxes.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    Keine Boxen.
                  </Typography>
                ) : (
                  <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, alignItems: 'flex-start' }}>
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, alignItems: 'center' }}>
                      {layer.boxes.map((box, boxIdx) => {
                        const parts = modelBoxChipParts(layer, box, detection);
                        return (
                          <Chip
                            key={`${layer.layerId}-c-${boxIdx}`}
                            size="small"
                            variant="outlined"
                            sx={{ borderColor: color }}
                            label={box.reaction === 'save_and_shoot' && shootWishLabel(box.shoot)
                              ? `${parts.single} · schießen ${shootWishLabel(box.shoot)}`
                              : (box.reaction === 'save' ? `${parts.single} · speichern` : parts.single)}
                          />
                        );
                      })}
                    </Box>
                    {layer.boxes.some((box) => espdetShowsMislabeledCat(layer, box, detection)) && (
                      <Typography variant="caption" color="text.secondary" display="block">
                        P4 meldet nur Vogel; „cat“ in der DB kommt von YOLO-Markierung — kein Chip-Urteil.
                      </Typography>
                    )}
                  </Box>
                )}
              </CardContent>
            </Card>
          );
        })
      )}
    </Box>
  );
}

/**
 * Detail dialog „Erkennungs-Bilder“ (Übersicht / Erkennungen / Kameras / Modelle).
 * Loads the full detection via GET /api/cv/detections/:id.
 */
function DetectionDetailDialog({ open, detectionId, neighborIds, onClose, onDeleted, onUpdated }) {
  // Prev/next navigation overrides detectionId only for the id it was started from.
  const [navState, setNavState] = useState({ forId: null, id: null });
  const [selectedDetection, setSelectedDetection] = useState(null);
  const [selectedDetectionLoading, setSelectedDetectionLoading] = useState(false);
  const [detailTab, setDetailTab] = useState(0);
  const [birdReviewSavingId, setBirdReviewSavingId] = useState(null);
  const [deviceRouteCoordinates, setDeviceRouteCoordinates] = useState([]);
  const [cameraPositionSaving, setCameraPositionSaving] = useState(false);
  const [nearestAtPosition, setNearestAtPosition] = useState({ before: null, after: null });
  const [lightbox, setLightbox] = useState({ open: false, url: null, title: '' });

  const selectedRef = useRef(null);
  selectedRef.current = selectedDetection;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const openImageLightbox = useCallback((url, title) => {
    if (!url) return;
    setLightbox({ open: true, url, title: title || 'Bild' });
  }, []);

  const closeImageLightbox = useCallback(() => {
    setLightbox({ open: false, url: null, title: '' });
  }, []);

  const idKey = detectionId == null || detectionId === '' ? null : String(detectionId);
  const currentId = navState.forId === idKey && navState.id ? navState.id : idKey;
  const ids = useMemo(
    () => (Array.isArray(neighborIds) ? neighborIds.filter((v) => v != null).map(String) : []),
    [neighborIds]
  );
  const currentIndex = currentId ? ids.indexOf(currentId) : -1;

  // Reset on open / close / different detection
  useEffect(() => {
    setNavState({ forId: null, id: null });
    setDetailTab(0);
    if (!open) {
      setSelectedDetection(null);
      setSelectedDetectionLoading(false);
      setDeviceRouteCoordinates([]);
      setNearestAtPosition({ before: null, after: null });
      setBirdReviewSavingId(null);
      setLightbox({ open: false, url: null, title: '' });
    }
  }, [open, idKey]);

  // Load full detection
  useEffect(() => {
    if (!open || !currentId) return undefined;
    let cancelled = false;
    setSelectedDetectionLoading(true);
    axios
      .get(`/api/cv/detections/${currentId}`)
      .then((response) => {
        if (!cancelled) setSelectedDetection(response.data);
      })
      .catch((error) => {
        if (cancelled) return;
        console.error('Error fetching detection detail:', error);
        toast.error('Fehler beim Laden der Erkennung');
        if (selectedRef.current?._id) {
          // Paging failed: stay on the detection that is still shown
          setNavState({ forId: idKey, id: String(selectedRef.current._id) });
        } else {
          onCloseRef.current?.();
        }
      })
      .finally(() => {
        if (!cancelled) setSelectedDetectionLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentId]);

  useEffect(() => {
    if (!selectedDetection?.device?._id) {
      setDeviceRouteCoordinates([]);
      return undefined;
    }
    let cancelled = false;
    axios.get(`/api/devices/${selectedDetection.device._id}`)
      .then((res) => {
        if (!cancelled) {
          const coords = res.data?.actions?.route?.coordinates || [];
          setDeviceRouteCoordinates(Array.isArray(coords) ? coords : []);
        }
      })
      .catch(() => {
        if (!cancelled) setDeviceRouteCoordinates([]);
      });
    return () => { cancelled = true; };
  }, [selectedDetection?.device?._id]);

  // Nearest detection at same position (before/after) for "X min davor/danach"
  useEffect(() => {
    if (!selectedDetection) {
      setNearestAtPosition({ before: null, after: null });
      return undefined;
    }
    const d = selectedDetection;
    const deviceId = d.device?._id ?? d.device;
    const pos = d.camera_position;
    if (!deviceId || pos?.rotation == null || pos?.tilt == null || !d.processedAt) {
      setNearestAtPosition({ before: null, after: null });
      return undefined;
    }
    let cancelled = false;
    const processedAt = typeof d.processedAt === 'string' ? d.processedAt : d.processedAt?.toISO?.() ?? new Date(d.processedAt).toISOString();
    axios.get('/api/cv/detections/nearest-at-position', {
      params: { deviceId: String(deviceId), rotation: pos.rotation, tilt: pos.tilt, processedAt }
    })
      .then((res) => {
        if (!cancelled) setNearestAtPosition({ before: res.data.before || null, after: res.data.after || null });
      })
      .catch(() => {
        if (!cancelled) setNearestAtPosition({ before: null, after: null });
      });
    return () => { cancelled = true; };
  }, [selectedDetection]);

  const handleBirdReviewUpdated = (next) => {
    setSelectedDetection(next);
    onUpdated?.(next);
  };

  const handleCameraPositionChange = async (e) => {
    const value = e.target.value;
    if (value === '' || value === 'current' || !selectedDetection?._id) return;
    const index = Number(value);
    const coord = deviceRouteCoordinates[index];
    if (!coord || (coord.rotation === undefined && coord.tilt === undefined)) return;
    const rotation = coord.rotation ?? selectedDetection.camera_position?.rotation ?? 0;
    const tilt = coord.tilt ?? selectedDetection.camera_position?.tilt ?? 0;
    setCameraPositionSaving(true);
    try {
      const response = await axios.patch(`/api/cv/detections/${selectedDetection._id}`, {
        camera_position: { rotation, tilt }
      });
      const next = { ...selectedDetection, camera_position: response.data.camera_position };
      setSelectedDetection(next);
      onUpdated?.(next);
      toast.success('Kamera-Position aktualisiert');
    } catch (err) {
      toast.error('Fehler beim Speichern der Kamera-Position');
    } finally {
      setCameraPositionSaving(false);
    }
  };

  const goToIndex = useCallback((index) => {
    if (index < 0 || index >= ids.length) return;
    setNavState({ forId: idKey, id: ids[index] });
  }, [ids, idKey]);

  const handlePreviousDetection = useCallback(() => {
    if (!selectedDetection || selectedDetectionLoading || currentIndex <= 0) return;
    goToIndex(currentIndex - 1);
  }, [selectedDetection, selectedDetectionLoading, currentIndex, goToIndex]);

  const handleNextDetection = useCallback(() => {
    if (!selectedDetection || selectedDetectionLoading) return;
    if (currentIndex >= 0 && currentIndex < ids.length - 1) {
      goToIndex(currentIndex + 1);
    }
  }, [selectedDetection, selectedDetectionLoading, currentIndex, ids.length, goToIndex]);

  useEffect(() => {
    if (!open) return undefined;

    const onKeyDown = (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePreviousDetection();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleNextDetection();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, handlePreviousDetection, handleNextDetection]);

  const handleDeleteDetection = async () => {
    if (!selectedDetection?._id) return;
    const confirmDelete = window.confirm('Erkennung und zugehörige Bilder wirklich löschen?');
    if (!confirmDelete) return;

    const id = selectedDetection._id;
    try {
      await axios.delete(`/api/cv/detections/${id}`);
      onDeleted?.(id);
      onClose?.();
    } catch (error) {
      console.error('Error deleting detection:', error);
      toast.error('Fehler beim Löschen der Erkennung');
    }
  };

  return (
    <>
    <Dialog
      open={Boolean(open)}
      onClose={onClose}
      maxWidth="lg"
      fullWidth
      sx={{ zIndex: (theme) => theme.zIndex.modal + 2 }}
    >
      <DialogTitle>
        <Box>
          <Box display="flex" justifyContent="space-between" alignItems="center">
            <Box display="flex" alignItems="center" gap={2}>
              <IconButton
                onClick={handlePreviousDetection}
                disabled={currentIndex <= 0}
                size="small"
                title="Vorheriges Bild"
              >
                <ArrowBackIcon />
              </IconButton>
              <Typography variant="h6">
                Erkennungs-Bilder {selectedDetection && currentIndex >= 0 && `(${currentIndex + 1} / ${ids.length})`}
              </Typography>
              <IconButton
                onClick={handleNextDetection}
                disabled={currentIndex < 0 || currentIndex >= ids.length - 1}
                size="small"
                title="Nächstes Bild"
              >
                <ArrowForwardIcon />
              </IconButton>
            </Box>
            <IconButton onClick={onClose} size="small">
              <CloseIcon />
            </IconButton>
          </Box>
          {selectedDetection && !selectedDetectionLoading && (
            <ShootActiveIcons detection={selectedDetection} size="medium" sx={{ mt: 1 }} />
          )}
        </Box>
      </DialogTitle>
      <DialogContent>
        {/* Spinner only on initial open — keep content mounted while paging so scroll stays */}
        {selectedDetectionLoading && !selectedDetection ? (
          <Box display="flex" justifyContent="center" alignItems="center" minHeight={200}>
            <CircularProgress />
          </Box>
        ) : selectedDetection && (
          <Box
            sx={{
              opacity: selectedDetectionLoading ? 0.55 : 1,
              pointerEvents: selectedDetectionLoading ? 'none' : 'auto',
              transition: 'opacity 0.15s ease'
            }}
          >
            {(() => {
              const companions = buildCompanionPhotoGroups(selectedDetection);
              const cameraCount = companions.masterPhotos.length + companions.slavePhotos.length;
              const modelImageCount = countModelTabImages(selectedDetection);
              const birdCount = Array.isArray(selectedDetection.birds) ? selectedDetection.birds.length : 0;
              return (
                <Tabs
                  value={detailTab}
                  onChange={(_, v) => setDetailTab(v)}
                  sx={{ mb: 2, borderBottom: 1, borderColor: 'divider' }}
                >
                  <Tab label="Übersicht" />
                  <Tab label={birdCount > 0 ? `Erkennungen (${birdCount})` : 'Erkennungen'} />
                  <Tab label={cameraCount > 0 ? `Kameras (${cameraCount})` : 'Kameras'} />
                  <Tab label={modelImageCount > 0 ? `Modelle (${modelImageCount})` : 'Modelle'} />
                </Tabs>
              );
            })()}

            {detailTab === 0 && (
          <Grid
            container
            spacing={2}
          >
            {/* Top block: in-flow image defines height; details panel pinned to image edges on md+ */}
            <Grid item xs={12}>
              {selectedDetection.image?.url && (
                <Typography variant="subtitle1" sx={{ mb: 0.75 }}>
                  Original-Bild
                </Typography>
              )}
              <Box
                sx={{
                  position: 'relative',
                  display: 'flex',
                  flexDirection: { xs: 'column', md: 'row' },
                  gap: { xs: 2, md: 0 }
                }}
              >
                {/* In-flow image only — its bottom edge is the row bottom */}
                {selectedDetection.image?.url && (
                  <Box
                    sx={{
                      width: { xs: '100%', md: '58%' },
                      pr: { md: 2 },
                      lineHeight: 0,
                      boxSizing: 'border-box'
                    }}
                  >
                    <ExpandableImageFrame
                      src={selectedDetection.image.url}
                      alt="Original Detection"
                      title="Original-Bild"
                      onOpen={openImageLightbox}
                      sx={{
                        display: 'block',
                        width: '100%',
                        border: '1px solid #e0e0e0',
                        borderRadius: 1,
                        overflow: 'visible',
                        backgroundColor: '#000'
                      }}
                      imgSx={{
                        display: 'block',
                        width: '100%',
                        height: 'auto'
                      }}
                    >
                      {selectedDetection.image_info?.original_size && (
                        <>
                        {Array.isArray(selectedDetection.detections) && selectedDetection.detections.map((detection, index) => {
                          if (!detection.bbox) return null;

                          const { x, y, width, height } = detection.bbox;
                          const imgWidth = selectedDetection.image_info.original_size.width || 1;
                          const imgHeight = selectedDetection.image_info.original_size.height || 1;

                          let adjX = x;
                          let adjY = y;

                          if (selectedDetection.zoomed_image?.url && selectedDetection.image_info?.zoomed_size) {
                            const zoomWidth = selectedDetection.image_info.zoomed_size.width || imgWidth;
                            const zoomHeight = selectedDetection.image_info.zoomed_size.height || imgHeight;

                            const offsetX = (imgWidth - zoomWidth) / 2;
                            const offsetY = (imgHeight - zoomHeight) / 2;

                            adjX = offsetX + x;
                            adjY = offsetY + y;
                          }

                          const leftPct = (adjX / imgWidth) * 100;
                          const topPct = (adjY / imgHeight) * 100;
                          const widthPct = (width / imgWidth) * 100;
                          const heightPct = (height / imgHeight) * 100;

                          return (
                            <Box
                              key={`orig-bbox-${index}`}
                              sx={{
                                position: 'absolute',
                                left: `${leftPct}%`,
                                top: `${topPct}%`,
                                width: `${widthPct}%`,
                                height: `${heightPct}%`,
                                ...getOverviewDetectionBoxStyle(selectedDetection, detection)
                              }}
                            />
                          );
                        })}
                        {overviewYoloChipBirds(selectedDetection).map((bird) => {
                          const pct = overviewBirdBboxOnOriginal(bird, selectedDetection);
                          if (!pct) return null;
                          return (
                            <Box
                              key={`orig-yolo-${bird.bird_id}`}
                              sx={{
                                position: 'absolute',
                                left: `${pct.left}%`,
                                top: `${pct.top}%`,
                                width: `${pct.width}%`,
                                height: `${pct.height}%`,
                                ...getOverviewDetectionBoxStyle(selectedDetection, {
                                  bird_id: bird.bird_id,
                                  class: 'cat'
                                })
                              }}
                            />
                          );
                        })}
                        </>
                      )}
                    </ExpandableImageFrame>
                  </Box>
                )}

                {/* md+: absolute top/right/bottom = flush with image edges */}
                <Box
                  sx={{
                    position: { xs: 'relative', md: selectedDetection.image?.url ? 'absolute' : 'relative' },
                    top: { md: 0 },
                    right: { md: 0 },
                    bottom: { md: 0 },
                    width: {
                      xs: '100%',
                      md: selectedDetection.image?.url ? '42%' : '100%'
                    },
                    display: 'flex',
                    minHeight: 0
                  }}
                >
              <Card
                sx={{
                  width: '100%',
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: 0,
                  overflow: 'hidden'
                }}
              >
                <CardContent
                  sx={{
                    pt: 1.5,
                    px: 1.5,
                    pb: 0,
                    '&:last-child': { pb: 0 },
                    flex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    minHeight: 0,
                    height: '100%',
                    boxSizing: 'border-box',
                    overflow: 'hidden'
                  }}
                >
                  <Typography variant="subtitle1" sx={{ mb: 0.75, flexShrink: 0 }}>
                    Erkennungs-Details
                  </Typography>
                  <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.35, mb: 1.25, flexShrink: 0 }}>
                    <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                      Gerät: <strong>{selectedDetection.device?.name || 'Unbekannt'}</strong>
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                      Zeitstempel: <strong>{new Date(selectedDetection.processedAt).toLocaleString()}</strong>
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                      Verarbeitungszeit:{' '}
                      <strong>
                        {detectionModelChecks(selectedDetection).some((check) => formatProcessingSeconds(check.processingTime))
                          ? detectionModelChecks(selectedDetection)
                            .filter((check) => formatProcessingSeconds(check.processingTime))
                            .map((check) => `${check.name || check.modelId} ${formatProcessingSeconds(check.processingTime)}`)
                            .join(' · ')
                          : (selectedDetection.processingTime != null && selectedDetection.processingTime !== ''
                            ? `${(Number(selectedDetection.processingTime) / 1000).toFixed(2)} s`
                            : 'N/A')}
                      </strong>
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                      Modell:{' '}
                      <strong>
                        {detectionModelChecks(selectedDetection).map((check) => check.name || check.modelId).filter(Boolean).join(' · ')
                          || selectedDetection.model?.name
                          || 'N/A'}
                      </strong>
                    </Typography>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mt: 0.5 }}>
                      <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                        Erkennung:
                      </Typography>
                      <DetectionSourceChips detection={selectedDetection} />
                    </Box>
                    {selectedDetection.temperature !== null && selectedDetection.temperature !== undefined && (
                      <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                        Temperatur: <strong>{selectedDetection.temperature.toFixed(1)}°C</strong>
                      </Typography>
                    )}
                  </Box>

                  {resolveShootActive(selectedDetection).known && (
                    <Box sx={{ mb: 1.25, flexShrink: 0 }}>
                      <Typography variant="body2" color="text.secondary" sx={{ mb: 0.25, lineHeight: 1.35 }}>
                        Schuss-Aktionen
                      </Typography>
                      <ShootActiveIcons detection={selectedDetection} size="medium" />
                      {selectedDetection.shootActive?.water && selectedDetection.watertank === false && (
                        <Typography variant="caption" color="error" display="block" sx={{ mt: 0.25 }}>
                          Wassertank war leer — Wasser-Schuss vermutlich wirkungslos
                        </Typography>
                      )}
                      {selectedDetection.shootActive?.water && selectedDetection.watertank === true && (
                        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }}>
                          Wassertank OK
                        </Typography>
                      )}
                    </Box>
                  )}

                  {(nearestAtPosition.before || nearestAtPosition.after) && (
                    <Box display="flex" flexWrap="wrap" gap={1} sx={{ mb: 1.25, flexShrink: 0 }}>
                      {nearestAtPosition.before && (
                        <Chip
                          icon={<ArrowBackIcon />}
                          label={formatTimeDiffAtPosition(nearestAtPosition.before.diffSeconds, 'before')}
                          size="small"
                          variant="outlined"
                          color="info"
                        />
                      )}
                      {nearestAtPosition.after && (
                        <Chip
                          icon={<ArrowForwardIcon />}
                          label={formatTimeDiffAtPosition(nearestAtPosition.after.diffSeconds, 'after')}
                          size="small"
                          variant="outlined"
                          color="info"
                        />
                      )}
                    </Box>
                  )}

                  {selectedDetection.camera_position && selectedDetection.camera_position.rotation !== undefined && selectedDetection.camera_position.tilt !== undefined && (
                    <Box sx={{ mb: 1.25, flexShrink: 0 }}>
                      <Typography variant="body2" color="text.secondary" sx={{ mb: 0.35, lineHeight: 1.35 }}>
                        Kamera-Position (Routenpunkt, Zoom)
                      </Typography>
                      <FormControl size="small" fullWidth disabled={cameraPositionSaving}>
                        <Select
                          value={(() => {
                            const rot = selectedDetection.camera_position.rotation;
                            const tilt = selectedDetection.camera_position.tilt;
                            const idx = deviceRouteCoordinates.findIndex(
                              (c) => (c.rotation == null ? rot == null : c.rotation === rot) &&
                                (c.tilt == null ? tilt == null : c.tilt === tilt)
                            );
                            return idx >= 0 ? idx : 'current';
                          })()}
                          onChange={handleCameraPositionChange}
                          displayEmpty
                          MenuProps={{
                            // Dialog uses modal+2; Select menu defaults to modal and would render behind it
                            sx: { zIndex: (theme) => theme.zIndex.modal + 3 },
                            PaperProps: { sx: { maxHeight: 400 } }
                          }}
                          renderValue={(v) => {
                            if (v === 'current') {
                              const r = selectedDetection.camera_position.rotation;
                              const t = selectedDetection.camera_position.tilt;
                              const z = selectedDetection.zoom_factor ?? 1;
                              return `Aktuell: R: ${r}° / T: ${t}° / Zoom: ${z}x`;
                            }
                            const c = deviceRouteCoordinates[v];
                            if (!c) return '';
                            const imgSrc = c.image
                              ? (c.image.startsWith('data:') ? c.image : `data:image/jpeg;base64,${c.image}`)
                              : null;
                            const zoomStr = c.zoom != null ? ` / Zoom: ${c.zoom}x` : '';
                            return (
                              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                                {imgSrc && (
                                  <Box
                                    component="img"
                                    src={imgSrc}
                                    alt=""
                                    sx={{ width: 48, height: 36, objectFit: 'cover', borderRadius: 0.5 }}
                                  />
                                )}
                                <span>Position {Number(v) + 1}: R: {c.rotation ?? '-'}° / T: {c.tilt ?? '-'}°{zoomStr}</span>
                              </Box>
                            );
                          }}
                        >
                          <MenuItem value="current">
                            Aktuell: R: {selectedDetection.camera_position.rotation}° / T: {selectedDetection.camera_position.tilt}° / Zoom: {(selectedDetection.zoom_factor ?? 1)}x
                          </MenuItem>
                          {deviceRouteCoordinates.map((coord, idx) => {
                            const imgSrc = coord.image
                              ? (coord.image.startsWith('data:') ? coord.image : `data:image/jpeg;base64,${coord.image}`)
                              : null;
                            const zoomStr = coord.zoom != null ? ` / Zoom: ${coord.zoom}x` : '';
                            return (
                              <MenuItem key={idx} value={idx}>
                                <ListItemIcon sx={{ minWidth: 56 }}>
                                  {imgSrc ? (
                                    <Box
                                      component="img"
                                      src={imgSrc}
                                      alt=""
                                      sx={{ width: 48, height: 36, objectFit: 'cover', borderRadius: 0.5 }}
                                    />
                                  ) : (
                                    <Box sx={{ width: 48, height: 36, bgcolor: 'action.hover', borderRadius: 0.5 }} />
                                  )}
                                </ListItemIcon>
                                <ListItemText
                                  primary={`Position ${idx + 1}: R: ${coord.rotation ?? '-'}° / T: ${coord.tilt ?? '-'}°${zoomStr}`}
                                />
                              </MenuItem>
                            );
                          })}
                        </Select>
                      </FormControl>
                    </Box>
                  )}

                  <Box sx={{ mb: 1.25, flexShrink: 0 }}>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 0.35, lineHeight: 1.35 }}>
                      FOV-Kalibrierung
                    </Typography>
                    {(() => {
                      const cal = selectedDetection.fovCalibration;
                      if (!hasFovCalibration(cal)) {
                        return (
                          <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.35 }}>
                            Keine Kalibrierung gespeichert
                          </Typography>
                        );
                      }
                      const chip = fovCalibrationChipProps(cal);
                      const dRot = (cal.finalPose && cal.scanPose)
                        ? Number(cal.finalPose.rotation) - Number(cal.scanPose.rotation)
                        : null;
                      const dTilt = (cal.finalPose && cal.scanPose)
                        ? Number(cal.finalPose.tilt) - Number(cal.scanPose.tilt)
                        : null;
                      const dH = (cal.fovH != null && cal.fovSollH != null)
                        ? Number(cal.fovH) - Number(cal.fovSollH)
                        : null;
                      const dV = (cal.fovV != null && cal.fovSollV != null)
                        ? Number(cal.fovV) - Number(cal.fovSollV)
                        : null;
                      return (
                        <Box>
                          <Box display="flex" flexWrap="wrap" gap={0.75} alignItems="center" sx={{ mb: 0.5 }}>
                            <Chip size="small" {...chip} />
                            {cal.converged === true && (
                              <Chip size="small" label="konvergiert" color="success" variant="outlined" />
                            )}
                            {cal.converged === false && (
                              <Chip size="small" label="nicht konvergiert" color="warning" variant="outlined" />
                            )}
                            {cal.waypointNumber != null && (
                              <Chip size="small" label={`Pos ${cal.waypointNumber}`} variant="outlined" />
                            )}
                          </Box>
                          <Typography variant="body2" sx={{ lineHeight: 1.35 }}>
                            FOV Ist
                            {cal.fovH != null ? ` H ${Number(cal.fovH).toFixed(1)}°` : ' H —'}
                            {cal.fovV != null ? ` / V ${Number(cal.fovV).toFixed(1)}°` : ' / V —'}
                          </Typography>
                          {(cal.fovSollH != null || cal.fovSollV != null) && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.35 }}>
                              Soll
                              {cal.fovSollH != null ? ` H ${Number(cal.fovSollH).toFixed(1)}°` : ''}
                              {cal.fovSollV != null ? ` / V ${Number(cal.fovSollV).toFixed(1)}°` : ''}
                              {dH != null ? ` · ΔH ${dH.toFixed(1)}°` : ''}
                              {dV != null ? ` ΔV ${dV.toFixed(1)}°` : ''}
                            </Typography>
                          )}
                          {(fmtPoseDeg(cal.scanPose) || fmtPoseDeg(cal.finalPose)) && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.35 }}>
                              Pose
                              {fmtPoseDeg(cal.scanPose) ? ` ${fmtPoseDeg(cal.scanPose)}` : ''}
                              {fmtPoseDeg(cal.finalPose) ? ` → ${fmtPoseDeg(cal.finalPose)}` : ''}
                              {(dRot != null || dTilt != null)
                                ? ` · ΔR ${dRot != null ? dRot.toFixed(1) : '—'}° / ΔT ${dTilt != null ? dTilt.toFixed(1) : '—'}°`
                                : ''}
                            </Typography>
                          )}
                          {cal.offsetPx && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.35 }}>
                              Offset {Number(cal.offsetPx.x).toFixed(1)} / {Number(cal.offsetPx.y).toFixed(1)} px
                            </Typography>
                          )}
                          {cal.residualPx && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.35 }}>
                              Residual {Number(cal.residualPx.x).toFixed(1)} / {Number(cal.residualPx.y).toFixed(1)} px
                            </Typography>
                          )}
                          {cal.at && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.35 }}>
                              Kalibriert: {new Date(cal.at).toLocaleString()}
                            </Typography>
                          )}
                        </Box>
                      );
                    })()}
                  </Box>

                  <Box
                    sx={{
                      flex: 1,
                      display: 'flex',
                      flexDirection: 'column',
                      minHeight: 0
                    }}
                  >
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5, lineHeight: 1.35, flexShrink: 0 }}>
                      Erkannte Objekte
                    </Typography>
                    <Box
                      sx={{
                        flex: 1,
                        minHeight: 72,
                        overflowY: 'auto',
                        pr: 0.5,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 1
                      }}
                    >
                      {selectedDetection.detections?.map((detection, index) => {
                        const chips = overviewObjectChips(selectedDetection, detection);
                        return (
                        <Card
                          key={`det-${index}`}
                          variant="outlined"
                          sx={{
                            p: 1.25,
                            flexShrink: 0,
                            borderWidth: detection.is_target_bird ? 2 : 1,
                            borderColor: detection.is_target_bird ? 'primary.main' : 'divider'
                          }}
                        >
                          <Box display="flex" alignItems="center" gap={1} flexWrap="wrap" sx={{ mb: 0.5 }}>
                            <Chip label={chips.classLabel} size="small" color="primary" />
                            <Chip
                              label={chips.confLabel}
                              size="small"
                              color="success"
                              variant="outlined"
                            />
                            {detection.is_target_bird && (
                              <Chip label={chips.targetLabel} size="small" color="primary" />
                            )}
                            {detection.size_category && (
                              <Chip label={detection.size_category} size="small" variant="outlined" />
                            )}
                          </Box>
                          {(detection.esp_rot != null || detection.esp_tilt != null) && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.3 }}>
                              Move: Rot {detection.esp_rot ?? '–'}°, Tilt {detection.esp_tilt ?? '–'}°
                            </Typography>
                          )}
                          {detection.bbox && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.3 }}>
                              BBox: {detection.bbox.x},{detection.bbox.y} · {detection.bbox.width}×{detection.bbox.height} px
                            </Typography>
                          )}
                          {detection.position && (
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.3 }}>
                              Zentrum: ({detection.position.center_x?.toFixed(1)}, {detection.position.center_y?.toFixed(1)})
                              {' · '}
                              Rel: {(detection.position.width * 100)?.toFixed(1)}% × {(detection.position.height * 100)?.toFixed(1)}%
                            </Typography>
                          )}
                        </Card>
                        );
                      })}
                      {overviewYoloChipBirds(selectedDetection).map((bird) => {
                        const chips = overviewBirdObjectChips(bird);
                        const bbox = bird.bbox;
                        return (
                          <Card key={`yolo-${bird.bird_id}`} variant="outlined" sx={{ p: 1.25, flexShrink: 0 }}>
                            <Box display="flex" alignItems="center" gap={1} flexWrap="wrap" sx={{ mb: 0.5 }}>
                              <Chip label={chips.classLabel} size="small" color="info" />
                              <Chip label={chips.confLabel} size="small" color="success" variant="outlined" />
                              <Chip label={chips.targetLabel} size="small" color="info" variant="outlined" />
                              <Chip label={bird.bird_id} size="small" variant="outlined" />
                            </Box>
                            {bbox && (
                              <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.3 }}>
                                BBox: {bbox.x},{bbox.y} · {bbox.width}×{bbox.height} px
                              </Typography>
                            )}
                          </Card>
                        );
                      })}
                    </Box>
                  </Box>
                </CardContent>
              </Card>
                </Box>
              </Box>
              {selectedDetection.image?.url && selectedDetection.image_info?.original_size && (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  display="block"
                  sx={{ mt: 1 }}
                >
                  Größe: {selectedDetection.image_info.original_size.width} x{' '}
                  {selectedDetection.image_info.original_size.height}
                </Typography>
              )}
            </Grid>

            {/* Zoomed image below the Original | Details row */}
            {selectedDetection.zoomed_image?.url && ((Number(selectedDetection.zoom_factor) || 1) > 1) && (
              <Grid item xs={12} md={7}>
                <Card>
                  <CardContent>
                    <Typography variant="subtitle1" gutterBottom>
                      Gezoomtes Bild {selectedDetection.zoom_factor && `(${selectedDetection.zoom_factor}x)`}
                    </Typography>
                    <Box sx={{ display: 'flex', justifyContent: 'center' }}>
                    <ExpandableImageFrame
                      src={selectedDetection.zoomed_image.url}
                      alt="Zoomed Detection"
                      title={`Gezoomtes Bild${selectedDetection.zoom_factor ? ` (${selectedDetection.zoom_factor}x)` : ''}`}
                      onOpen={openImageLightbox}
                      sx={{
                        display: 'inline-block',
                        maxWidth: '100%',
                        border: '1px solid #e0e0e0',
                        borderRadius: 1,
                        overflow: 'visible',
                        backgroundColor: '#000'
                      }}
                      imgSx={{
                        display: 'block',
                        maxWidth: '100%',
                        height: 'auto',
                        verticalAlign: 'middle'
                      }}
                    >
                      {selectedDetection.image_info?.zoomed_size && (
                        <>
                        {Array.isArray(selectedDetection.detections) && selectedDetection.detections.map((detection, index) => {
                          if (!detection.position) return null;

                          const { center_x, center_y, width, height } = detection.position;

                          const imgWidth = selectedDetection.image_info.zoomed_size.width || 1;
                          const imgHeight = selectedDetection.image_info.zoomed_size.height || 1;

                          const bboxWidth = width || 0;
                          const bboxHeight = height || 0;
                          const bboxLeft = (center_x || 0) - bboxWidth / 2;
                          const bboxTop = (center_y || 0) - bboxHeight / 2;

                          const leftPct = (bboxLeft / imgWidth) * 100;
                          const topPct = (bboxTop / imgHeight) * 100;
                          const wPct = (bboxWidth / imgWidth) * 100;
                          const hPct = (bboxHeight / imgHeight) * 100;

                          return (
                            <Box
                              key={`zoom-bbox-${index}`}
                              sx={{
                                position: 'absolute',
                                left: `${leftPct}%`,
                                top: `${topPct}%`,
                                width: `${wPct}%`,
                                height: `${hPct}%`,
                                ...getOverviewDetectionBoxStyle(selectedDetection, detection)
                              }}
                            />
                          );
                        })}
                        {overviewYoloChipBirds(selectedDetection).map((bird) => {
                          const pct = overviewBirdBboxOnZoomed(bird, selectedDetection);
                          if (!pct) return null;
                          return (
                            <Box
                              key={`zoom-yolo-${bird.bird_id}`}
                              sx={{
                                position: 'absolute',
                                left: `${pct.left}%`,
                                top: `${pct.top}%`,
                                width: `${pct.width}%`,
                                height: `${pct.height}%`,
                                ...getOverviewDetectionBoxStyle(selectedDetection, {
                                  bird_id: bird.bird_id,
                                  class: 'cat'
                                })
                              }}
                            />
                          );
                        })}
                        </>
                      )}
                    </ExpandableImageFrame>
                    </Box>
                    {selectedDetection.image_info?.zoomed_size && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        display="block"
                        sx={{ mt: 1 }}
                      >
                        Größe: {selectedDetection.image_info.zoomed_size.width} x{' '}
                        {selectedDetection.image_info.zoomed_size.height}
                      </Typography>
                    )}
                  </CardContent>
                </Card>
              </Grid>
            )}

            {/* Bottom companions moved to Kameras tab */}
          </Grid>
            )}

            {detailTab === 1 && (
              <BirdsReviewPanel
                detection={selectedDetection}
                savingBirdId={birdReviewSavingId}
                setSavingBirdId={setBirdReviewSavingId}
                onUpdated={handleBirdReviewUpdated}
                onOpenImage={openImageLightbox}
              />
            )}

            {detailTab === 2 && (() => {
              const { masterPhotos, slavePhotos } = buildCompanionPhotoGroups(selectedDetection);
              if (!masterPhotos.length && !slavePhotos.length) {
                return (
                  <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                    Keine zusätzlichen Kamera-Fotos (Scan / vor Vertreibung) für diese Erkennung.
                  </Typography>
                );
              }
              return (
                <Grid container spacing={2}>
                  <Grid item xs={12} md={6}>
                    <Typography variant="subtitle1" sx={{ mb: 1 }}>
                      Master
                    </Typography>
                    {masterPhotos.length === 0 ? (
                      <Typography variant="body2" color="text.secondary">
                        Keine zusätzlichen Master-Fotos
                      </Typography>
                    ) : (
                      masterPhotos.map((photo, idx) => (
                        <CompanionPhotoCard
                          key={`master-${photo.cameraId || idx}-${photo._kind}`}
                          photo={photo}
                          titlePrefix={photo._kind === 'scan' ? 'Scan' : 'Foto vor Vertreibung'}
                          cardKey={`master-${idx}`}
                          onOpenImage={openImageLightbox}
                        />
                      ))
                    )}
                  </Grid>
                  <Grid item xs={12} md={6}>
                    <Typography variant="subtitle1" sx={{ mb: 1 }}>
                      Slave
                    </Typography>
                    {slavePhotos.length === 0 ? (
                      <Typography variant="body2" color="text.secondary">
                        Keine Slave-Fotos
                      </Typography>
                    ) : (
                      slavePhotos.map((photo, idx) => (
                        <CompanionPhotoCard
                          key={`slave-${photo.cameraId || idx}-${photo._kind}`}
                          photo={photo}
                          titlePrefix={photo._kind === 'scan' ? 'Scan' : 'Foto vor Vertreibung'}
                          cardKey={`slave-${idx}`}
                          onOpenImage={openImageLightbox}
                        />
                      ))
                    )}
                  </Grid>
                </Grid>
              );
            })()}

            {detailTab === 3 && (
              <ModelsTabPanel detection={selectedDetection} onOpenImage={openImageLightbox} />
            )}
          </Box>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>
          Schließen
        </Button>
        {selectedDetection && (
          <Button
            color="error"
            onClick={handleDeleteDetection}
          >
            Erkennung löschen
          </Button>
        )}
      </DialogActions>
    </Dialog>

    <ImageLightbox
      open={lightbox.open}
      url={lightbox.url}
      title={lightbox.title}
      onClose={closeImageLightbox}
    />
    </>
  );
}

export default DetectionDetailDialog;
