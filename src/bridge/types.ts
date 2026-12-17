export type BridgeListenMode = "0.0.0.0" | "127.0.0.1";

export type BridgeAddressSource =
  | "wifi"
  | "lan"
  | "tailscale"
  | "zerotier"
  | "vpn"
  | "loopback"
  | "other";

export interface BridgeAddressEntry {
  address: string;
  ip: string;
  interfaceName: string;
  source: BridgeAddressSource;
  label: string;
}

export type AsrRegion = "beijing" | "singapore";
export type AsrTransport = "http" | "websocket" | "file";
export type AsrModelId =
  | "qwen-audio-3.1-asr-flash"
  | "qwen-audio-3.1-asr-flash-streaming"
  | "qwen-audio-3.1-asr-flash-message"
  | "qwen-audio-3.1-asr-flash-filetrans";

export interface AsrModelInfo {
  id: AsrModelId;
  label: string;
  transport: AsrTransport;
}

export interface BridgeAsrStored {
  kind: "standard";
  region: AsrRegion;
  workspace: string;
  model: AsrModelId;
  url: string;
  encryptedKey: string;
  maskedKey: string;
}

export interface BridgeAsrPublic {
  kind: "standard";
  region: AsrRegion;
  workspace: string;
  model: AsrModelId;
  url: string;
  maskedKey: string;
}

export interface DeviceAsrStored {
  url: string;
  model: string;
  encryptedKey: string;
  syncedAt: number;
}

export interface ManualProjectRecord {
  id: string;
  name: string;
  path: string;
}

export interface PairedDeviceRecord {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt?: number;
  lastIp?: string;
  viaTailscale?: boolean;
  asr?: DeviceAsrStored;
}

export interface BridgeConfig {
  enabled: boolean;
  listen: BridgeListenMode;
  port: number;
  devices: PairedDeviceRecord[];
  asr?: BridgeAsrStored;
  projects?: ManualProjectRecord[];
  codexPath?: string;
}

export interface BridgeCapabilities {
  usage: boolean;
  usageV2: boolean;
  asr: boolean;
  sessions: boolean;
}

export interface PairingSessionPublic {
  code: string;
  formattedCode: string;
  expiresAt: number;
}

export interface PairedDevicePublic {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  lastIp: string | null;
  viaTailscale: boolean;
  asrSynced: boolean;
  asrModel: string | null;
  asrSyncedAt: number | null;
}

export interface BridgePublicState {
  enabled: boolean;
  running: boolean;
  listen: BridgeListenMode;
  port: number;
  activePort: number | null;
  error: string;
  fingerprint: string;
  verificationCode: string;
  lanAddresses: string[];
  addresses: BridgeAddressEntry[];
  pairing: PairingSessionPublic | null;
  devices: PairedDevicePublic[];
  capabilities: BridgeCapabilities;
  exposedAccounts: number;
  asr: BridgeAsrPublic | null;
  asrModels: AsrModelInfo[];
}

export interface TailscaleVerifiedDevice {
  id: string;
  name: string;
  address: string;
  seenAt: number;
}

export interface TailscaleStatus {
  state: "ready" | "offline" | "unavailable" | "listen";
  ip: string | null;
  address: string | null;
  verified: TailscaleVerifiedDevice[];
}

export const DEFAULT_BRIDGE_PORT = 8743;

const VALID_ASR_REGIONS = new Set<string>(["beijing", "singapore"]);
const VALID_ASR_MODELS = new Set<string>([
  "qwen-audio-3.1-asr-flash",
  "qwen-audio-3.1-asr-flash-streaming",
  "qwen-audio-3.1-asr-flash-message",
  "qwen-audio-3.1-asr-flash-filetrans",
]);

export function sanitizeDeviceName(raw: unknown, fallback = "Cardputer Zero"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  return cleaned || fallback;
}

export function validateBridgePort(
  input: unknown,
  allowEphemeral = false,
): number {
  const num = typeof input === "number" ? input : Number(input);
  if (!Number.isInteger(num)) {
    throw new Error("端口必须是整数");
  }
  if (allowEphemeral && num === 0) {
    return 0;
  }
  if (num < 1024 || num > 65535) {
    throw new Error("端口范围需在 1024–65535 之间");
  }
  return num;
}

export function validateListenMode(input: unknown): BridgeListenMode {
  if (input === "127.0.0.1") return "127.0.0.1";
  if (input === "0.0.0.0") return "0.0.0.0";
  throw new Error("无效的监听范围");
}

function isValidDeviceAsr(item: unknown): item is DeviceAsrStored {
  if (!item || typeof item !== "object") return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.url === "string" &&
    r.url.length > 0 &&
    typeof r.model === "string" &&
    r.model.length > 0 &&
    typeof r.encryptedKey === "string" &&
    r.encryptedKey.length > 0 &&
    typeof r.syncedAt === "number" &&
    Number.isFinite(r.syncedAt)
  );
}

function parseBridgeAsr(item: unknown): BridgeAsrStored | undefined {
  if (!item || typeof item !== "object") return undefined;
  const r = item as Record<string, unknown>;
  if (
    r.kind !== "standard" ||
    typeof r.region !== "string" ||
    !VALID_ASR_REGIONS.has(r.region) ||
    typeof r.workspace !== "string" ||
    typeof r.model !== "string" ||
    !VALID_ASR_MODELS.has(r.model) ||
    typeof r.url !== "string" ||
    r.url.length === 0 ||
    typeof r.encryptedKey !== "string" ||
    r.encryptedKey.length === 0 ||
    typeof r.maskedKey !== "string"
  ) {
    return undefined;
  }
  const workspace = r.workspace.trim();
  if (workspace && !/^ws-[a-zA-Z0-9-]{1,64}$/.test(workspace)) {
    return undefined;
  }
  return {
    kind: "standard",
    region: r.region as AsrRegion,
    workspace,
    model: r.model as AsrModelId,
    url: r.url,
    encryptedKey: r.encryptedKey,
    maskedKey: r.maskedKey,
  };
}

function parseManualProjects(items: unknown): ManualProjectRecord[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const out: ManualProjectRecord[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id === "string" &&
      r.id.length > 0 &&
      r.id.length <= 128 &&
      typeof r.path === "string" &&
      r.path.trim().length > 0
    ) {
      out.push({
        id: r.id,
        name: sanitizeDeviceName(r.name, "Project"),
        path: r.path.trim(),
      });
    }
  }
  return out;
}

function isValidDeviceRecord(item: unknown): item is PairedDeviceRecord {
  if (!item || typeof item !== "object") return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    r.id.length > 0 &&
    r.id.length <= 128 &&
    typeof r.name === "string" &&
    typeof r.tokenHash === "string" &&
    /^[0-9a-f]{64}$/i.test(r.tokenHash) &&
    typeof r.createdAt === "number" &&
    Number.isFinite(r.createdAt)
  );
}

export function validateBridgeConfig(
  input: unknown,
  options: { allowEphemeralPort?: boolean } = {},
): BridgeConfig {
  const obj =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  let port = DEFAULT_BRIDGE_PORT;
  try {
    if (obj.port !== undefined) {
      port = validateBridgePort(obj.port, options.allowEphemeralPort);
    }
  } catch {
    port = DEFAULT_BRIDGE_PORT;
  }
  const listen: BridgeListenMode =
    obj.listen === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0";
  const devices: PairedDeviceRecord[] = Array.isArray(obj.devices)
    ? obj.devices.filter(isValidDeviceRecord).map((d) => ({
        id: d.id,
        name: sanitizeDeviceName(d.name),
        tokenHash: d.tokenHash.toLowerCase(),
        createdAt: d.createdAt,
        ...(typeof d.lastSeenAt === "number" && Number.isFinite(d.lastSeenAt)
          ? { lastSeenAt: d.lastSeenAt }
          : {}),
        ...(typeof d.lastIp === "string" && d.lastIp.length <= 64
          ? { lastIp: d.lastIp }
          : {}),
        ...(typeof d.viaTailscale === "boolean"
          ? { viaTailscale: d.viaTailscale }
          : {}),
        ...(isValidDeviceAsr(d.asr)
          ? {
              asr: {
                url: d.asr.url,
                model: d.asr.model,
                encryptedKey: d.asr.encryptedKey,
                syncedAt: d.asr.syncedAt,
              },
            }
          : {}),
      }))
    : [];

  const asr = parseBridgeAsr(obj.asr);
  const projects = parseManualProjects(obj.projects);
  const codexPath =
    typeof obj.codexPath === "string" && obj.codexPath.trim().length > 0
      ? obj.codexPath.trim()
      : undefined;

  return {
    enabled: obj.enabled === true,
    listen,
    port,
    devices,
    ...(asr ? { asr } : {}),
    ...(projects !== undefined ? { projects } : {}),
    ...(codexPath ? { codexPath } : {}),
  };
}
