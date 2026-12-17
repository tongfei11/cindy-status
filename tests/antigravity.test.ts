import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseAntigravityReport, readAntigravity } from "../src/antigravity.ts";

const report = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              window: "5h",
              remaining_fraction: 0.4567,
              reset_time: "2026-12-01T00:00:00Z",
            },
            { window: "weekly", remaining_fraction: 0 },
            { window: "monthly", remaining_fraction: 1 },
            { window: "invalid", remaining_fraction: 2 },
            { window: "disabled", remaining_fraction: 1, disabled: true },
          ],
        },
      ],
    },
  },
  num_turns: 0,
};

test("Antigravity preserves zero, fractional and full quotas without inventing reset times", () => {
  assert.deepEqual(parseAntigravityReport(report), {
    windows: [
      {
        label: "Gemini Models · 5h",
        remaining: 45.67,
        resetsAt: Date.parse("2026-12-01T00:00:00Z"),
      },
      { label: "Gemini Models · weekly", remaining: 0, resetsAt: null },
      { label: "Gemini Models · monthly", remaining: 100, resetsAt: null },
    ],
  });
});

test("Antigravity accepts only a successful usage command with zero model turns", () => {
  assert.equal(parseAntigravityReport({ ...report, num_turns: 1 }), null);
  assert.equal(
    parseAntigravityReport({ ...report, num_turns: undefined }),
    null,
  );
  assert.equal(parseAntigravityReport({ ...report, status: "FAILURE" }), null);
  assert.equal(
    parseAntigravityReport({
      ...report,
      command: { ...report.command, name: "prompt" },
    }),
    null,
  );
  assert.equal(parseAntigravityReport(null), null);
  assert.equal(
    parseAntigravityReport({ ...report, command: { name: "usage", data: {} } }),
    null,
  );
});

test("Antigravity rejects unsupported manual tokens without exposing them", async () => {
  await assert.rejects(
    () => readAntigravity({ token: "FAKE_SECRET_TOKEN" }),
    (error: Error) =>
      !error.message.includes("FAKE_SECRET_TOKEN") &&
      error.message.includes("不支持"),
  );
});

test("Antigravity reads a fake CLI and keeps command failures redacted", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cindy-status-agy-test-"),
  );
  const executablePath = path.join(directory, "agy");
  try {
    await writeFile(
      executablePath,
      `#!/bin/sh\ncat <<'RESULT'\n${JSON.stringify(report)}\nRESULT\n`,
    );
    await chmod(executablePath, 0o700);
    const reading = await readAntigravity({ executablePath });
    assert.deepEqual(reading.windows, parseAntigravityReport(report)?.windows);

    await writeFile(
      executablePath,
      "#!/bin/sh\necho FAKE_SECRET_TOKEN >&2\nexit 1\n",
    );
    await assert.rejects(
      () => readAntigravity({ executablePath }),
      (error: Error) =>
        !error.message.includes("FAKE_SECRET_TOKEN") &&
        error.message.includes("额度暂不可用"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
