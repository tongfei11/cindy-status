import test from "node:test";
import assert from "node:assert/strict";
import { renderTrayIconBitmap } from "../src/trayIcon.js";

function alphaAt(buf: Buffer, size: number, x: number, y: number) {
  return buf[(y * size + x) * 4 + 3];
}

test("renderTrayIconBitmap produces anti-aliased monochrome 1x and 2x template bitmaps", () => {
  for (const size of [18, 36]) {
    const buf = renderTrayIconBitmap(size);
    assert.equal(buf.length, size * size * 4);

    // Every RGB channel must stay 0 so BGRA/RGBA order is identical and macOS
    // template tinting uses alpha cleanly.
    let semiTransparent = 0;
    for (let i = 0; i < buf.length; i += 4) {
      assert.equal(buf[i], 0);
      assert.equal(buf[i + 1], 0);
      assert.equal(buf[i + 2], 0);
      const a = buf[i + 3];
      if (a > 0 && a < 255) semiTransparent++;
    }
    assert.ok(semiTransparent > 0, `expected anti-aliased edge pixels at ${size}px`);

    // Corners remain transparent.
    assert.equal(alphaAt(buf, size, 0, 0), 0);
    assert.equal(alphaAt(buf, size, size - 1, size - 1), 0);

    // Solid center dot.
    const mid = Math.floor(size / 2);
    assert.equal(alphaAt(buf, size, mid, mid), 255);
  }
});

test("renderTrayIconBitmap draws 270-degree arc with dimmed upper-left gap", () => {
  const size = 36;
  const buf = renderTrayIconBitmap(size);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.355;

  // Lower-right (45°) is on the active arc -> solid alpha.
  const activeX = Math.floor(cx + r * Math.SQRT1_2);
  const activeY = Math.floor(cy + r * Math.SQRT1_2);
  assert.ok(alphaAt(buf, size, activeX, activeY) > 200);

  // Upper-left (-135°) is inside the open gap -> only subtle background track.
  const gapX = Math.floor(cx - r * Math.SQRT1_2);
  const gapY = Math.floor(cy - r * Math.SQRT1_2);
  const gapAlpha = alphaAt(buf, size, gapX, gapY);
  assert.ok(gapAlpha > 0 && gapAlpha < 120, `expected subtle track alpha, got ${gapAlpha}`);
});
