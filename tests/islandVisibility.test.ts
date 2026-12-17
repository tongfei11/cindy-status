import test from "node:test";
import assert from "node:assert/strict";
import { IslandHost } from "../src/island.js";
import type { Account } from "../src/service.js";

test("island shows at most five enabled, unhidden accounts", () => {
  const host = new IslandHost("/tmp/unused-island", () => {}, () => {}, () => {}, () => {});
  host.enabled = false;
  const accounts: Account[] = Array.from({ length: 7 }, (_, index) => ({
    id: `account-${index}`,
    provider: "codex",
    name: `Codex ${index + 1}`,
    enabled: index !== 5,
    islandHidden: index === 1,
    badge: index + 1,
  }));
  host.update(accounts, new Map());
  assert.deepEqual(
    host.islandAccounts().map((a) => a.id),
    ["account-0", "account-2", "account-3", "account-4", "account-6"],
  );
  assert.equal(IslandHost.maxVisibleAccounts, 5);
});

test("island hides on notched display by default when external monitor disconnects", () => {
  const host = new IslandHost("/tmp/unused-island", () => {}, () => {}, () => {}, () => {});
  host.enabled = false;
  assert.equal(host.hideOnNotch, true);

  const notch = { displayId: 1, isMain: true, hasNotch: true };
  const external = { displayId: 2, isMain: false, hasNotch: false };

  // Specified external display connected -> show on external.
  host.displayId = 2;
  assert.equal(host.selectDisplay([notch, external])?.displayId, 2);

  // Specified external display disconnected, only notch remains -> hide.
  assert.equal(host.selectDisplay([notch]), null);

  // Explicitly specifying the notch screen while hideOnNotch=true -> hide.
  host.displayId = 1;
  assert.equal(host.selectDisplay([notch, external]), null);

  // Auto-select with notch as main and external connected -> pick external.
  host.displayId = null;
  assert.equal(host.selectDisplay([notch, external])?.displayId, 2);

  // Auto-select with only notch -> hide.
  assert.equal(host.selectDisplay([notch]), null);

  // Disabling hideOnNotch restores display on notch screen.
  host.hideOnNotch = false;
  assert.equal(host.selectDisplay([notch])?.displayId, 1);
  host.displayId = 2;
  assert.equal(host.selectDisplay([notch])?.displayId, 1);
});

test("screen updates restore the selected external panel after hiding on a notch", () => {
  const host = new IslandHost("/tmp/unused-island", () => {}, () => {}, () => {}, () => {});
  host.displayId = 2;
  const frames: number[][] = [];
  Object.assign(host, { child: { stdin: { write(line: string) {
    frames.push(JSON.parse(line).frames.map((f: { displayId: number }) => f.displayId));
  } } } });
  const laptop = { displayId: 1, hasNotch: true };
  const monitor = { displayId: 2, hasNotch: false, frame: { x: 1470, y: 0, width: 2560, height: 1440 } };
  for (const screens of [[laptop, monitor], [laptop], [laptop, monitor]]) {
    host["event"]({ type: "screen-metrics", screens });
    assert.deepEqual(host.screens().map(s => s.id), screens.map(s => s.displayId));
  }
  assert.deepEqual(frames, [[2], [], [2]]);
});
