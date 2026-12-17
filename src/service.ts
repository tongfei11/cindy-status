import { randomUUID } from "node:crypto";
import {
  PROVIDERS,
  QueryError,
  type AccountConfig,
  type Quota,
  type ProviderId,
} from "./providers.js";
export interface Account {
  id: string;
  provider: ProviderId;
  providerName?: string;
  name: string;
  enabled: boolean;
  badge?: number;
  islandHidden?: boolean;
  virtual?: boolean;
  credentialPath?: string;
  cliPath?: string;
  accountId?: string;
  magpieUser?: string;
  magpieIndex?: number;
  encryptedSecret?: string;
}
export interface Reading {
  quota?: Quota;
  updatedAt?: number;
  error?: string;
  status: "idle" | "refreshing" | "ready" | "error";
  retryAt?: number;
}
export class QuotaService {
  readonly readings = new Map<string, Reading>();
  private flights = new Map<string, Promise<void>>();
  private generations = new Map<string, number>();
  private failures = new Map<string, number>();
  private attempts = new Map<string, number>();
  constructor(
    public accounts: Account[],
    private query: (c: AccountConfig) => Promise<Quota>,
    private decrypt: (s: string) => string,
    private changed: () => void,
    private now = Date.now,
  ) {}
  invalidate(id: string) {
    this.generations.set(id, (this.generations.get(id) || 0) + 1);
    this.readings.delete(id);
    this.attempts.delete(id);
    this.failures.delete(id);
    this.changed();
  }
  async refresh(id: string, force = false) {
    const a = this.accounts.find((a) => a.id === id);
    if (!a?.enabled) return;
    const stamp = this.generations.get(id) || 0;
    const flightKey = `${id}:${stamp}`;
    if (this.flights.has(flightKey)) return this.flights.get(flightKey);
    const prior = this.readings.get(id);
    const now = this.now();
    // Manual refresh still respects server backoff and a short request cooldown.
    if (
      (prior?.retryAt || 0) > now ||
      now - (this.attempts.get(id) ?? -Infinity) < 15000
    )
      return;
    const nextReset = prior?.quota?.windows.some(
      (w) =>
        w.resetsAt && w.resetsAt <= now && w.resetsAt > (prior.updatedAt || 0),
    );
    if (
      !force &&
      !nextReset &&
      prior?.updatedAt &&
      now - prior.updatedAt < 180000
    )
      return;
    this.attempts.set(id, now);
    this.readings.set(id, { ...prior, status: "refreshing" });
    this.changed();
    const flight = (async () => {
      try {
        const quota = await this.query({
          ...a,
          secret: a.encryptedSecret
            ? this.decrypt(a.encryptedSecret)
            : undefined,
        });
        if (!this.current(id, stamp)) return;
        this.failures.delete(id);
        this.readings.set(id, {
          quota,
          updatedAt: this.now(),
          status: "ready",
        });
      } catch (error) {
        if (!this.current(id, stamp)) return;
        const failures = (this.failures.get(id) || 0) + 1;
        this.failures.set(id, failures);
        const delay =
          error instanceof QueryError && error.retryAfter
            ? error.retryAfter
            : Math.min(1800000, 60000 * 2 ** (failures - 1));
        // Only controlled application errors reach UI. Raw HTTP bodies, CLI stderr and credentials never do.
        const message =
          error instanceof QueryError
            ? error.message
            : a.provider === "antigravity"
              ? "Antigravity 查询失败，请检查 agy 登录、路径或版本"
              : "查询失败，请检查网络、登录或凭证；上次结果已保留";
        this.readings.set(id, {
          ...prior,
          status: "error",
          error: message,
          retryAt: this.now() + delay,
        });
      } finally {
        this.flights.delete(flightKey);
        this.changed();
      }
    })();
    this.flights.set(flightKey, flight);
    return flight;
  }
  private current(id: string, stamp: number) {
    return (
      this.accounts.some((a) => a.id === id && a.enabled) &&
      (this.generations.get(id) || 0) === stamp
    );
  }
  async refreshAll(force = false) {
    await Promise.allSettled(
      this.accounts.map((a) => this.refresh(a.id, force)),
    );
  }
  snapshot() {
    return this.accounts.map(({ encryptedSecret, ...a }) => ({
      ...a,
      hasSecret: !!encryptedSecret,
      reading: this.readings.get(a.id) || { status: "idle" },
    }));
  }
}
export function validateAccount(
  input: any,
): Omit<Account, "id" | "encryptedSecret"> {
  if (!input || !PROVIDERS.some((p) => p.id === input.provider))
    throw new Error("无效额度来源");
  const text = (k: string, max = 1024) => {
    const v = input[k];
    if (v === undefined || v === "") return undefined;
    if (typeof v !== "string" || v.length > max || /[\u0000-\u001f]/.test(v))
      throw new Error("配置字段无效");
    return v.trim();
  };
  return {
    provider: input.provider,
    name:
      text("name", 80) || PROVIDERS.find((p) => p.id === input.provider)!.name,
    enabled: input.enabled !== false,
    islandHidden: input.islandHidden === true,
    credentialPath: text("credentialPath"),
    cliPath: text("cliPath"),
    accountId: text("accountId", 256),
  };
}
export const newId = () => randomUUID();
