import { randomUUID } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

const MAX_IPC_FRAME_BYTES = 64 * 1024 * 1024;

export class OwnerUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerUnavailable";
  }
}

export class DeliveryUnconfirmed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryUnconfirmed";
  }
}

export interface StartDesktopTurnOptions {
  platform?: NodeJS.Platform;
  socketPath?: string;
  codexHome?: string;
  connectTimeoutMs?: number;
  initTimeoutMs?: number;
  discoveryTimeoutMs?: number;
  startTurnTimeoutMs?: number;
}

interface IpcFrame {
  type?: string;
  requestId?: string;
  resultType?: string;
  result?: Record<string, unknown>;
  error?: unknown;
  handledByClientId?: string | null;
  [key: string]: unknown;
}

function encodeFrame(frame: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function connectSocket(sockPath: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: sockPath });
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new Error("Codex desktop IPC connect timed out"));
    }, timeoutMs);

    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

class DesktopOwnerClient {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    string,
    {
      resolve: (frame: IpcFrame) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private closedError: Error | null = null;
  public clientId = "initializing-client";

  constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (err: Error) => this.failAll(err));
    socket.on("close", () =>
      this.failAll(new Error("Codex desktop IPC disconnected")),
    );
  }

  private onData(chunk: Buffer): void {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length === 0 || length > MAX_IPC_FRAME_BYTES) {
        this.failAll(new Error("Codex desktop IPC frame exceeded limit"));
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < 4 + length) {
        return;
      }
      const payloadBuf = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);

      let frame: IpcFrame;
      try {
        frame = JSON.parse(payloadBuf.toString("utf8")) as IpcFrame;
      } catch {
        this.failAll(new Error("Invalid Codex desktop IPC JSON frame"));
        this.socket.destroy();
        return;
      }

      if (frame.type === "client-discovery-request" && frame.requestId) {
        this.send({
          type: "client-discovery-response",
          requestId: frame.requestId,
          response: { canHandle: false },
        });
        continue;
      }

      if (frame.type === "response" && typeof frame.requestId === "string") {
        const waiter = this.pending.get(frame.requestId);
        if (!waiter) continue;
        this.pending.delete(frame.requestId);
        clearTimeout(waiter.timer);

        if (frame.resultType === "success") {
          waiter.resolve(frame);
        } else {
          const errorText = String(frame.error ?? "");
          const errorCode = errorText.split(":", 1)[0];
          if (
            errorCode === "no-client-found" ||
            errorCode === "no-handler-for-request"
          ) {
            waiter.reject(new OwnerUnavailable("Codex 桌面会话未接收直送"));
          } else {
            waiter.reject(
              new Error("Codex 桌面未确认发送，请在电脑端核对"),
            );
          }
        }
      }
    }
  }

  private failAll(err: Error): void {
    if (this.closedError) return;
    this.closedError = err;
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      this.pending.delete(id);
    }
  }

  private send(frame: Record<string, unknown>): void {
    if (!this.socket.destroyed) {
      this.socket.write(encodeFrame(frame));
    }
  }

  request(
    method: string,
    version: number,
    params: Record<string, unknown>,
    timeoutMs: number,
    owner?: string,
  ): Promise<IpcFrame> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    const requestId = randomUUID();
    const frame: Record<string, unknown> = {
      type: "request",
      requestId,
      sourceClientId: this.clientId,
      method,
      version,
      params,
      timeoutMs,
    };
    if (owner) {
      frame.targetClientId = owner;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Codex desktop IPC timed out"));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.send(frame);
      } catch (err) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/**
 * Start a turn via the owning macOS Codex desktop window over its local Unix socket.
 * Returns the exact accepted turn ID on success.
 */
export async function startDesktopTurn(
  threadId: string,
  text: string,
  requestId: string,
  options: StartDesktopTurnOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new OwnerUnavailable("此平台使用 Codex 会话队列");
  }

  const home =
    options.codexHome ||
    process.env.CODEX_HOME ||
    path.join(os.homedir(), ".codex");
  const sockPath = options.socketPath || path.join(home, "ipc", "ipc.sock");
  const dirsToCheck = options.socketPath
    ? [path.dirname(sockPath)]
    : [home, path.dirname(sockPath)];

  const uid = typeof process.getuid === "function" ? process.getuid() : null;

  try {
    for (const dir of dirsToCheck) {
      const info = await stat(dir);
      if (
        !info.isDirectory() ||
        (uid !== null && info.uid !== uid) ||
        (info.mode & 0o022) !== 0
      ) {
        throw new OwnerUnavailable("Codex IPC 目录不可用");
      }
    }
    const sockInfo = await lstat(sockPath);
    if (!sockInfo.isSocket() || (uid !== null && sockInfo.uid !== uid)) {
      throw new OwnerUnavailable("Codex IPC 地址不可用");
    }
  } catch (err) {
    if (err instanceof OwnerUnavailable) throw err;
    throw new OwnerUnavailable("Codex 桌面未开放本地接口");
  }

  let socket: Socket;
  try {
    socket = await connectSocket(sockPath, options.connectTimeoutMs ?? 700);
  } catch {
    throw new OwnerUnavailable("无法连接 Codex 桌面");
  }

  const client = new DesktopOwnerClient(socket);
  try {
    let owner: string;
    try {
      const init = await client.request(
        "initialize",
        0,
        { clientType: "cindy-status" },
        options.initTimeoutMs ?? 800,
      );
      const clientId = init.result?.clientId;
      if (typeof clientId !== "string" || !clientId) {
        throw new OwnerUnavailable("未找到 Codex 桌面会话");
      }
      client.clientId = clientId;

      const discovery = await client.request(
        "thread-owner-discovery",
        1,
        { hostId: "local", conversationId: threadId },
        options.discoveryTimeoutMs ?? 800,
      );
      const handledBy = discovery.handledByClientId;
      if (typeof handledBy !== "string" || !handledBy) {
        throw new OwnerUnavailable("Codex 桌面没有加载该会话");
      }
      owner = handledBy;
    } catch (err) {
      if (err instanceof OwnerUnavailable) throw err;
      throw new OwnerUnavailable("未找到 Codex 桌面会话");
    }

    try {
      const reply = await client.request(
        "thread-follower-start-turn",
        2,
        {
          conversationId: threadId,
          turnStart: {
            request: {
              threadId,
              input: [{ type: "text", text, text_elements: [] }],
              clientUserMessageId: requestId,
            },
            context: {
              inheritThreadSettings: true,
              attachments: [],
              commentAttachments: [],
            },
          },
        },
        options.startTurnTimeoutMs ?? 8000,
        owner,
      );
      const outerResult = reply.result?.result as
        | { turn?: { id?: unknown } }
        | undefined;
      const turnId = outerResult?.turn?.id;
      if (typeof turnId !== "string" || !turnId) {
        throw new Error("Missing turn ID in desktop IPC response");
      }
      return turnId;
    } catch (err) {
      if (err instanceof OwnerUnavailable) throw err;
      throw new DeliveryUnconfirmed("直送状态待核对，请在电脑端确认");
    }
  } finally {
    client.close();
  }
}
