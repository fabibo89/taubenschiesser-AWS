import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box } from '@mui/material';
import {
  hasActiveLaserZone,
  hasActiveAudioZone,
  hasActiveFlashZone,
  normalizeLaserZone,
  normalizeAudioZone,
  normalizeFlashZone,
  zoneColor
} from '../utils/laserZone';
import { normalizeIgnoreZones } from '../utils/ignoreZone';

/**
 * Route thumbnail with laser + ignore zone overlays aligned to the actual rendered image
 * (object-fit: contain), not the surrounding container.
 */
const LaserZoneThumbnailOverlay = ({ image, laserZone, audioZone, flashZone, ignoreZones }) => {
  const containerRef = useRef(null);
  const imgRef = useRef(null);
  const [imageLayout, setImageLayout] = useState(null);

  const zone = normalizeLaserZone(laserZone);
  const showZone = hasActiveLaserZone(zone);
  const audio = normalizeAudioZone(audioZone);
  const showAudio = hasActiveAudioZone(audio);
  const flash = normalizeFlashZone(flashZone);
  const showFlash = hasActiveFlashZone(flash);
  const ignoreList = normalizeIgnoreZones(ignoreZones);
  const showIgnore = ignoreList.length > 0;

  const measureImageLayout = useCallback(() => {
    const img = imgRef.current;
    const container = containerRef.current;
    if (!img || !container || !img.complete || img.naturalWidth === 0) return;

    const naturalAspect = img.naturalWidth / img.naturalHeight;
    const containerWidth = container.clientWidth;
    const containerHeight = container.clientHeight;

    let width;
    let height;
    if (containerWidth / containerHeight > naturalAspect) {
      height = containerHeight;
      width = height * naturalAspect;
    } else {
      width = containerWidth;
      height = width / naturalAspect;
    }

    setImageLayout({
      left: (containerWidth - width) / 2,
      top: (containerHeight - height) / 2,
      width,
      height
    });
  }, []);

  useEffect(() => {
    measureImageLayout();
    window.addEventListener('resize', measureImageLayout);
    return () => window.removeEventListener('resize', measureImageLayout);
  }, [image, measureImageLayout]);

  const polygonAttr = showZone
    ? zone.points.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')
    : '';

  return (
    <Box
      ref={containerRef}
      sx={{
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden'
      }}
    >
      <Box
        ref={imgRef}
        component="img"
        src={image}
        alt="Route thumbnail"
        onLoad={measureImageLayout}
        sx={{
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          borderRadius: '4px',
          display: 'block'
        }}
      />
      {(showZone || showAudio || showFlash || showIgnore) && imageLayout && (
        <Box
          component="svg"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          sx={{
            position: 'absolute',
            left: imageLayout.left,
            top: imageLayout.top,
            width: imageLayout.width,
            height: imageLayout.height,
            pointerEvents: 'none'
          }}
        >
          {showZone && (
            <polygon
              points={polygonAttr}
              fill={zoneColor('laser').fill}
              stroke={zoneColor('laser').stroke}
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {showAudio && (
            <polygon
              points={audio.points.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
              fill={zoneColor('audio').fill}
              stroke={zoneColor('audio').stroke}
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {showFlash && (
            <polygon
              points={flash.points.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
              fill={zoneColor('flash').fill}
              stroke={zoneColor('flash').stroke}
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {ignoreList.map((z, i) => (
            <polygon
              key={`ign-${i}`}
              points={z.points.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
              fill="rgba(244, 67, 54, 0.28)"
              stroke="rgba(198, 40, 40, 0.9)"
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </Box>
      )}
    </Box>
  );
};

export default LaserZoneThumbnailOverlay;
