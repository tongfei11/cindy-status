import { PROVIDERS, type ProviderId } from "../providers.js";
import type { Account, Reading } from "../service.js";

export interface BridgeUsageWindow {
  label: string;
  raw_label: string;
  remaining: number;
  resets_at: number | null;
}

export interface BridgeUsageAccountV2 {
  id: string;
  provider: ProviderId;
  provider_name: string;
  name: string;
  status: Reading["status"];
  stale: boolean;
  updated_at: number | null;
  error: string | null;
  balance: string | null;
  note: string | null;
  windows: BridgeUsageWindow[];
}

export interface BridgeUsageV2Payload {
  schema_version: 2;
  fetched_at: number;
  accounts: BridgeUsageAccountV2[];
}

export interface BridgeLegacyWindow {
  label: string;
  remaining: number;
  resets_at: number | null;
}

export interface BridgeLegacyUsagePayload {
  windows: BridgeLegacyWindow[];
  fetched_at: number;
  accounts: BridgeUsageAccountV2[];
}

const providerNames = new Map<ProviderId, string>(
  PROVIDERS.map((p) => [p.id, p.name]),
);

const SHORT_LABELS: Record<string, string> = {
  主窗口: "5小时",
  "5 小时": "5小时",
  周窗口: "7天",
  每周: "7天",
  滚动窗口: "滚动",
  每月总量: "月总量",
  每月代码: "月代码",
  每月: "每月",
};

export function shortWindowLabel(_provider: ProviderId, label: string): string {
  return SHORT_LABELS[label] || label;
}

function roundRemaining(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function toSeconds(ms: number | null | undefined): number | null {
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0
    ? Math.floor(ms / 1000)
    : null;
}

export function buildUsageV2(
  accounts: Account[],
  readings: Map<string, Reading>,
  nowMs = Date.now(),
): BridgeUsageV2Payload {
  const mapped: BridgeUsageAccountV2[] = accounts
    .filter((a) => a.enabled)
    .map((a) => {
      const reading = readings.get(a.id) || { status: "idle" as const };
      const providerName = providerNames.get(a.provider) || a.provider;
      const windows: BridgeUsageWindow[] = (reading.quota?.windows || []).map(
        (w) => ({
          label: shortWindowLabel(a.provider, w.label),
          raw_label: w.label,
          remaining: roundRemaining(w.remaining),
          resets_at: toSeconds(w.resetsAt),
        }),
      );
      return {
        id: a.id,
        provider: a.provider,
        provider_name: providerName,
        name: a.name,
        status: reading.status,
        stale: reading.status === "error",
        updated_at: toSeconds(reading.updatedAt),
        error:
          reading.status === "error" ? reading.error || "查询失败" : null,
        balance: reading.quota?.balance ?? null,
        note: reading.quota?.note ?? null,
        windows,
      };
    });

  return {
    schema_version: 2,
    fetched_at: Math.floor(nowMs / 1000),
    accounts: mapped,
  };
}

export function buildLegacyUsage(
  accounts: Account[],
  readings: Map<string, Reading>,
  query: { provider?: string; account?: string; scope?: string } = {},
  nowMs = Date.now(),
): BridgeLegacyUsagePayload {
  const enabled = accounts.filter((a) => a.enabled);
  let matched: Account[];
  let isFallbackNonCodex = false;

  if (query.account) {
    matched = enabled.filter((a) => a.id === query.account);
  } else if (query.provider) {
    matched = enabled.filter((a) => a.provider === query.provider);
  } else if (query.scope === "all") {
    matched = enabled;
  } else {
    const codex = enabled.filter((a) => a.provider === "codex");
    if (codex.length > 0) {
      matched = codex;
    } else {
      matched = enabled;
      isFallbackNonCodex = true;
    }
  }

  const shouldPrefix =
    matched.length > 1 ||
    (isFallbackNonCodex && matched.length > 0);

  const windows: BridgeLegacyWindow[] = [];
  const updatedTimes: number[] = [];

  for (const a of matched) {
    const reading = readings.get(a.id);
    if (typeof reading?.updatedAt === "number" && reading.updatedAt > 0) {
      updatedTimes.push(reading.updatedAt);
    }
    for (const w of reading?.quota?.windows || []) {
      const short = shortWindowLabel(a.provider, w.label);
      const label = shouldPrefix ? `${a.name} · ${short}` : short;
      windows.push({
        label,
        remaining: roundRemaining(w.remaining),
        resets_at: toSeconds(w.resetsAt),
      });
    }
  }

  const fetchedAt = updatedTimes.length
    ? Math.floor(Math.max(...updatedTimes) / 1000)
    : Math.floor(nowMs / 1000);

  return {
    windows,
    fetched_at: fetchedAt,
    accounts: buildUsageV2(accounts, readings, nowMs).accounts,
  };
}
