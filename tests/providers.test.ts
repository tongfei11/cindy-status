import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROVIDERS, readQuota } from "../src/providers.ts";

test("preserves all independently queryable upstream sources", () => {
  for (const id of [
    "claude",
    "codex",
    "antigravity",
    "xai",
    "kimi",
    "opencode-go",
    "zhipu",
    "zai",
    "deepseek",
  ])
    assert.ok(PROVIDERS.some((p) => p.id === id));
});
test("Kimi reads ratios and unknown reset without inventing windows", async () => {
  let url = "";
  const value = await readQuota(
    { provider: "kimi", secret: "test" },
    async (u, o) => {
      url = String(u);
      assert.equal(new Headers(o?.headers).get("Authorization"), "Bearer test");
      return Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } });
    },
  );
  assert.equal(url, "https://api.kimi.com/coding/v1/usages");
  assert.equal(value.windows[0].remaining, 75);
  assert.equal(value.windows[0].resetsAt, null);
  assert.equal(value.windows.length, 1);
});
test("Codex must not report missing meters as 100%", async () => {
  await assert.rejects(
    readQuota({ provider: "codex", secret: "test" }, async () =>
      Response.json({}),
    ),
  );
});
test("Codex falls back to codex app-server RPC when web auth fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cindy-codex-rpc-"));
  try {
    const authPath = path.join(dir, "auth.json");
    await writeFile(
      authPath,
      JSON.stringify({ tokens: { access_token: "expired" } }),
    );
    const fakeCli = path.join(dir, "fake-codex.mjs");
    await writeFile(
      fakeCli,
      `#!/usr/bin/env node
process.stdin.on("data", (d) => {
  for (const line of d.toString().split("\\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n");
    if (m.id === 2) process.stdout.write(JSON.stringify({
      id: 2,
      result: {
        rateLimits: {
          primary: { usedPercent: 38, resetsAt: 1796104184 },
          secondary: { usedPercent: 50, resetsAt: 1796442987 },
          credits: { balance: "0" }
        }
      }
    }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );
    const q = await readQuota(
      { provider: "codex", credentialPath: authPath, cliPath: fakeCli },
      async () => new Response("unauthorized", { status: 401 }),
    );
    assert.equal(q.windows.length, 2);
    assert.equal(q.windows[0].remaining, 62);
    assert.equal(q.windows[1].remaining, 50);
    assert.equal(q.balance, "0 credits");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("Cursor reads GetCurrentPeriodUsage and computes remaining percent", async () => {
  const q = await readQuota(
    { provider: "cursor", secret: "cursor-tok" },
    async (url, init) => {
      assert.equal(
        String(url),
        "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
      );
      assert.equal(init?.method, "POST");
      return Response.json({
        billingCycleEnd: "1796471696809",
        planUsage: { totalPercentUsed: 7 },
        displayMessage: "You've used 7% of your included usage",
      });
    },
  );
  assert.equal(q.windows.length, 1);
  assert.equal(q.windows[0].remaining, 93);
  assert.equal(q.windows[0].resetsAt, 1796471696809);
  assert.equal(q.note, "You've used 7% of your included usage");
});
test("Kiro reads getUsageLimits credits directly in non-Magpie mode", async () => {
  const q = await readQuota(
    { provider: "kiro", secret: "kiro-tok" },
    async (url) => {
      assert.match(String(url), /\/getUsageLimits\?/);
      return Response.json({
        nextDateReset: 1798761600,
        subscriptionInfo: { subscriptionTitle: "KIRO STUDENT" },
        usageBreakdownList: [
          {
            resourceType: "CREDIT",
            currentUsageWithPrecision: 46.18,
            usageLimitWithPrecision: 1000,
            nextDateReset: 1798761600,
          },
        ],
      });
    },
  );
  assert.equal(q.windows.length, 1);
  assert.equal(q.windows[0].unit, "credits");
  assert.equal(q.windows[0].amount, 46.18);
  assert.equal(q.windows[0].limit, 1000);
  assert.equal(q.windows[0].resetsAt, 1798761600000);
  assert.equal(q.note, "KIRO STUDENT");
});
test("HTTP authentication error is redacted", async () => {
  await assert.rejects(
    readQuota(
      { provider: "kimi", secret: "super-private" },
      async () => new Response("super-private", { status: 401 }),
    ),
    (e) =>
      e instanceof Error &&
      !e.message.includes("super-private") &&
      e.message.includes("登录"),
  );
});
test("OpenCode Go retains independent windows", async () => {
  const q = await readQuota(
    { provider: "opencode-go", secret: "x" },
    async () =>
      Response.json({
        usage: {
          rolling: { percent: 20, status: "ok" },
          weekly: { percent: 100, status: "rate-limited" },
        },
      }),
  );
  assert.deepEqual(
    q.windows.map((w) => w.remaining),
    [80, 0],
  );
});
test("GLM uses raw authorization and correct global endpoint", async () => {
  const q = await readQuota({ provider: "zai", secret: "x" }, async (u, o) => {
    assert.equal(String(u), "https://api.z.ai/api/monitor/usage/quota/limit");
    assert.equal(new Headers(o?.headers).get("Authorization"), "x");
    return Response.json({
      success: true,
      data: { limits: [{ type: "TOKENS_LIMIT", percentage: 30, unit: 6 }] },
    });
  });
  assert.equal(q.windows[0].remaining, 70);
});
