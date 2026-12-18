// Compare both implementations against one read-only snapshot without logging account data.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { listMagpieAccounts, DEFAULT_MAGPIE_URL } from "../src/magpie.ts";
import { islandQuotaText } from "../src/islandQuota.ts";

const response = await fetch(DEFAULT_MAGPIE_URL + "/v1/magpie/quotas", {
  signal: AbortSignal.timeout(5000),
});
assert(response.ok);
const snapshot = await response.json();
const original = await listMagpieAccounts(async () => Response.json(snapshot));
const native = JSON.parse(execFileSync("dist/swift/test-magpie", ["--compare"], {
  input: JSON.stringify(snapshot.data),
}));
assert.equal(native.length, original.length);
for (const [i, account] of original.entries()) {
  const expected = [account.provider, account.name, islandQuotaText(account.provider, account.quota)];
  assert(expected.every((value, j) => value === native[i][j]), "Quota mismatch at index " + i);
}
console.log("Matched accounts:", native.length);
