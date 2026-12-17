/**
 * Renders a crisp, 4x4 supersampled anti-aliased RGBA/BGRA monochrome-black
 * template bitmap matching the Cindy Status brand mark: a 270° rounded-cap
 * quota gauge ring (starting at 12 o'clock) over a subtle full track with a
 * solid center dot. Because R=G=B=0, byte order is identical for BGRA & RGBA.
 */
export function renderTrayIconBitmap(size: number): Buffer {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.355;
  const hw = size * 0.072;
  const trackHw = size * 0.055;
  const dotR = size * 0.125;

  // Arc from -90° (12 o'clock) clockwise 270° to +180° (9 o'clock).
  // The open gap is the upper-left quadrant: (-180°, -90°), i.e. dx < 0 && dy < 0.
  const startX = cx;
  const startY = cy - r;
  const endX = cx - r;
  const endY = cy;

  const samples = 4;
  const invSamples = 1 / samples;
  const invTotal = 1 / (samples * samples);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let fgHits = 0;
      let trackHits = 0;

      for (let sy = 0; sy < samples; sy++) {
        const py = y + (sy + 0.5) * invSamples;
        const dy = py - cy;
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) * invSamples;
          const dx = px - cx;
          const dist = Math.hypot(dx, dy);

          // Center dot
          let inFg = dist <= dotR;

          if (!inFg) {
            // In the 270° sweep (everything except strictly upper-left quadrant)
            const inGap = dx < 0 && dy < 0;
            if (!inGap && Math.abs(dist - r) <= hw) {
              inFg = true;
            } else if (
              Math.hypot(px - startX, py - startY) <= hw ||
              Math.hypot(px - endX, py - endY) <= hw
            ) {
              // Rounded arc end caps
              inFg = true;
            }
          }

          if (inFg) {
            fgHits++;
          } else if (Math.abs(dist - r) <= trackHw) {
            trackHits++;
          }
        }
      }

      if (fgHits > 0 || trackHits > 0) {
        const fgCov = fgHits * invTotal;
        const trackCov = trackHits * invTotal;
        const alpha = Math.min(1, fgCov + trackCov * 0.28);
        buf[(y * size + x) * 4 + 3] = Math.round(alpha * 255);
      }
    }
  }

  return buf;
}
