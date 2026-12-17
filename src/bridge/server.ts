import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import https, { type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Account, Reading } from "../service.js";
import {
  ASR_MODELS,
  configureAsr,
  createDeviceAsrSnapshot,
  decryptDeviceAsr,
  toPublicAsr,
  type ConfigureAsrInput,
} from "./asr.js";
import {
  detectMacHardwarePorts,
  detectTailscale,
  detectZeroTierIps,
  isTailscaleIp,
  listBridgeAddresses,
  normalizeIp,
} from "./network.js";
import { buildLegacyUsage, buildUsageV2 } from "./quotaAdapter.js";
import {
  ensureBridgeCertificate,
  formatVerificationCode,
  type BridgeCertificate,
} from "./tls.js";
import {
  sanitizeDeviceName,
  validateBridgePort,
  validateListenMode,
  type BridgeConfig,
  type BridgeListenMode,
  type BridgePublicState,
  type PairedDeviceRecord,
  type PairingSessionPublic,
  type TailscaleStatus,
} from "./types.js";

const MAX_BODY_BYTES = 65_536;
const MAX_PAIR_ATTEMPTS = 5;
const PAIRING_TTL_MS = 180_000;

export class BridgeHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface BridgeSessionRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
  device: PairedDeviceRecord;
}

export interface BridgeServiceOptions {
  certDir: string;
  config: BridgeConfig;
  getAccounts: () => { accounts: Account[]; readings: Map<string, Reading> };
  refreshQuotas: (force: boolean) => Promise<void>;
  onPersist: (config: BridgeConfig) => Promise<void> | void;
  onChange: () => void;
  now?: () => number;
  allowEphemeralPort?: boolean;
  /** Encrypt plaintext ASR secrets before persisting in BridgeConfig. */
  encryptSecret?: (plaintext: string) => string;
  /** Decrypt stored ASR secrets when a device requests GET /api/config. */
  decryptSecret?: (encrypted: string) => string;
  /** Optional shutdown hook run on BridgeService.stop(). */
  onStop?: () => Promise<void> | void;
  /** Phase 2 hook: returns per-device ASR settings for GET /api/config. */
  getDeviceAsr?: (deviceId: string) => unknown;
  /** Phase 2 hook: handles /api/projects, /api/sessions, /api/history, /api/tasks*. */
  sessionHandler?: (
    req: BridgeSessionRequest,
  ) => Promise<{ status?: number; body: unknown }>;
}

interface ActivePairing {
  code: string;
  expiresAt: number;
  attempts: number;
  timer: ReturnType<typeof setTimeout>;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeDigestEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  return timingSafeEqual(Buffer.from(aHex, "utf8"), Buffer.from(bHex, "utf8"));
}

function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const lenHeader = req.headers["content-length"];
    if (lenHeader !== undefined) {
      const declared = Number(lenHeader);
      if (
        !Number.isInteger(declared) ||
        declared < 0 ||
        declared > MAX_BODY_BYTES
      ) {
        req.pause();
        reject(new BridgeHttpError(413, "请求过大"));
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        req.removeListener("error", onError);
        req.pause();
        reject(new BridgeHttpError(413, "请求过大"));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve({});
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        reject(new BridgeHttpError(400, "请求格式错误"));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reject(new BridgeHttpError(400, "请求格式错误"));
        return;
      }
      resolve(parsed as Record<string, unknown>);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
  if (status === 413) {
    headers["Connection"] = "close";
  }
  res.writeHead(status, headers);
  res.end(body);
}

export class BridgeService {
  private cert: BridgeCertificate | null = null;
  private server: Server | null = null;
  private activePort: number | null = null;
  private error = "";
  private pairing: ActivePairing | null = null;
  private lifecycle: Promise<void> = Promise.resolve();
  private lastUiNotifyAt = 0;
  private lastPersistAt = 0;
  private networkInfo: {
    hardwarePorts: Map<string, string>;
    tailscaleIp: string | null;
    zeroTierIps: Set<string>;
  } = {
    hardwarePorts: new Map(),
    tailscaleIp: null,
    zeroTierIps: new Set(),
  };
  private networkProbeInFlight: Promise<{
    listen: BridgeListenMode;
    port: number;
    status: Omit<TailscaleStatus, "verified">;
  }> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: BridgeServiceOptions) {
    this.now = options.now || Date.now;
  }

  get config(): BridgeConfig {
    return this.options.config;
  }

  get fingerprint(): string {
    return this.cert?.fingerprint || "";
  }

  get verificationCode(): string {
    return this.cert ? formatVerificationCode(this.cert.fingerprint) : "";
  }

  get isRunning(): boolean {
    return this.server !== null && this.activePort !== null;
  }

  get boundPort(): number | null {
    return this.activePort;
  }

  async init(): Promise<void> {
    this.cert = await ensureBridgeCertificate(this.options.certDir, this.now());
    await this.refreshNetworkInfo();
  }

  start(): Promise<void> {
    const run = this.lifecycle.then(() => this.startInternal());
    this.lifecycle = run.catch(() => {});
    return run;
  }

  stop(): Promise<void> {
    const run = this.lifecycle.then(() => this.stopInternal());
    this.lifecycle = run.catch(() => {});
    return run;
  }

  async updateConfig(next: {
    enabled?: unknown;
    listen?: unknown;
    port?: unknown;
  }): Promise<BridgePublicState> {
    const enabled =
      typeof next.enabled === "boolean"
        ? next.enabled
        : this.options.config.enabled;
    const listen: BridgeListenMode =
      next.listen !== undefined
        ? validateListenMode(next.listen)
        : this.options.config.listen;
    const port =
      next.port !== undefined
        ? validateBridgePort(next.port, this.options.allowEphemeralPort)
        : this.options.config.port;

    const changedListenOrPort =
      listen !== this.options.config.listen || port !== this.options.config.port;
    const wasEnabled = this.options.config.enabled;

    this.options.config.enabled = enabled;
    this.options.config.listen = listen;
    this.options.config.port = port;

    if (!enabled) {
      this.error = "";
      this.cancelPairing();
      await this.stop();
    } else if (!wasEnabled || changedListenOrPort || !this.isRunning) {
      await this.stop();
      await this.start();
    }

    await this.options.onPersist(this.options.config);
    await this.refreshNetworkInfo();
    return this.publicState();
  }

  startPairing(ttlMs = PAIRING_TTL_MS): NonNullable<PairingSessionPublic> {
    this.clearPairingTimer();
    const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
    const expiresAt = this.now() + ttlMs;
    const timer = setTimeout(() => {
      if (this.pairing && this.pairing.code === code) {
        this.pairing = null;
        this.options.onChange();
      }
    }, ttlMs);
    timer.unref();
    this.pairing = { code, expiresAt, attempts: 0, timer };
    this.options.onChange();
    return {
      code,
      formattedCode: `${code.slice(0, 4)} ${code.slice(4)}`,
      expiresAt,
    };
  }

  cancelPairing(): void {
    if (!this.pairing) return;
    this.clearPairingTimer();
    this.pairing = null;
    this.options.onChange();
  }

  async renameDevice(deviceId: string, rawName: unknown): Promise<void> {
    const device = this.options.config.devices.find((d) => d.id === deviceId);
    if (!device) throw new Error("设备不存在");
    const nextName = sanitizeDeviceName(rawName, "");
    if (!nextName) throw new Error("请输入设备名称");
    device.name = nextName;
    await this.options.onPersist(this.options.config);
    this.options.onChange();
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const before = this.options.config.devices.length;
    this.options.config.devices = this.options.config.devices.filter(
      (d) => d.id !== deviceId,
    );
    if (this.options.config.devices.length === before) {
      throw new Error("设备不存在");
    }
    await this.options.onPersist(this.options.config);
    this.options.onChange();
  }

  async configureAsr(
    input: ConfigureAsrInput,
    encrypt?: (plaintext: string) => string,
  ): Promise<BridgePublicState> {
    const encryptFn = encrypt ?? this.options.encryptSecret;
    if (!encryptFn) {
      throw new Error("系统加密存储不可用，未保存凭证");
    }
    this.options.config.asr = configureAsr(
      input,
      this.options.config.asr,
      encryptFn,
    );
    await this.options.onPersist(this.options.config);
    this.options.onChange();
    return this.publicState();
  }

  async syncDeviceAsr(deviceId: string): Promise<BridgePublicState> {
    const device = this.options.config.devices.find((d) => d.id === deviceId);
    if (!device || !this.options.config.asr) {
      throw new Error("请先配对设备并保存百炼配置");
    }
    device.asr = createDeviceAsrSnapshot(this.options.config.asr, this.now());
    await this.options.onPersist(this.options.config);
    this.options.onChange();
    return this.publicState();
  }

  private async probeNetworkInfo(): Promise<Omit<TailscaleStatus, "verified">> {
    const port = this.activePort ?? this.options.config.port;
    const listen = this.options.config.listen;
    if (this.networkProbeInFlight) {
      const inflight = await this.networkProbeInFlight;
      if (inflight.listen === listen && inflight.port === port) {
        return inflight.status;
      }
    }
    const run = (async () => {
      const [hardwarePorts, status, zeroTierIps] = await Promise.all([
        detectMacHardwarePorts().catch(() => new Map<string, string>()),
        detectTailscale(listen, port).catch(() => ({
          state: "unavailable" as const,
          ip: null,
          address: null,
        })),
        detectZeroTierIps().catch(() => new Set<string>()),
      ]);
      this.networkInfo = {
        hardwarePorts,
        tailscaleIp: status.ip,
        zeroTierIps,
      };
      this.options.onChange();
      return { listen, port, status };
    })().finally(() => {
      if (this.networkProbeInFlight === run) {
        this.networkProbeInFlight = null;
      }
    });
    this.networkProbeInFlight = run;
    const result = await run;
    return result.status;
  }

  async refreshNetworkInfo(): Promise<BridgePublicState> {
    await this.probeNetworkInfo();
    return this.publicState();
  }

  async tailscaleStatus(): Promise<TailscaleStatus> {
    const status = await this.probeNetworkInfo();
    const verified = this.options.config.devices
      .filter((d) => d.viaTailscale && d.lastIp && d.lastSeenAt)
      .map((d) => ({
        id: d.id,
        name: d.name,
        address: d.lastIp!,
        seenAt: Math.floor(d.lastSeenAt! / 1000),
      }));
    return { ...status, verified };
  }

  publicState(): BridgePublicState {
    const port = this.activePort ?? this.options.config.port;
    const { accounts } = this.options.getAccounts();
    const activePairing =
      this.pairing && this.pairing.expiresAt > this.now()
        ? {
            code: this.pairing.code,
            formattedCode: `${this.pairing.code.slice(0, 4)} ${this.pairing.code.slice(4)}`,
            expiresAt: this.pairing.expiresAt,
          }
        : null;
    const addresses = listBridgeAddresses(port, {
      listen: this.options.config.listen,
      hardwarePorts: this.networkInfo.hardwarePorts,
      tailscaleIp: this.networkInfo.tailscaleIp,
      zeroTierIps: this.networkInfo.zeroTierIps,
    });
    const lanAddresses = addresses.map((a) => a.address);

    return {
      enabled: this.options.config.enabled,
      running: this.isRunning,
      listen: this.options.config.listen,
      port: this.options.config.port,
      activePort: this.activePort,
      error: this.error,
      fingerprint: this.fingerprint,
      verificationCode: this.verificationCode,
      lanAddresses,
      addresses,
      pairing: activePairing,
      devices: this.options.config.devices.map((d) => ({
        id: d.id,
        name: d.name,
        createdAt: d.createdAt,
        lastSeenAt: d.lastSeenAt ?? null,
        lastIp: d.lastIp ?? null,
        viaTailscale: d.viaTailscale === true,
        asrSynced: Boolean(d.asr),
        asrModel: d.asr?.model ?? null,
        asrSyncedAt: d.asr?.syncedAt ?? null,
      })),
      capabilities: {
        usage: true,
        usageV2: true,
        asr: Boolean(this.options.getDeviceAsr || this.options.decryptSecret),
        sessions: Boolean(this.options.sessionHandler),
      },
      exposedAccounts: accounts.filter((a) => a.enabled).length,
      asr: toPublicAsr(this.options.config.asr),
      asrModels: [...ASR_MODELS],
    };
  }

  private clearPairingTimer(): void {
    if (this.pairing) {
      clearTimeout(this.pairing.timer);
    }
  }

  private async startInternal(): Promise<void> {
    if (this.server) return;
    this.error = "";
    try {
      this.cert = await ensureBridgeCertificate(
        this.options.certDir,
        this.now(),
      );
      const server = https.createServer(
        {
          cert: this.cert.certPem,
          key: this.cert.keyPem,
          minVersion: "TLSv1.2",
        },
        (req, res) => {
          void this.handleHttp(req, res);
        },
      );
      server.requestTimeout = 15_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 5_000;

      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(this.options.config.port, this.options.config.listen);
      });

      const addr = server.address() as AddressInfo | null;
      this.server = server;
      this.activePort = addr ? addr.port : this.options.config.port;
      this.error = "";
    } catch (err: unknown) {
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as { code?: string }).code
          : undefined;
      if (code === "EADDRINUSE") {
        this.error = `端口 ${this.options.config.port} 已被占用，请更换端口后重试`;
      } else if (code === "EACCES") {
        this.error = `无权监听端口 ${this.options.config.port}，请改用 1024 以上端口`;
      } else {
        this.error =
          err instanceof Error && err.message
            ? `桥接服务启动失败：${err.message}`
            : "桥接服务启动失败";
      }
      this.server = null;
      this.activePort = null;
    }
    this.options.onChange();
  }

  private async stopInternal(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.activePort = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    try {
      await this.options.onStop?.();
    } catch {
      // Ignore stop hook errors
    }
  }

  private async pairDevice(
    body: Record<string, unknown>,
  ): Promise<{ token: string; device_id: string; name: string }> {
    const active = this.pairing;
    const now = this.now();
    if (!active || now >= active.expiresAt || active.attempts >= MAX_PAIR_ATTEMPTS) {
      this.clearPairingTimer();
      this.pairing = null;
      this.options.onChange();
      throw new BridgeHttpError(403, "配对码已失效，请在电脑端重新生成");
    }

    const code = String(body.code ?? "").replace(/[\s-]/g, "");
    active.attempts += 1;

    const codeOk =
      /^[0-9]{8}$/.test(code) &&
      timingSafeEqual(
        Buffer.from(active.code, "utf8"),
        Buffer.from(code, "utf8"),
      );

    if (!codeOk) {
      if (active.attempts >= MAX_PAIR_ATTEMPTS) {
        this.clearPairingTimer();
        this.pairing = null;
        this.options.onChange();
      }
      throw new BridgeHttpError(403, "配对码错误");
    }

    // Single-use pairing code: clear immediately once matched.
    this.clearPairingTimer();
    this.pairing = null;

    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const name = sanitizeDeviceName(body.name);
    this.options.config.devices.push({
      id,
      name,
      tokenHash: sha256Hex(token),
      createdAt: now,
    });

    await this.options.onPersist(this.options.config);
    this.options.onChange();
    return { token, device_id: id, name };
  }

  private authenticate(
    authHeader: string | undefined,
    remoteIp: string | null,
    localIp: string | null,
  ): PairedDeviceRecord {
    const raw =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : "";
    if (!raw) {
      throw new BridgeHttpError(401, "设备未认证或配对已撤销，请重新配对");
    }
    const candidateHash = sha256Hex(raw);
    let matched: PairedDeviceRecord | null = null;
    for (const device of this.options.config.devices) {
      if (safeDigestEqual(device.tokenHash, candidateHash)) {
        matched = device;
      }
    }
    if (!matched) {
      throw new BridgeHttpError(401, "设备未认证或配对已撤销，请重新配对");
    }

    const now = this.now();
    const tailscale = isTailscaleIp(remoteIp) || isTailscaleIp(localIp);
    const metaChanged =
      matched.lastIp !== (remoteIp ?? undefined) ||
      matched.viaTailscale !== tailscale;
    matched.lastSeenAt = now;
    if (remoteIp) matched.lastIp = remoteIp;
    matched.viaTailscale = tailscale;

    if (metaChanged || now - this.lastPersistAt >= 60_000) {
      this.lastPersistAt = now;
      void Promise.resolve(this.options.onPersist(this.options.config)).catch(
        () => {},
      );
    }
    if (metaChanged || now - this.lastUiNotifyAt >= 5_000) {
      this.lastUiNotifyAt = now;
      this.options.onChange();
    }
    return matched;
  }

  private async ensureQuotaReady(force: boolean): Promise<void> {
    if (force) {
      await this.options.refreshQuotas(true);
      return;
    }
    const { accounts, readings } = this.options.getAccounts();
    const enabled = accounts.filter((a) => a.enabled);
    if (!enabled.length) return;
    const anyFetched = enabled.some((a) => {
      const r = readings.get(a.id);
      return Boolean(r && (r.updatedAt || r.quota || r.status !== "idle"));
    });
    if (!anyFetched) {
      await this.options.refreshQuotas(false);
    }
  }

  private async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const method = (req.method || "GET").toUpperCase();
      const url = new URL(req.url || "/", "https://localhost");
      const pathname = url.pathname;

      if (method !== "GET" && method !== "POST") {
        throw new BridgeHttpError(404, "接口不存在");
      }

      if (method === "GET" && pathname === "/api/info") {
        sendJson(res, 200, {
          app: "cindy-status",
          protocol: 2,
          capabilities: {
            usage: true,
            usageV2: true,
            asr: Boolean(this.options.getDeviceAsr || this.options.decryptSecret),
            sessions: Boolean(this.options.sessionHandler),
          },
          verification_code: this.verificationCode,
        });
        return;
      }

      const body = method === "POST" ? await readJsonBody(req) : {};

      if (method === "POST" && pathname === "/api/pair") {
        sendJson(res, 200, await this.pairDevice(body));
        return;
      }

      const device = this.authenticate(
        req.headers.authorization,
        normalizeIp(req.socket.remoteAddress),
        normalizeIp(req.socket.localAddress),
      );

      if (method === "GET" && pathname === "/api/usage") {
        await this.ensureQuotaReady(url.searchParams.get("refresh") === "1");
        const { accounts, readings } = this.options.getAccounts();
        sendJson(
          res,
          200,
          buildLegacyUsage(
            accounts,
            readings,
            {
              provider: url.searchParams.get("provider") || undefined,
              account: url.searchParams.get("account") || undefined,
              scope: url.searchParams.get("scope") || undefined,
            },
            this.now(),
          ),
        );
        return;
      }

      if (method === "GET" && pathname === "/api/v2/usage") {
        await this.ensureQuotaReady(url.searchParams.get("refresh") === "1");
        const { accounts, readings } = this.options.getAccounts();
        sendJson(res, 200, buildUsageV2(accounts, readings, this.now()));
        return;
      }

      if (method === "GET" && pathname === "/api/config") {
        const asr = this.options.getDeviceAsr
          ? this.options.getDeviceAsr(device.id)
          : this.options.decryptSecret
            ? decryptDeviceAsr(device, this.options.decryptSecret)
            : null;
        sendJson(res, 200, { asr });
        return;
      }

      const isSessionRoute =
        pathname === "/api/projects" ||
        pathname === "/api/sessions" ||
        pathname === "/api/history" ||
        pathname === "/api/tasks" ||
        /^\/api\/tasks\/[0-9a-f-]{36}(?:\/(stop|approve))?$/.test(pathname);

      if (isSessionRoute) {
        if (this.options.sessionHandler) {
          const handled = await this.options.sessionHandler({
            method,
            path: pathname,
            query: url.searchParams,
            body,
            device,
          });
          sendJson(res, handled.status ?? 200, handled.body);
          return;
        }
        if (method === "GET" && pathname === "/api/projects") {
          sendJson(res, 200, {
            projects: [],
            standalone: null,
            warning: "会话与语音功能将在第二阶段接入",
          });
          return;
        }
        throw new BridgeHttpError(501, "会话功能将在第二阶段接入");
      }

      throw new BridgeHttpError(404, "接口不存在");
    } catch (err: unknown) {
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: "服务内部错误" });
    }
  }
}
