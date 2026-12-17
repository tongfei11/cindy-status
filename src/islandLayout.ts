// Compact 240pt matches the supplied original at 2x screen scale.
export const DEFAULT_ISLAND_WIDTH = 240;
export function islandCarrierWidth(
  contentWidth: number,
  expanded: boolean,
  screenWidth: number,
) {
  return Math.min(
    screenWidth - 24,
    Math.max(contentWidth + 80, expanded ? 440 : 0),
  );
}
export function migrateIslandWidth(width: unknown) {
  return typeof width === "number" && Number.isFinite(width) && width !== 420
    ? Math.max(180, Math.min(1000, width))
    : DEFAULT_ISLAND_WIDTH;
}

/** Mirrors native `AgentIslandQuotaRow.chipSpacing` and the idle pill padding. */
const CHIP_SPACING = 8;
const IDLE_PADDING = 11 * 2 + 4;
const NOTCH_SIDE_INSET = 9;
/**
 * Island content width sized to the visible quota chips, so the island grows and
 * shrinks with the number of enabled providers. On a centered notch display the
 * chips are split across both sides of the notch.
 */
export function islandContentWidth(
  chipWidths: number[],
  screen: { hasNotch?: boolean; notchWidth?: number },
  centerXRatio: number,
  fallback: number,
) {
  if (!chipWidths.length) return fallback;
  const row = (widths: number[]) =>
    widths.reduce((sum, w) => sum + w, 0) +
    CHIP_SPACING * Math.max(0, widths.length - 1);
  // Native splits chips across the notch: first ceil(n/2) left, rest right.
  const lead = chipWidths.length > 1 ? Math.ceil(chipWidths.length / 2) : 0;
  const side = Math.max(
    row(chipWidths.slice(0, lead)),
    row(chipWidths.slice(lead)),
  );
  const width =
    screen.hasNotch && centerXRatio === 0.5
      ? (screen.notchWidth || 0) + 2 * (side + NOTCH_SIDE_INSET + 2)
      : row(chipWidths) + IDLE_PADDING;
  return Math.min(1000, Math.ceil(width));
}
