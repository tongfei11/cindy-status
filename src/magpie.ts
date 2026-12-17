import {
  PROVIDERS,
  QueryError,
  type Meter,
  type ProviderId,
  type Quota,
} from "./providers.js";

export const DEFAULT_MAGPIE_URL = "http://127.0.0.1:3425";

export interface MagpieAccount {
  provider: ProviderId;
  providerName: string;
  user: string;
  name: string;
  plan: string;
  index: number;
  quota: Quota;
  readAt?: number;
  error?: string;
}

const windowLabels: Record<string, string> = {
  "5 hours": "5 小时",
  "7 days": "每周",
  "Total credits": "总积分",
  Credits: "积分",
  "Add-on credits": "加量积分",
  今日积分: "今日积分",
  永久积分: "永久积分",
};

function windowLabel(name: unknown): string {
  const raw = String(name || "").trim();
  if (!raw) return "额度";
  if (windowLabels[raw]) return windowLabels[raw];
  return (
    raw
      .replace(/\s*·\s*7 days$/i, " · 每周")
      .replace(/\s*·\s*5 hours$/i, " · 5 小时")
      .replace(/\s*·\s*7\s*d$/i, " · 7 天")
      .replace(/\s*·\s*5\s*h$/i, " · 5 小时") || "额度"
  );
}

/** Providers that Magpie marks as read-on-ask, throttled per gateway URL. */
const lastAskedAt = new Map<string, number>();
export const MAGPIE_REFRESH_INTERVAL_MS = 5 * 60_000;

async function refreshProvider(
  fetcher: typeof fetch,
  baseUrl: string,
  provider: string,
) {
  const url = `${baseUrl.replace(/\/$/, "")}/v1/magpie/quotas/refresh?provider=${encodeURIComponent(provider)}`;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new QueryError("network", "Magpie 额度刷新失败");
  }
  if (!response.ok)
    throw new QueryError("network", `Magpie 额度刷新失败（HTTP ${response.status}）`);
  const payload = await response.json().catch(() => null);
  if (!Array.isArray(payload?.data))
    throw new QueryError("response", "Magpie 额度刷新响应无效");
  return payload.data as any[];
}

async function fetchQuotas(fetcher: typeof fetch, baseUrl: string) {
  let response: Response;
  try {
    response = await fetcher(`${baseUrl.replace(/\/$/, "")}/v1/magpie/quotas`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new QueryError("network", "Magpie 网关未启动或无法连接");
  }
  if (!response.ok)
    throw new QueryError(
      "network",
      `Magpie 网关不可用（HTTP ${response.status}）`,
    );
  const payload = await response.json().catch(() => {
    throw new QueryError("response", "Magpie 额度响应无效");
  });
  if (!Array.isArray(payload?.data))
    throw new QueryError("response", "Magpie 额度响应无效");
  return payload.data as any[];
}

function quotaFromEntry(entry: any): Quota {
  const rawWindows = Array.isArray(entry?.windows) ? entry.windows : [];
  // Some providers (Antigravity) report their real quota windows as `aside`;
  // only fall back to them when there is no primary window to show.
  const primary = rawWindows.filter((w: any) => w && w.aside !== true);
  const source = primary.length
    ? primary
    : rawWindows.filter(
        (w: any) =>
          w &&
          w.text !== true &&
          Number.isFinite(
            Number(w.remaining !== undefined ? w.remaining : w.used),
          ),
      );
  const windows: (Meter & { display?: string })[] = source.map((w: any) => ({
    label: windowLabel(w.name),
    remaining: Math.max(
      0,
      Math.min(
        100,
        Number(
          w.remaining !== undefined ? w.remaining : 100 - Number(w.used ?? 0),
        ),
      ),
    ),
    resetsAt: w.resetsAt ? Date.parse(w.resetsAt) || null : null,
    display: typeof w.display === "string" ? w.display : undefined,
    ...(typeof w.unit === "string" &&
    Number.isFinite(Number(w.limit)) &&
    Number(w.limit) > 0
      ? {
          unit: w.unit,
          amount: Number.isFinite(Number(w.amount)) ? Number(w.amount) : 0,
          limit: Number(w.limit),
        }
      : {}),
  }));
  let note = windows
    .filter((w: Meter & { display?: string }) => w.display)
    .map((w: Meter & { display?: string }) => `${w.label}：${w.display}`)
    .join(" · ");
  if (!note && !windows.length) {
    const plan = typeof entry?.plan === "string" ? entry.plan.trim() : "";
    const asideText = rawWindows
      .filter(
        (w: any) =>
          w &&
          w.aside === true &&
          typeof w.display === "string" &&
          w.display.trim(),
      )
      .slice(0, 2)
      .map((w: any) => `${String(w.name || "").trim()}：${w.display.trim()}`)
      .join(" · ");
    note = [plan, asideText].filter(Boolean).join(" · ");
  }
  return {
    windows,
    balance: typeof entry?.balance === "string" ? entry.balance : undefined,
    note: note || undefined,
  };
}

export function magpieAccountKey(
  provider: ProviderId,
  user: string,
  index: number,
) {
  return `magpie:${provider}:${index}:${user}`;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value))
    return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const numeric = Number(text);
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function providerLevelErrors(entries: any[]): Map<string, string> {
  const errors = new Map<string, string>();
  for (const entry of entries) {
    const provider = String(entry?.provider || "").trim();
    const error =
      typeof entry?.error === "string" && entry.error.trim()
        ? entry.error.trim()
        : "";
    const entryUser = String(entry?.user || entry?.alias || "").trim();
    if (provider && error && !entryUser) errors.set(provider, error);
  }
  return errors;
}

export async function listMagpieAccounts(
  fetcher: typeof fetch = fetch,
  baseUrl = DEFAULT_MAGPIE_URL,
  now = Date.now,
): Promise<MagpieAccount[]> {
  let entries = await fetchQuotas(fetcher, baseUrl);
  const firstErrors = providerLevelErrors(entries);
  const deferred = [
    ...new Set([
      ...entries
        .filter(
          (entry) =>
            entry &&
            (entry.readWhenAsked === true || entry.readDeferred === true),
        )
        .map((entry) => String(entry.provider || "").trim())
        .filter(Boolean),
      // A provider that only shows an error card (e.g. an account mismatch)
      // must still be retried so it can recover on its own.
      ...firstErrors.keys(),
    ]),
  ];
  let refreshed = false;
  for (const provider of deferred) {
    const key = `${baseUrl.replace(/\/$/, "")}|${provider}`;
    const stamp = lastAskedAt.get(key) ?? 0;
    if (now() - stamp < MAGPIE_REFRESH_INTERVAL_MS) continue;
    lastAskedAt.set(key, now());
    try {
      await refreshProvider(fetcher, baseUrl, provider);
      refreshed = true;
    } catch {
      // Keep the cached entries; the next poll retries after the cooldown.
    }
  }
  // The refresh response is the raw card format; reload the normalized quota
  // list so every provider keeps its computed `remaining` values.
  if (refreshed) entries = await fetchQuotas(fetcher, baseUrl);
  const providerErrors = providerLevelErrors(entries);
  const counters = new Map<string, number>();
  const accounts = entries
    .map((entry): MagpieAccount | null => {
      const rawProvider = String(entry?.provider || "").trim();
      if (!rawProvider) return null;
      const known = PROVIDERS.find((p) => p.id === rawProvider);
      const provider: ProviderId = known?.id || rawProvider;
      const user = String(
        entry?.user || entry?.alias || entry?.name || rawProvider,
      ).trim();
      if (!user) return null;
      const alias = typeof entry?.alias === "string" ? entry.alias.trim() : "";
      const index = counters.get(provider) || 0;
      counters.set(provider, index + 1);
      const error =
        typeof entry?.error === "string" && entry.error.trim()
          ? entry.error.trim()
          : providerErrors.get(rawProvider);
      const readAt = parseTimestamp(entry?.readAt ?? entry?.asOf);
      return {
        provider,
        providerName: String(entry?.name || known?.name || rawProvider).trim(),
        user,
        name: alias || user,
        plan: String(entry?.plan || entry?.kind || ""),
        index,
        quota: quotaFromEntry(entry),
        readAt,
        error,
      };
    })
    .filter((a): a is MagpieAccount => !!a);
  return sortMagpieAccounts(
    accounts.filter((a) => a.quota.windows.length > 0),
  );
}

/**
 * Groups accounts by provider (keeping first-appearance provider order) and
 * sorts each group by display name, case-insensitively. Ties keep input order.
 * `index` is left untouched: it is the raw gateway position used for lookups.
 */
export function sortMagpieAccounts(accounts: MagpieAccount[]): MagpieAccount[] {
  const providerOrder = new Map<string, number>();
  for (const a of accounts)
    if (!providerOrder.has(a.provider))
      providerOrder.set(a.provider, providerOrder.size);
  return accounts
    .map((a, i) => ({ a, i }))
    .sort(
      (x, y) =>
        providerOrder.get(x.a.provider)! - providerOrder.get(y.a.provider)! ||
        x.a.name.localeCompare(y.a.name, undefined, { sensitivity: "base" }) ||
        x.i - y.i,
    )
    .map(({ a }) => a);
}

export async function readMagpieQuota(
  config: { provider: ProviderId; magpieUser?: string; magpieIndex?: number },
  fetcher: typeof fetch = fetch,
  baseUrl = DEFAULT_MAGPIE_URL,
): Promise<Quota> {
  const entries = await fetchQuotas(fetcher, baseUrl);
  const provider = String(config.provider || "").trim();
  const user = config.magpieUser;
  const index = config.magpieIndex || 0;
  let seen = 0;
  const entry = entries.find((entry) => {
    if (String(entry?.provider || "").trim() !== provider) return false;
    if (seen++ !== index) return false;
    const entryUser = String(
      entry?.user || entry?.alias || entry?.name || provider,
    ).trim();
    return !user || entryUser === user;
  });
  if (!entry)
    throw new QueryError("response", "Magpie 账号已变化，等待自动同步");
  const quota = quotaFromEntry(entry);
  if (
    typeof entry?.error === "string" &&
    entry.error.trim() &&
    !quota.windows.length &&
    !quota.balance
  ) {
    throw new QueryError("response", entry.error.trim());
  }
  return quota;
}
