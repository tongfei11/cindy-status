import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverLocalAccounts } from "../src/discovery.ts";
test("finds default and named Codex logins without exposing tokens; skips invalid profiles", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "quota-discovery-"));
  try {
    for (const name of [".codex", ".codex-work", ".codex-bad"])
      await mkdir(path.join(home, name));
    for (const name of [".codex", ".codex-work"])
      await writeFile(
        path.join(home, name, "auth.json"),
        JSON.stringify({
          tokens: { access_token: "secret-token", account_id: name },
        }),
      );
    await writeFile(path.join(home, ".codex-bad/auth.json"), "{}");
    const rows = await discoverLocalAccounts({
      home,
      env: {},
      findCli: async () => null,
    });
    assert.equal(rows.length, 2);
    assert.ok(!JSON.stringify(rows).includes("secret-token"));
    assert.ok(rows.every((r) => r.provider === "codex"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
