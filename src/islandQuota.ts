import type { ProviderId, Quota } from "./providers.js";
/** Display order is always short window / week; never substitute a monthly bucket. */
export function islandQuotaText(provider: ProviderId, quota: Quota): string {
  if (!quota.windows.length) return quota.balance || "";
  // Credit-based plans (Kiro, Qoder CN…) show remaining credits, not a percentage.
  const credit = quota.windows.find(
    (w) => /credit/i.test(w.unit || "") && w.limit !== undefined,
  );
  if (credit) {
    const left = Math.max(0, credit.limit! - (credit.amount || 0));
    const rounded = left >= 100 ? Math.round(left) : Math.round(left * 10) / 10;
    return `${rounded}`;
  }
  const percent = (values: number[]) =>
    values.length ? `${Math.round(Math.min(...values))}%` : "--";
  if (provider === "xai") return percent(quota.windows.map((w) => w.remaining));
  const short = quota.windows
    .filter((w) => /5\s*(小时|h)|主窗口|滚动窗口/i.test(w.label))
    .map((w) => w.remaining);
  const weekly = quota.windows
    .filter((w) => /周|weekly|7\s*d/i.test(w.label))
    .map((w) => w.remaining);
  if (short.length || weekly.length)
    return `${percent(short)}/${percent(weekly)}`;
  return percent(quota.windows.map((w) => w.remaining));
}
