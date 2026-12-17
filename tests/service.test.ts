import { test } from "node:test";
import assert from "node:assert/strict";
import { QuotaService, validateAccount } from "../src/service.ts";
const account = () => ({
  id: "a",
  provider: "kimi" as const,
  name: "Kimi",
  enabled: true,
});
test("failure retains last reading, respects backoff and never exposes secret errors", async () => {
  let now = 1000000,
    fail = false;
  const s = new QuotaService(
    [account()],
    async () => {
      if (fail) throw Error("secret");
      return { windows: [{ label: "x", remaining: 40, resetsAt: null }] };
    },
    (x) => x,
    () => {},
    () => now,
  );
  await s.refresh("a", true);
  now += 20000;
  fail = true;
  await s.refresh("a", true);
  assert.equal(s.readings.get("a")?.quota?.windows[0].remaining, 40);
  assert.ok(!s.readings.get("a")?.error?.includes("secret"));
  const retry = s.readings.get("a")?.retryAt;
  now += 20000;
  await s.refresh("a", true);
  assert.equal(s.readings.get("a")?.retryAt, retry);
});
test("changed credentials invalidate pending query and never leak encrypted data", async () => {
  let resolve: any;
  const a = { ...account(), encryptedSecret: "private" };
  const s = new QuotaService(
    [a],
    () => new Promise((r) => (resolve = r)),
    (x) => x,
    () => {},
  );
  const p = s.refresh("a", true);
  s.invalidate("a");
  resolve({ windows: [{ label: "old", remaining: 90, resetsAt: null }] });
  await p;
  assert.equal(s.readings.get("a"), undefined);
  assert.equal("encryptedSecret" in s.snapshot()[0], false);
});
test("coalesces refreshes", async () => {
  let calls = 0;
  let resolve: any;
  const s = new QuotaService(
    [account()],
    () => {
      calls++;
      return new Promise((r) => (resolve = r));
    },
    (x) => x,
    () => {},
  );
  const a = s.refresh("a", true),
    b = s.refresh("a", true);
  assert.equal(calls, 1);
  resolve({ windows: [] });
  await Promise.all([a, b]);
});
test("rejects unknown sources and invalid config", () => {
  assert.throws(() => validateAccount({ provider: "custom-url" }));
  assert.throws(() => validateAccount({ provider: "kimi", cliPath: "x\n" }));
});
