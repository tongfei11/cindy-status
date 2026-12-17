import { test } from "node:test";
import assert from "node:assert/strict";
import { islandQuotaText } from "../src/islandQuota.ts";
const w = (label: string, remaining: number) => ({
  label,
  remaining,
  resetsAt: null,
});
test("shows 5h then weekly regardless of source ordering", () => {
  assert.equal(
    islandQuotaText("codex", { windows: [w("周窗口", 40), w("主窗口", 89)] }),
    "89%/40%",
  );
});
test("selects tightest model bucket independently per period", () => {
  assert.equal(
    islandQuotaText("antigravity", {
      windows: [
        w("Gemini · weekly", 40),
        w("Claude · weekly", 90),
        w("Gemini · 5h", 89),
        w("Claude · 5h", 100),
      ],
    }),
    "89%/40%",
  );
});
test("missing periods stay unknown; single-window providers and balances remain readable", () => {
  assert.equal(islandQuotaText("claude", { windows: [w("每周", 0)] }), "--/0%");
  assert.equal(islandQuotaText("xai", { windows: [w("每周", 40)] }), "40%");
  assert.equal(
    islandQuotaText("deepseek", { windows: [], balance: "20 CNY" }),
    "20 CNY",
  );
});
test("credit plans show remaining credits instead of a percentage", () => {
  const credit = (amount: number, limit: number) => ({
    ...w("总积分", 100 - (amount / limit) * 100),
    unit: "credits",
    amount,
    limit,
  });
  assert.equal(
    islandQuotaText("qoder-cn", { windows: [credit(215, 400)] }),
    "185",
  );
  assert.equal(
    islandQuotaText("kiro", { windows: [credit(6.09, 1000)] }),
    "994",
  );
  assert.equal(
    islandQuotaText("kiro", { windows: [credit(45.5, 50)] }),
    "4.5",
  );
});
