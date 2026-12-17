import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  ASR_HTTP_PATH,
  ASR_MODELS,
  ASR_WS_PATH,
  configureAsr,
  decryptDeviceAsr,
} from "../src/bridge/asr.js";
import {
  DeliveryUnconfirmed,
  OwnerUnavailable,
  startDesktopTurn,
} from "../src/bridge/codexDesktopIpc.js";
import { CodexRpcAdapter } from "../src/bridge/codexRpc.js";
import { BridgeService } from "../src/bridge/server.js";
import { BridgeSessionController } from "../src/bridge/sessions.js";
import { validateBridgeConfig } from "../src/bridge/types.js";
import type { Account, Reading } from "../src/service.js";

function requestHttps(
  port: number,
  pathname: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path: pathname,
        method: options.method || "GET",
        rejectUnauthorized: false,
        headers: {
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode || 0,
            json: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function encodeIpcFrame(frame: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function createIpcReader(
  socket: net.Socket,
  onFrame: (frame: Record<string, unknown>) => void,
): void {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) return;
      const payload = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      onFrame(JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
    }
  });
}

const FAKE_CODEX_SERVER_JS = `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const stateDir = process.env.FAKE_CODEX_DIR;
const countFile = path.join(stateDir, "starts.txt");
const prevStarts = fs.existsSync(countFile)
  ? Number(fs.readFileSync(countFile, "utf8").trim() || "0")
  : 0;
fs.writeFileSync(countFile, String(prevStarts + 1));

const projADir = path.join(stateDir, "proj-a");
const missingDir = path.join(stateDir, "missing-proj");
const standaloneDir = path.join(stateDir, "bridge", "standalone");

const desktopPollCounts = new Map();
const pendingApprovals = new Map();
const interruptedTurns = new Set();
let queueList = [];
let turnSeq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function reply(id, result) {
  send({ id, result });
}

function replyError(id, message) {
  send({ id, error: { message } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (typeof msg.method !== "string") {
    const waiter = pendingApprovals.get(msg.id);
    if (waiter) {
      pendingApprovals.delete(msg.id);
      const decision = msg.result?.decision;
      if (decision === "accept") {
        send({
          method: "item/agentMessage/delta",
          params: { threadId: waiter.threadId, itemId: "m-app-ok", delta: "已批准执行" },
        });
        send({
          method: "turn/completed",
          params: { threadId: waiter.threadId, turn: { id: waiter.turnId, status: "completed", error: null } },
        });
      } else {
        send({
          method: "item/agentMessage/delta",
          params: { threadId: waiter.threadId, itemId: "m-app-no", delta: "用户已拒绝" },
        });
        send({
          method: "turn/completed",
          params: { threadId: waiter.threadId, turn: { id: waiter.turnId, status: "interrupted", error: null } },
        });
      }
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    reply(id, { serverInfo: { name: "fake-codex", version: "0.1.0" } });
    return;
  }
  if (method === "initialized") {
    return;
  }
  if (method === "project/list") {
    if (!params.cursor) {
      reply(id, {
        data: [{ id: "proj-a-id", name: "Project A", roots: [{ path: projADir }, { path: missingDir }] }],
        nextCursor: "p2",
      });
    } else {
      reply(id, {
        data: [{ id: "proj-gone", name: "Gone Project", roots: [{ path: missingDir }] }],
        nextCursor: null,
      });
    }
    return;
  }
  if (method === "thread/list") {
    if (params.projectId === "proj-a-id") {
      reply(id, {
        data: [
          { id: "t-old", name: "Old Thread", updatedAt: 100, status: "idle", projectId: "proj-a-id" },
          { id: "t-mid", preview: "Preview Mid", updatedAt: 200, status: "idle", projectId: "proj-a-id" },
        ],
        nextCursor: null,
      });
    } else if (
      Array.isArray(params.cwd)
        ? params.cwd.includes(projADir)
        : params.cwd === projADir
    ) {
      reply(id, {
        data: [
          { id: "t-top", name: "Top Thread", updatedAt: 300, status: "idle" },
          { id: "t-other-proj", name: "Other Project Thread", updatedAt: 400, status: "idle", projectId: "other-proj" },
        ],
        nextCursor: null,
      });
    } else {
      reply(id, {
        data: [{ id: "t-standalone", name: "Standalone Chat", updatedAt: 500, status: "idle" }],
        nextCursor: null,
      });
    }
    return;
  }
  if (method === "thread/read") {
    if (params.threadId === "t-wrong-proj") {
      reply(id, { thread: { id: "t-wrong-proj", cwd: path.join(stateDir, "other-dir"), projectId: "other-proj" } });
    } else if (params.threadId === "t-standalone") {
      reply(id, { thread: { id: "t-standalone", cwd: standaloneDir } });
    } else {
      reply(id, { thread: { id: params.threadId, cwd: projADir, projectId: "proj-a-id" } });
    }
    return;
  }
  if (method === "thread/turns/list") {
    if (params.threadId === "t-history") {
      if (!params.cursor) {
        reply(id, {
          data: [
            {
              id: "turn-h2",
              items: [
                { type: "userMessage", content: [{ type: "text", text: "msg7" }] },
                { type: "agentMessage", phase: "commentary", text: "INTERNAL THOUGHT" },
                { type: "agentMessage", text: "   " },
                { type: "agentMessage", text: "msg8" },
                { type: "userMessage", content: [{ type: "text", text: "look" }, { type: "image" }, { type: "localImage" }] },
                { type: "agentMessage", text: "msg10" },
              ],
            },
          ],
          nextCursor: "h-page-2",
        });
      } else {
        reply(id, {
          data: [
            {
              id: "turn-h1",
              items: [
                { type: "agentMessage", text: "skipped-too-old" },
                { type: "userMessage", content: [{ type: "text", text: "msg1" }] },
                { type: "agentMessage", text: "msg2" },
                { type: "userMessage", content: [{ type: "text", text: "msg3" }] },
                { type: "agentMessage", text: "msg4" },
                { type: "userMessage", content: [{ type: "text", text: "msg5" }] },
                { type: "agentMessage", text: "msg6" },
              ],
            },
          ],
          nextCursor: null,
        });
      }
      return;
    }
    if (params.threadId === "t-busy-direct" && params.itemsView === "notLoaded") {
      reply(id, { data: [{ id: "prev-turn", status: "completed", completedAt: 1700000000 }] });
      return;
    }
    if (params.threadId === "t-busy-direct" && params.itemsView === "full") {
      const count = (desktopPollCounts.get("t-busy-direct") || 0) + 1;
      desktopPollCounts.set("t-busy-direct", count);
      if (count === 1) {
        reply(id, {
          data: [{
            id: "desktop-turn-1",
            status: "interrupted",
            items: [{ type: "agentMessage", text: "partial desktop" }],
          }],
        });
      } else {
        reply(id, {
          data: [{
            id: "desktop-turn-1",
            status: "completed",
            completedAt: 1700000010,
            items: [
              { type: "agentMessage", text: "first block\\n" },
              { type: "agentMessage", text: "\\nsecond block" },
            ],
          }],
        });
      }
      return;
    }
    if (params.threadId === "t-busy-queue" && params.itemsView === "notLoaded") {
      reply(id, { data: [{ id: "active-turn", status: "running" }] });
      return;
    }
    reply(id, { data: [] });
    return;
  }
  if (method === "thread/queue/list") {
    reply(id, { data: queueList });
    return;
  }
  if (method === "thread/queue/add") {
    const subId = "sub-" + (++turnSeq);
    queueList.push({ id: subId });
    reply(id, { queuedSubmission: { id: subId } });
    return;
  }
  if (method === "thread/queue/delete") {
    const idx = queueList.findIndex((q) => q.id === params.queuedSubmissionId);
    if (idx >= 0) {
      queueList.splice(idx, 1);
      reply(id, { deleted: true });
    } else {
      reply(id, { deleted: false });
    }
    return;
  }
  if (method === "thread/start") {
    reply(id, { thread: { id: "t-created-" + (++turnSeq) } });
    return;
  }
  if (method === "thread/resume") {
    if (params.threadId === "t-busy-direct" || params.threadId === "t-busy-queue") {
      replyError(id, "Thread already has an active writer");
      return;
    }
    reply(id, { thread: { id: params.threadId } });
    return;
  }
  if (method === "turn/start") {
    const turnId = "turn-" + (++turnSeq);
    const threadId = params.threadId;
    const text = params.input?.[0]?.text || "";
    reply(id, { turn: { id: turnId } });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });

    if (text === "STREAM_LONG") {
      setTimeout(() => {
        send({ method: "item/agentMessage/delta", params: { threadId, itemId: "b1", delta: "HEAD:" } });
        send({ method: "item/agentMessage/delta", params: { threadId, itemId: "b2", delta: "A".repeat(18500) + ":TAIL" } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
      }, 20);
      return;
    }
    if (text === "NEED_APPROVAL") {
      setTimeout(() => {
        const reqId = 9000 + turnSeq;
        pendingApprovals.set(reqId, { threadId, turnId });
        send({
          id: reqId,
          method: "item/commandExecution/requestApproval",
          params: { threadId, command: "ls -la" },
        });
      }, 20);
      return;
    }
    if (text === "WAIT_INTERRUPT") {
      return;
    }
    if (text === "CRASH_SERVER") {
      setTimeout(() => process.exit(1), 20);
      return;
    }
    setTimeout(() => {
      if (!interruptedTurns.has(turnId)) {
        send({ method: "item/agentMessage/delta", params: { threadId, itemId: "b1", delta: "ok:" + text } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
      }
    }, 20);
    return;
  }
  if (method === "turn/interrupt") {
    interruptedTurns.add(params.turnId);
    reply(id, {});
    send({
      method: "turn/completed",
      params: { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted", error: null } },
    });
    return;
  }
  replyError(id, "Unknown method: " + method);
});
`;

test("ASR validation, URL construction, per-device sync, decryption, and secret isolation", async () => {
  const encrypt = (s: string) => "enc:" + Buffer.from(s, "utf8").toString("base64");
  const decrypt = (s: string) => {
    assert.ok(s.startsWith("enc:"));
    return Buffer.from(s.slice(4), "base64").toString("utf8");
  };

  assert.equal(ASR_MODELS.length, 4);

  const bjHttp = configureAsr(
    {
      kind: "standard",
      region: "beijing",
      workspace: "",
      model: "qwen-audio-3.1-asr-flash",
      key: "sk-test-12345678",
    },
    undefined,
    encrypt,
  );
  assert.equal(bjHttp.url, `https://dashscope.aliyuncs.com${ASR_HTTP_PATH}`);
  assert.equal(bjHttp.maskedKey, "••••••••5678");
  assert.ok(bjHttp.encryptedKey.startsWith("enc:"));

  const sgWs = configureAsr(
    {
      kind: "standard",
      region: "singapore",
      workspace: "ws-team42",
      model: "qwen-audio-3.1-asr-flash-streaming",
      key: "",
    },
    bjHttp,
    encrypt,
  );
  assert.equal(
    sgWs.url,
    `wss://ws-team42.ap-southeast-1.maas.aliyuncs.com${ASR_WS_PATH}`,
  );
  assert.equal(sgWs.encryptedKey, bjHttp.encryptedKey);
  assert.equal(sgWs.maskedKey, "••••••••5678");

  const sgDefaultWs = configureAsr(
    {
      region: "singapore",
      model: "qwen-audio-3.1-asr-flash-message",
      key: "sk-next-99990000",
    },
    undefined,
    encrypt,
  );
  assert.equal(sgDefaultWs.url, `wss://dashscope-intl.aliyuncs.com${ASR_WS_PATH}`);

  assert.throws(
    () =>
      configureAsr(
        {
          kind: "standard",
          region: "beijing",
          model: "qwen-audio-3.1-asr-flash-filetrans",
          key: "sk-test-12345678",
        },
        undefined,
        encrypt,
      ),
    /文件转写需要公网音频地址/,
  );

  assert.throws(
    () =>
      configureAsr(
        {
          kind: "token-plan",
          region: "beijing",
          model: "qwen-audio-3.1-asr-flash",
          key: "sk-test-12345678",
        },
        undefined,
        encrypt,
      ),
    /3\.1 语音模型请使用百炼 API Key/,
  );

  assert.throws(
    () =>
      configureAsr(
        {
          region: "beijing",
          workspace: "bad-id",
          model: "qwen-audio-3.1-asr-flash",
          key: "sk-test-12345678",
        },
        undefined,
        encrypt,
      ),
    /业务空间 ID 格式错误/,
  );

  assert.throws(
    () =>
      configureAsr(
        {
          region: "beijing",
          model: "qwen-audio-3.1-asr-flash",
          key: "short",
        },
        undefined,
        encrypt,
      ),
    /请输入有效的百炼 API Key/,
  );

  // Round-trip via validateBridgeConfig & BridgeService
  const dir = await mkdtemp(path.join(os.tmpdir(), "cindy-asr-srv-"));
  const bridge = new BridgeService({
    certDir: dir,
    allowEphemeralPort: true,
    config: validateBridgeConfig(
      {
        enabled: true,
        listen: "127.0.0.1",
        port: 0,
        devices: [],
        projects: [{ id: "p1", name: "Manual", path: dir }],
        codexPath: "/custom/codex",
      },
      { allowEphemeralPort: true },
    ),
    getAccounts: () => ({ accounts: [], readings: new Map() }),
    refreshQuotas: async () => {},
    onPersist: () => {},
    onChange: () => {},
    encryptSecret: encrypt,
    decryptSecret: decrypt,
  });

  try {
    await bridge.start();
    const port = bridge.boundPort!;
    const p1 = bridge.startPairing();
    const pair1 = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: p1.code, name: "Zero1" }),
    });
    const p2 = bridge.startPairing();
    const pair2 = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: p2.code, name: "Zero2" }),
    });

    await bridge.configureAsr({
      kind: "standard",
      region: "beijing",
      workspace: "ws-demo",
      model: "qwen-audio-3.1-asr-flash",
      key: "sk-secret-key-abcd",
    });
    await bridge.syncDeviceAsr(pair1.json.device_id);

    const pub = bridge.publicState();
    assert.equal(pub.capabilities.asr, true);
    assert.equal(pub.asr?.maskedKey, "••••••••abcd");
    assert.equal(pub.devices[0].asrSynced, true);
    assert.equal(pub.devices[0].asrModel, "qwen-audio-3.1-asr-flash");
    assert.equal(pub.devices[1].asrSynced, false);
    const pubJson = JSON.stringify(pub);
    assert.equal(pubJson.includes("sk-secret-key-abcd"), false);
    assert.equal(pubJson.includes("encryptedKey"), false);
    assert.equal(pubJson.includes("enc:"), false);

    const cfg1 = await requestHttps(port, "/api/config", {
      headers: { Authorization: `Bearer ${pair1.json.token}` },
    });
    assert.deepEqual(cfg1.json, {
      asr: {
        key: "sk-secret-key-abcd",
        url: `https://ws-demo.cn-beijing.maas.aliyuncs.com${ASR_HTTP_PATH}`,
        model: "qwen-audio-3.1-asr-flash",
      },
    });

    const cfg2 = await requestHttps(port, "/api/config", {
      headers: { Authorization: `Bearer ${pair2.json.token}` },
    });
    assert.deepEqual(cfg2.json, { asr: null });

    const validated = validateBridgeConfig(bridge.config);
    assert.equal(validated.asr?.encryptedKey, bridge.config.asr?.encryptedKey);
    assert.equal(validated.projects?.[0].path, dir);
    assert.equal(validated.codexPath, "/custom/codex");
    assert.equal(
      decryptDeviceAsr(validated.devices[0], decrypt)?.key,
      "sk-secret-key-abcd",
    );
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("codexDesktopIpc validates platform, directory modes, 4-byte LE framing, discovery, and error mapping", async () => {
  await assert.rejects(
    () => startDesktopTurn("th-1", "hi", "req-1", { platform: "win32" }),
    (err) => err instanceof OwnerUnavailable && /队列/.test(err.message),
  );

  // Keep socket path short (< 104 bytes on macOS)
  const ipcDir = await mkdtemp(path.join("/tmp", "cs-ipc-"));
  await chmod(ipcDir, 0o700);
  const sockPath = path.join(ipcDir, "ipc.sock");
  let scenario: "ok" | "no-client" | "drop-start" = "ok";
  let sawDiscoveryReply = false;

  const server = net.createServer((socket) => {
    createIpcReader(socket, (frame) => {
      if (frame.type === "client-discovery-response") {
        if ((frame.response as any)?.canHandle === false) {
          sawDiscoveryReply = true;
        }
        return;
      }
      if (frame.method === "initialize") {
        // Send client-discovery-request ahead of initialize response to verify handling.
        socket.write(
          encodeIpcFrame({
            type: "client-discovery-request",
            requestId: "disc-req-1",
          }),
        );
        socket.write(
          encodeIpcFrame({
            type: "response",
            requestId: frame.requestId,
            resultType: "success",
            result: { clientId: "client-1" },
          }),
        );
      } else if (frame.method === "thread-owner-discovery") {
        socket.write(
          encodeIpcFrame({
            type: "response",
            requestId: frame.requestId,
            resultType: "success",
            handledByClientId: "desktop-owner-9",
          }),
        );
      } else if (frame.method === "thread-follower-start-turn") {
        if (scenario === "no-client") {
          socket.write(
            encodeIpcFrame({
              type: "response",
              requestId: frame.requestId,
              resultType: "error",
              error: "no-client-found: gone",
            }),
          );
        } else if (scenario === "drop-start") {
          socket.destroy();
        } else {
          const turnStart = (frame.params as any)?.turnStart;
          assert.equal(turnStart.request.input[0].text, "hello desktop");
          socket.write(
            encodeIpcFrame({
              type: "response",
              requestId: frame.requestId,
              resultType: "success",
              result: { result: { turn: { id: "turn-from-ipc" } } },
            }),
          );
        }
      }
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    const turnId = await startDesktopTurn("th-1", "hello desktop", "req-1", {
      platform: "darwin",
      socketPath: sockPath,
    });
    assert.equal(turnId, "turn-from-ipc");
    assert.equal(sawDiscoveryReply, true);

    scenario = "no-client";
    await assert.rejects(
      () =>
        startDesktopTurn("th-1", "hello", "req-2", {
          platform: "darwin",
          socketPath: sockPath,
        }),
      (err) => err instanceof OwnerUnavailable,
    );

    scenario = "drop-start";
    await assert.rejects(
      () =>
        startDesktopTurn("th-1", "hello", "req-3", {
          platform: "darwin",
          socketPath: sockPath,
        }),
      (err) => err instanceof DeliveryUnconfirmed,
    );

    // Group-writable directory must be rejected
    await chmod(ipcDir, 0o775);
    await assert.rejects(
      () =>
        startDesktopTurn("th-1", "hello", "req-4", {
          platform: "darwin",
          socketPath: sockPath,
        }),
      (err) => err instanceof OwnerUnavailable,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(ipcDir, { recursive: true, force: true });
  }
});

test("CodexRpcAdapter + BridgeSessionController + BridgeService full Phase 2 integration", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "cindy-p2-int-"));
  const ipcDir = await mkdtemp(path.join("/tmp", "cs-p2-ipc-"));
  await chmod(ipcDir, 0o700);
  const sockPath = path.join(ipcDir, "ipc.sock");
  const bridgeDir = path.join(workDir, "bridge");
  const projADir = path.join(workDir, "proj-a");
  const manualDir = path.join(workDir, "manual-proj");
  const projASymlink = path.join(workDir, "proj-a-link");
  const fakeScriptPath = path.join(workDir, "fake-codex.cjs");

  await mkdir(projADir, { recursive: true });
  await mkdir(manualDir, { recursive: true });
  await mkdir(bridgeDir, { recursive: true });
  await symlink(projADir, projASymlink);
  await writeFile(fakeScriptPath, FAKE_CODEX_SERVER_JS, "utf8");
  process.env.FAKE_CODEX_DIR = workDir;

  // Live Mac desktop IPC mock server
  const ipcServer = net.createServer((socket) => {
    createIpcReader(socket, (frame) => {
      if (frame.method === "initialize") {
        socket.write(
          encodeIpcFrame({
            type: "response",
            requestId: frame.requestId,
            resultType: "success",
            result: { clientId: "client-99" },
          }),
        );
      } else if (frame.method === "thread-owner-discovery") {
        socket.write(
          encodeIpcFrame({
            type: "response",
            requestId: frame.requestId,
            resultType: "success",
            handledByClientId: "desktop-window-1",
          }),
        );
      } else if (frame.method === "thread-follower-start-turn") {
        socket.write(
          encodeIpcFrame({
            type: "response",
            requestId: frame.requestId,
            resultType: "success",
            result: { result: { turn: { id: "desktop-turn-1" } } },
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => ipcServer.listen(sockPath, resolve));

  const codex = new CodexRpcAdapter({
    executable: process.execPath,
    args: [fakeScriptPath],
    rpcTimeoutMs: 5000,
    taskTimeoutMs: 60_000,
    startDesktopTurnFn: (threadId, text, requestId) =>
      startDesktopTurn(threadId, text, requestId, {
        platform: "darwin",
        socketPath: sockPath,
      }),
  });

  const cfg = validateBridgeConfig(
    {
      enabled: true,
      listen: "127.0.0.1",
      port: 0,
      devices: [],
      projects: [],
    },
    { allowEphemeralPort: true },
  );

  let controller = new BridgeSessionController({
    bridgeDir,
    codex,
    getManualProjects: () => cfg.projects ?? [],
    setManualProjects: (next) => {
      cfg.projects = next;
    },
  });
  await controller.init();

  const accounts: Account[] = [
    { id: "c1", provider: "codex", name: "Codex", enabled: true },
  ];
  const readings = new Map<string, Reading>();
  const bridge = new BridgeService({
    certDir: bridgeDir,
    allowEphemeralPort: true,
    config: cfg,
    getAccounts: () => ({ accounts, readings }),
    refreshQuotas: async () => {},
    onPersist: () => {},
    onChange: () => {},
    encryptSecret: (s) => "enc:" + s,
    decryptSecret: (s) => s.replace(/^enc:/, ""),
    sessionHandler: (req) => controller.handleRequest(req),
    onStop: () => codex.close(),
  });

  try {
    await bridge.start();
    const port = bridge.boundPort!;

    const info = await requestHttps(port, "/api/info");
    assert.equal(info.status, 200);
    assert.equal(info.json.capabilities.asr, true);
    assert.equal(info.json.capabilities.sessions, true);

    const p1 = bridge.startPairing();
    const d1 = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: p1.code, name: "Device 1" }),
    });
    const p2 = bridge.startPairing();
    const d2 = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: p2.code, name: "Device 2" }),
    });
    const auth1 = { Authorization: `Bearer ${d1.json.token}` };
    const auth2 = { Authorization: `Bearer ${d2.json.token}` };

    // Manual project deduplication (symlink to projA should be omitted; unique manualDir included)
    await controller.addManualProject("DupProjA", projASymlink);
    await controller.addManualProject("ManualOnly", manualDir);
    const projRes = await requestHttps(port, "/api/projects", { headers: auth1 });
    assert.equal(projRes.status, 200);
    assert.equal(projRes.json.standalone, "standalone");
    assert.deepEqual(
      projRes.json.projects.map((p: any) => p.name),
      ["Project A", "ManualOnly"],
    );

    // Sessions sorted descending by updatedAt + standalone
    const sessRes = await requestHttps(port, "/api/sessions?project=proj-a-id", {
      headers: auth1,
    });
    assert.equal(sessRes.status, 200);
    assert.deepEqual(
      sessRes.json.sessions.map((s: any) => s.id),
      ["t-top", "t-mid", "t-old"],
    );

    const standaloneSess = await requestHttps(
      port,
      "/api/sessions?project=standalone",
      { headers: auth1 },
    );
    assert.equal(standaloneSess.status, 200);
    assert.equal(standaloneSess.json.sessions[0].id, "t-standalone");

    // History: cross-project rejected (400), [图片] + skipping commentary + 10-msg limit
    const badHist = await requestHttps(
      port,
      "/api/history?project=proj-a-id&thread_id=t-wrong-proj",
      { headers: auth1 },
    );
    assert.equal(badHist.status, 400);

    const hist = await requestHttps(
      port,
      "/api/history?project=proj-a-id&thread_id=t-history",
      { headers: auth1 },
    );
    assert.equal(hist.status, 200);
    assert.equal(hist.json.messages.length, 10);
    assert.equal(hist.json.messages[0].text, "msg1");
    assert.equal(hist.json.messages[7].text, "msg8");
    assert.equal(hist.json.messages[8].text, "look\n[图片]\n[图片]");
    assert.equal(hist.json.messages[9].text, "msg10");
    assert.equal(
      hist.json.messages.some((m: any) => m.text.includes("INTERNAL THOUGHT")),
      false,
    );

    // Task validation errors
    const badReqId = await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: null,
        text: "hi",
        request_id: "not-a-uuid",
      }),
    });
    assert.equal(badReqId.status, 400);

    // Streaming delta join + 18,000 cap + idempotency + per-device isolation
    const streamId = randomUUID();
    const submitted = await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: null,
        text: "STREAM_LONG",
        request_id: streamId,
      }),
    });
    assert.equal(submitted.status, 200);
    assert.ok(submitted.json.thread_id);

    // Idempotent duplicate POST
    const dupPost = await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: null,
        text: "STREAM_LONG",
        request_id: streamId,
      }),
    });
    assert.equal(dupPost.status, 200);
    assert.equal(dupPost.json.thread_id, submitted.json.thread_id);

    // Device 2 cannot access Device 1 task
    const foreignGet = await requestHttps(port, `/api/tasks/${streamId}`, {
      headers: auth2,
    });
    assert.equal(foreignGet.status, 404);

    let streamDone: any;
    for (let i = 0; i < 30; i++) {
      const poll = await requestHttps(port, `/api/tasks/${streamId}`, {
        headers: auth1,
      });
      if (poll.json.status === "completed") {
        streamDone = poll.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(streamDone.status, "completed");
    assert.equal(streamDone.text.length, 18_000);
    assert.ok(streamDone.text.endsWith(":TAIL"));

    // Approval accept flow
    const approveAcceptId = randomUUID();
    await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: "t-app-accept",
        text: "NEED_APPROVAL",
        request_id: approveAcceptId,
      }),
    });
    let waitingApproval: any;
    for (let i = 0; i < 30; i++) {
      const poll = await requestHttps(port, `/api/tasks/${approveAcceptId}`, {
        headers: auth1,
      });
      if (poll.json.status === "approval") {
        waitingApproval = poll.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(waitingApproval.status, "approval");
    assert.equal(waitingApproval.approval.params.command, "ls -la");

    const approved = await requestHttps(
      port,
      `/api/tasks/${approveAcceptId}/approve`,
      {
        method: "POST",
        headers: auth1,
        body: JSON.stringify({ decision: "accept" }),
      },
    );
    assert.equal(approved.status, 200);

    let acceptFinal: any;
    for (let i = 0; i < 30; i++) {
      const poll = await requestHttps(port, `/api/tasks/${approveAcceptId}`, {
        headers: auth1,
      });
      if (poll.json.status === "completed") {
        acceptFinal = poll.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(acceptFinal.text, "已批准执行");

    // Approval decline flow
    const approveDeclineId = randomUUID();
    await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: "t-app-decline",
        text: "NEED_APPROVAL",
        request_id: approveDeclineId,
      }),
    });
    for (let i = 0; i < 30; i++) {
      const poll = await requestHttps(port, `/api/tasks/${approveDeclineId}`, {
        headers: auth1,
      });
      if (poll.json.status === "approval") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await requestHttps(port, `/api/tasks/${approveDeclineId}/approve`, {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({ decision: "decline" }),
    });
    let declineFinal: any;
    for (let i = 0; i < 30; i++) {
      const poll = await requestHttps(port, `/api/tasks/${approveDeclineId}`, {
        headers: auth1,
      });
      if (poll.json.status === "interrupted") {
        declineFinal = poll.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(declineFinal.text, "用户已拒绝");

    // Stop active local task via turn/interrupt
    const stopId = randomUUID();
    await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: "t-stop",
        text: "WAIT_INTERRUPT",
        request_id: stopId,
      }),
    });
    const stopped = await requestHttps(port, `/api/tasks/${stopId}/stop`, {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({}),
    });
    assert.equal(stopped.status, 200);
    let stoppedFinal = stopped.json;
    for (let i = 0; i < 30 && stoppedFinal.status !== "interrupted"; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const poll = await requestHttps(port, `/api/tasks/${stopId}`, {
        headers: auth1,
      });
      stoppedFinal = poll.json;
    }
    assert.equal(stoppedFinal.status, "interrupted");

    // Busy-owner Mac Unix-socket direct delivery
    const desktopDirectId = randomUUID();
    const directRes = await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: "t-busy-direct",
        text: "via desktop ipc",
        request_id: desktopDirectId,
      }),
    });
    assert.equal(directRes.status, 200);
    assert.equal(directRes.json.execution, "desktop");

    // First poll: unfinalized interrupted without completedAt -> stays running!
    const poll1 = await requestHttps(port, `/api/tasks/${desktopDirectId}`, {
      headers: auth1,
    });
    assert.equal(poll1.json.status, "running");

    // Stop while desktop turn is running rejects with 503
    const stopDesktop = await requestHttps(
      port,
      `/api/tasks/${desktopDirectId}/stop`,
      { method: "POST", headers: auth1, body: JSON.stringify({}) },
    );
    assert.equal(stopDesktop.status, 503);

    // Second poll: finalized with completedAt -> completed and blocks joined with \n\n
    const poll2 = await requestHttps(port, `/api/tasks/${desktopDirectId}`, {
      headers: auth1,
    });
    assert.equal(poll2.json.status, "completed");
    assert.equal(poll2.json.text, "first block\n\nsecond block");

    // Busy-owner queue fallback + queue cancel
    const queueId = randomUUID();
    const queueRes = await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: "t-busy-queue",
        text: "via queue",
        request_id: queueId,
      }),
    });
    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.json.status, "queued");
    assert.equal(queueRes.json.execution, "desktop");

    const cancelQueue = await requestHttps(port, `/api/tasks/${queueId}/stop`, {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({}),
    });
    assert.equal(cancelQueue.status, 200);
    assert.equal(cancelQueue.json.status, "interrupted");

    // Subprocess exit marks in-flight task uncertain and respawns automatically
    const crashId = randomUUID();
    await requestHttps(port, "/api/tasks", {
      method: "POST",
      headers: auth1,
      body: JSON.stringify({
        project: "proj-a-id",
        thread_id: "t-crash",
        text: "CRASH_SERVER",
        request_id: crashId,
      }),
    });
    let uncertainTask: any;
    for (let i = 0; i < 40; i++) {
      const poll = await requestHttps(port, `/api/tasks/${crashId}`, {
        headers: auth1,
      });
      if (poll.json.status === "uncertain") {
        uncertainTask = poll.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(uncertainTask.status, "uncertain");

    const afterRespawn = await requestHttps(port, "/api/projects", {
      headers: auth1,
    });
    assert.equal(afterRespawn.status, 200);
    assert.equal(
      Number((await readFile(path.join(workDir, "starts.txt"), "utf8")).trim()),
      2,
    );

    // Persisted task ownership across controller restart returns unknown for owner and 404 for foreign device
    const restartedCodex = new CodexRpcAdapter({
      executable: process.execPath,
      args: [fakeScriptPath],
    });
    const restartedController = new BridgeSessionController({
      bridgeDir,
      codex: restartedCodex,
      getManualProjects: () => cfg.projects ?? [],
      setManualProjects: () => {},
    });
    await restartedController.init();
    controller = restartedController;

    const unknownOwner = await requestHttps(port, `/api/tasks/${streamId}`, {
      headers: auth1,
    });
    assert.equal(unknownOwner.status, 200);
    assert.equal(unknownOwner.json.status, "unknown");
    assert.equal(unknownOwner.json.error, "提交状态待核对");

    const foreignAfterRestart = await requestHttps(
      port,
      `/api/tasks/${streamId}`,
      { headers: auth2 },
    );
    assert.equal(foreignAfterRestart.status, 404);
    await restartedCodex.close();
  } finally {
    delete process.env.FAKE_CODEX_DIR;
    await bridge.stop();
    await new Promise<void>((resolve) => ipcServer.close(() => resolve()));
    await rm(ipcDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});
