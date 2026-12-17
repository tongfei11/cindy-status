import test from "node:test";
import assert from "node:assert/strict";
import {
  listMagpieAccounts,
  readMagpieQuota,
  sortMagpieAccounts,
} from "../src/magpie.js";

const entries = [
  {
    provider: "codex",
    user: "one@example.com",
    plan: "plus",
    windows: [
      { name: "5 hours", remaining: 95, resetsAt: "2026-12-03T14:03:25+08:00" },
      { name: "7 days", remaining: 84, resetsAt: "2026-12-09T20:02:03+08:00" },
      { name: "Image generation", remaining: 100, aside: true },
    ],
  },
  {
    provider: "codex",
    user: "two@example.com",
    plan: "plus",
    windows: [{ name: "5 hours", remaining: 42, resetsAt: null }],
  },
  {
    provider: "kiro",
    user: "kiro@example.com",
    plan: "Kiro Free",
    windows: [
      {
        name: "Credits",
        remaining: 80.34,
        resetsAt: "2027-01-01T00:00:00Z",
        display: "9.83 / 50",
      },
    ],
  },
  {
    provider: "loomy",
    user: "demo-account",
    plan: "个人",
    windows: [
      {
        name: "今日积分",
        remaining: 85.44,
        resetsAt: "2026-12-03T16:05:00Z",
        display: "4272 / 5000 积分",
      },
      { name: "永久积分", remaining: 100, display: "20000 积分", aside: true },
    ],
    balance: "24272 积分",
  },
];

function fetcher() {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: entries }),
  } as any);
}

test("Magpie account discovery assigns stable provider indices", async () => {
  const rows = await listMagpieAccounts(fetcher as any);
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.filter((r) => r.provider === "codex").map((r) => r.index),
    [0, 1],
  );
  assert.equal(rows[2].provider, "kiro");
  assert.equal(rows[3].quota.balance, "24272 积分");
});

test("Magpie quota conversion drops aside windows and keeps exact displays", async () => {
  const rows = await listMagpieAccounts(fetcher as any);
  const loomy = rows.find((r) => r.provider === "loomy")!;
  assert.equal(loomy.quota.windows.length, 1);
  assert.equal(loomy.quota.windows[0].label, "今日积分");
  assert.equal(loomy.quota.windows[0].display, "4272 / 5000 积分");
  assert.match(loomy.quota.note!, /4272 \/ 5000 积分/);
  assert.equal(loomy.quota.windows[0].resetsAt, Date.parse("2026-12-03T16:05:00Z"));
});

test("Magpie account refresh selects a specific provider account", async () => {
  const quota = await readMagpieQuota(
    { provider: "codex", magpieUser: "two@example.com", magpieIndex: 1 },
    fetcher as any,
  );
  assert.equal(quota.windows.length, 1);
  assert.equal(quota.windows[0].remaining, 42);
});

test("Magpie preserves all added providers including plugins, aliases, and errors", async () => {
  const customEntries = [
    {
      provider: "qoder-cn",
      name: "Qoder CN",
      user: "01a21580-9a0f-72cf-a26a-2567172b6610",
      alias: "demo-account",
      plan: "personal_professional_trial",
      windows: [
        {
          name: "Total credits",
          remaining: 46.25,
          display: "215 / 400 credits",
          resetsAt: "2026-12-17T02:29:17.203Z",
        },
      ],
    },
    {
      provider: "qwenwork",
      name: "QwenWork",
      user: "示例用户",
      plan: "个人免费版",
      windows: [],
      error: "QwenWork: the account reports no credits",
    },
    {
      provider: "custom-plugin",
      name: "Custom Plugin",
      user: "me@example.com",
      plan: "Pro",
      windows: [],
    },
  ];
  const customFetcher = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: customEntries }),
    } as any);
  const rows = await listMagpieAccounts(customFetcher as any);
  // Accounts with no quota windows are dropped from the picker.
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "qoder-cn");
  assert.equal(rows[0].name, "demo-account");
  assert.equal(rows[0].providerName, "Qoder CN");
  assert.equal(rows[0].quota.windows[0].label, "总积分");
});

function fetcherFor(data: any[]) {
  return (() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data }),
    } as any)) as any;
}

const win = [{ name: "5 hours", remaining: 50 }];

test("Magpie drops empty accounts but keeps aside-only quota windows", async () => {
  const rows = await listMagpieAccounts(
    fetcherFor([
      { provider: "codex", user: "empty@x", windows: [] },
      { provider: "codex", user: "aside@x", windows: [{ name: "A", remaining: 1, aside: true }] },
      { provider: "codex", user: "ok@x", windows: win },
      { provider: "kiro", user: "err@x", windows: [], error: "boom" },
    ]),
  );
  assert.deepEqual(rows.map((r) => r.user), ["aside@x", "ok@x"]);
  // index stays the raw gateway position within the provider.
  assert.equal(rows[1].index, 2);
});

test("Magpie triggers read-on-ask providers and surfaces Antigravity pools", async () => {
  const baseUrl = "http://magpie.test";
  const calls: string[] = [];
  let refreshed = false;
  const stale = [
    {
      provider: "agy-cli",
      name: "Antigravity (local agy CLI)",
      user: "me@example.com",
      plan: "Google AI Pro",
      readDeferred: true,
      readWhenAsked: true,
      windows: [
        { name: "Gemini · 7 days", remaining: 60, resetsAt: "2026-12-20T15:44:16Z", aside: true },
        { name: "Gemini · 5 hours", remaining: 90, aside: true },
      ],
    },
  ];
  const fresh = [
    {
      ...stale[0],
      windows: [
        { name: "Gemini · 7 days", remaining: 75, resetsAt: "2026-12-20T15:44:16Z", aside: true },
        { name: "Gemini · 5 hours", remaining: 100, aside: true },
      ],
    },
  ];
  const askFetcher = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method || "GET"} ${url}`);
    if ((init?.method || "GET") === "POST") {
      assert.match(url, /\/v1\/magpie\/quotas\/refresh\?provider=agy-cli$/);
      refreshed = true;
      return Response.json({ data: fresh });
    }
    return Response.json({ data: refreshed ? fresh : stale });
  }) as any;
  const rows = await listMagpieAccounts(askFetcher, baseUrl, () => 1_000_000);
  assert.deepEqual(calls, [
    `GET ${baseUrl}/v1/magpie/quotas`,
    `POST ${baseUrl}/v1/magpie/quotas/refresh?provider=agy-cli`,
    `GET ${baseUrl}/v1/magpie/quotas`,
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "agy-cli");
  assert.equal(rows[0].quota.windows.length, 2);
  assert.equal(rows[0].quota.windows[0].label, "Gemini · 每周");
  assert.equal(rows[0].quota.windows[0].remaining, 75);
  assert.equal(rows[0].quota.windows[1].label, "Gemini · 5 小时");
  // Within the cooldown, the next poll only reads cached quotas.
  calls.length = 0;
  await listMagpieAccounts(askFetcher, baseUrl, () => 1_000_000 + 60_000);
  assert.deepEqual(calls, [`GET ${baseUrl}/v1/magpie/quotas`]);
});

test("Magpie attaches provider-level error cards to cached accounts", async () => {
  const rows = await listMagpieAccounts(
    fetcherFor([
      {
        provider: "agy-cli",
        name: "Antigravity (local agy CLI)",
        user: "me@example.com",
        windows: [{ name: "Gemini · 7 days", remaining: 75, aside: true }],
      },
      {
        provider: "agy-cli",
        name: "Antigravity (local agy CLI)",
        windows: [],
        error: "agy is signed in to another account",
      },
    ]),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quota.windows[0].label, "Gemini · 每周");
  assert.equal(rows[0].error, "agy is signed in to another account");
});

test("Magpie retries an error-only provider after the cooldown", async () => {
  const baseUrl = "http://magpie-retry.test";
  const calls: string[] = [];
  let ok = false;
  const retryFetcher = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method || "GET"} ${url}`);
    if ((init?.method || "GET") === "POST") {
      assert.match(url, /\/v1\/magpie\/quotas\/refresh\?provider=agy-cli$/);
      ok = true;
      return Response.json({ data: [] });
    }
    return Response.json({
      data: ok
        ? [
            {
              provider: "agy-cli",
              user: "me@example.com",
              readAt: "2026-12-16T09:00:00+08:00",
              windows: [{ name: "Gemini · 5 hours", remaining: 80, aside: true }],
            },
          ]
        : [
            {
              provider: "agy-cli",
              name: "Antigravity (local agy CLI)",
              windows: [],
              error: "agy is signed in to another account",
            },
          ],
    });
  }) as any;
  const rows = await listMagpieAccounts(retryFetcher, baseUrl, () => 2_000_000);
  assert.deepEqual(calls, [
    `GET ${baseUrl}/v1/magpie/quotas`,
    `POST ${baseUrl}/v1/magpie/quotas/refresh?provider=agy-cli`,
    `GET ${baseUrl}/v1/magpie/quotas`,
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quota.windows[0].label, "Gemini · 5 小时");
  assert.equal(rows[0].readAt, Date.parse("2026-12-16T09:00:00+08:00"));
});

test("Magpie falls back to 额度 when a window has no name", async () => {
  const rows = await listMagpieAccounts(
    fetcherFor([
      { provider: "kiro", user: "k@x", windows: [{ name: "", remaining: 50 }] },
    ]),
  );
  assert.equal(rows[0].quota.windows[0].label, "额度");
});

test("Magpie parses numeric epoch seconds and milliseconds for readAt", async () => {
  const ms = Date.parse("2026-12-16T09:00:00Z");
  const rows = await listMagpieAccounts(
    fetcherFor([
      {
        provider: "codex",
        user: "ms@x",
        readAt: ms,
        windows: [{ name: "5 hours", remaining: 10 }],
      },
      {
        provider: "kiro",
        user: "sec@x",
        readAt: ms / 1000,
        windows: [{ name: "Credits", remaining: 10 }],
      },
    ]),
  );
  const byUser = Object.fromEntries(rows.map((r) => [r.user, r.readAt]));
  assert.equal(byUser["ms@x"], ms);
  assert.equal(byUser["sec@x"], ms);
});

test("Magpie ignores text-only aside status windows when checking quota fallback", async () => {
  const rows = await listMagpieAccounts(
    fetcherFor([
      {
        provider: "ai-studio",
        user: "me@example.com",
        windows: [
          { name: "Proxy exit", remaining: 100, display: "http://127.0.0.1:7890", text: true, aside: true },
          { name: "Admin page", remaining: 100, display: "Ready", text: true, aside: true },
        ],
      },
      {
        provider: "agy-cli",
        user: "me@example.com",
        windows: [
          { name: "Gemini · 5 hours", remaining: 80, aside: true },
        ],
      },
    ]),
  );
  assert.deepEqual(
    rows.map((r) => r.provider),
    ["agy-cli"],
  );
});

test("Magpie sorts accounts by name within provider, case-insensitive, keeping raw index", async () => {
  const rows = await listMagpieAccounts(
    fetcherFor([
      { provider: "codex", user: "charlie", windows: win },
      { provider: "codex", user: "Alpha", windows: win },
      { provider: "codex", user: "bravo", windows: win },
    ]),
  );
  assert.deepEqual(rows.map((r) => r.name), ["Alpha", "bravo", "charlie"]);
  assert.deepEqual(rows.map((r) => r.index), [1, 2, 0]);
  const quota = await readMagpieQuota(
    { provider: "codex", magpieUser: rows[0].user, magpieIndex: rows[0].index },
    fetcherFor([
      { provider: "codex", user: "charlie", windows: win },
      { provider: "codex", user: "Alpha", windows: [{ name: "5 hours", remaining: 7 }] },
    ]),
  );
  assert.equal(quota.windows[0].remaining, 7);
});

test("Magpie preserves first-appearance provider order and stable ties", async () => {
  const rows = await listMagpieAccounts(
    fetcherFor([
      { provider: "kiro", user: "z", windows: win },
      { provider: "codex", user: "b", windows: win },
      { provider: "kiro", user: "a", windows: win },
      { provider: "codex", user: "u1", alias: "Same", windows: win },
      { provider: "codex", user: "u2", alias: "same", windows: win },
    ]),
  );
  assert.deepEqual(
    rows.map((r) => `${r.provider}:${r.user}`),
    ["kiro:a", "kiro:z", "codex:b", "codex:u1", "codex:u2"],
  );
});

test("sortMagpieAccounts does not mutate its input", () => {
  const mk = (provider: string, name: string, index: number) =>
    ({ provider, providerName: provider, user: name, name, plan: "", index, quota: { windows: [] } }) as any;
  const input = [mk("p", "b", 0), mk("p", "a", 1)];
  const out = sortMagpieAccounts(input);
  assert.deepEqual(out.map((a) => a.name), ["a", "b"]);
  assert.deepEqual(input.map((a) => a.name), ["b", "a"]);
});
