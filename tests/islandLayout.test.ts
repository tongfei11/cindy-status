import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ISLAND_WIDTH,
  islandCarrierWidth,
  migrateIslandWidth,
} from "../src/islandLayout.ts";
test("compact capsule defaults to original-sized 240pt instead of 420pt", () => {
  assert.equal(DEFAULT_ISLAND_WIDTH, 240);
  assert.equal(islandCarrierWidth(240, false, 1440), 320);
  assert.equal(islandCarrierWidth(240, true, 1440), 440);
});
test("migrates old oversized default while retaining user width choices", () => {
  assert.equal(migrateIslandWidth(420), 240);
  assert.equal(migrateIslandWidth(280), 280);
  assert.equal(migrateIslandWidth(undefined), 240);
});
test("island width follows the number of visible quota chips", async () => {
  const { islandContentWidth } = await import("../src/islandLayout.ts");
  const plain = { hasNotch: false, notchWidth: 0 };
  assert.equal(islandContentWidth([], plain, 0.5, 240), 240);
  assert.equal(islandContentWidth([67], plain, 0.5, 240), 93);
  assert.equal(islandContentWidth([67, 67, 67, 67, 67], plain, 0.5, 240), 393);
  const notch = { hasNotch: true, notchWidth: 185 };
  assert.equal(
    islandContentWidth([67, 67], notch, 0.5, 240),
    185 + 2 * (67 + 11),
  );
  assert.equal(
    islandContentWidth([67, 67, 67, 67, 67], notch, 0.5, 240),
    185 + 2 * (67 * 3 + 16 + 11),
  );
  assert.equal(islandContentWidth([67, 67], notch, 0.3, 240), 168);
});
