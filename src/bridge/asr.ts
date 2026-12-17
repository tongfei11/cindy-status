import type {
  AsrModelId,
  AsrModelInfo,
  AsrRegion,
  BridgeAsrPublic,
  BridgeAsrStored,
  DeviceAsrStored,
  PairedDeviceRecord,
} from "./types.js";

export const ASR_REGIONS: Record<
  AsrRegion,
  { code: "cn-beijing" | "ap-southeast-1"; defaultHost: string }
> = {
  beijing: { code: "cn-beijing", defaultHost: "dashscope.aliyuncs.com" },
  singapore: {
    code: "ap-southeast-1",
    defaultHost: "dashscope-intl.aliyuncs.com",
  },
};

export const ASR_HTTP_PATH =
  "/api/v1/services/aigc/multimodal-generation/generation";
export const ASR_WS_PATH = "/api-ws/v1/inference";

export const ASR_MODELS: readonly AsrModelInfo[] = [
  { id: "qwen-audio-3.1-asr-flash", label: "短录音", transport: "http" },
  {
    id: "qwen-audio-3.1-asr-flash-streaming",
    label: "实时流式",
    transport: "websocket",
  },
  {
    id: "qwen-audio-3.1-asr-flash-message",
    label: "实时语音消息",
    transport: "websocket",
  },
  {
    id: "qwen-audio-3.1-asr-flash-filetrans",
    label: "异步文件转写",
    transport: "file",
  },
] as const;

const ASR_MODEL_MAP = new Map<string, AsrModelInfo>(
  ASR_MODELS.map((m) => [m.id, m]),
);

export interface ConfigureAsrInput {
  kind?: unknown;
  region?: unknown;
  workspace?: unknown;
  model?: unknown;
  key?: unknown;
}

export interface DeviceAsrDecrypted {
  key: string;
  url: string;
  model: string;
}

export function maskAsrKey(key: string): string {
  return "••••••••" + key.slice(-4);
}

export function toPublicAsr(
  stored?: BridgeAsrStored,
): BridgeAsrPublic | null {
  if (!stored) return null;
  return {
    kind: stored.kind,
    region: stored.region,
    workspace: stored.workspace,
    model: stored.model,
    url: stored.url,
    maskedKey: stored.maskedKey,
  };
}

export function createDeviceAsrSnapshot(
  asr: BridgeAsrStored,
  nowMs = Date.now(),
): DeviceAsrStored {
  return {
    url: asr.url,
    model: asr.model,
    encryptedKey: asr.encryptedKey,
    syncedAt: nowMs,
  };
}

/**
 * Validate Bailian DashScope ASR settings, derive the official endpoint URL,
 * and encrypt new API keys using the host-provided encryption callback.
 */
export function configureAsr(
  input: ConfigureAsrInput,
  previous: BridgeAsrStored | undefined,
  encrypt: (plaintext: string) => string,
): BridgeAsrStored {
  const kind =
    input.kind === undefined || input.kind === null || input.kind === ""
      ? "standard"
      : String(input.kind);
  if (kind !== "standard") {
    throw new Error("3.1 语音模型请使用百炼 API Key");
  }

  const region = typeof input.region === "string" ? input.region : "";
  if (region !== "beijing" && region !== "singapore") {
    throw new Error("请选择有效的地域和模型");
  }

  const modelId = typeof input.model === "string" ? input.model : "";
  const modelInfo = ASR_MODEL_MAP.get(modelId);
  if (!modelInfo) {
    throw new Error("请选择有效的地域和模型");
  }
  if (modelInfo.transport === "file") {
    throw new Error("文件转写需要公网音频地址，请选择实时或短录音模型");
  }

  const workspace =
    typeof input.workspace === "string" ? input.workspace.trim() : "";
  if (workspace && !/^ws-[a-zA-Z0-9-]{1,64}$/.test(workspace)) {
    throw new Error("业务空间 ID 格式错误");
  }

  const newKey = typeof input.key === "string" ? input.key.trim() : "";
  let encryptedKey: string;
  let maskedKey: string;

  if (newKey) {
    if (!/^[!-~]{8,512}$/.test(newKey)) {
      throw new Error("请输入有效的百炼 API Key");
    }
    encryptedKey = encrypt(newKey);
    if (!encryptedKey) {
      throw new Error("系统加密存储不可用，未保存凭证");
    }
    maskedKey = maskAsrKey(newKey);
  } else {
    if (!previous?.encryptedKey) {
      throw new Error("请输入有效的百炼 API Key");
    }
    encryptedKey = previous.encryptedKey;
    maskedKey = previous.maskedKey;
  }

  const regionCfg = ASR_REGIONS[region];
  const host = workspace
    ? `${workspace}.${regionCfg.code}.maas.aliyuncs.com`
    : regionCfg.defaultHost;
  const url =
    modelInfo.transport === "websocket"
      ? `wss://${host}${ASR_WS_PATH}`
      : `https://${host}${ASR_HTTP_PATH}`;

  return {
    kind: "standard",
    region,
    workspace,
    model: modelInfo.id as AsrModelId,
    url,
    encryptedKey,
    maskedKey,
  };
}

export function decryptDeviceAsr(
  device: PairedDeviceRecord | undefined,
  decrypt: (encrypted: string) => string,
): DeviceAsrDecrypted | null {
  const stored = device?.asr;
  if (!stored) return null;
  try {
    const key = decrypt(stored.encryptedKey);
    if (!key) return null;
    return {
      key,
      url: stored.url,
      model: stored.model,
    };
  } catch {
    return null;
  }
}
