import { spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  DeliveryUnconfirmed,
  OwnerUnavailable,
  startDesktopTurn,
} from "./codexDesktopIpc.js";

export const THREAD_BUSY_MESSAGE =
  "会话由电脑端占用，请释放会话后重试，或选择其他会话。";

const MAX_TASK_TEXT_CHARS = 18_000;

export class ThreadBusy extends Error {
  constructor(message = THREAD_BUSY_MESSAGE) {
    super(message);
    this.name = "ThreadBusy";
  }
}

export class CodexValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexValidationError";
  }
}

export class CodexNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexNotFoundError";
  }
}

export class RpcTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcTimeoutError";
  }
}

export interface CodexProjectRaw {
  id: string;
  name: string;
  roots: { path: string }[];
}

export interface CodexSessionSummary {
  id: string;
  title: string;
  updated_at: unknown;
  status: unknown;
}

export interface CodexHistoryMessage {
  role: "user" | "assistant";
  text: string;
}

export interface CodexApprovalPublic {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

export interface CodexTaskPublic {
  id: string;
  thread_id: string | null;
  status: string;
  text: string;
  approval: CodexApprovalPublic | null;
  error: unknown;
  execution?: "desktop";
}

interface InternalTask {
  id: string;
  thread_id: string | null;
  status: string;
  text: string;
  approval: CodexApprovalPublic | null;
  error: unknown;
  execution?: "desktop";
  _turnId?: string;
  _submissionId?: string;
  _messageItem?: string | null;
  _deadlineTimer?: ReturnType<typeof setTimeout>;
}

export interface CodexRpcAdapterOptions {
  executable?: string;
  args?: string[];
  rpcTimeoutMs?: number;
  taskTimeoutMs?: number;
  startDesktopTurnFn?: typeof startDesktopTurn;
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

function isFilePresent(candidate: string): boolean {
  try {
    accessSync(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize filesystem path using realpath with case folding on macOS and Windows.
 */
export async function normalizeFsPath(rawPath: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(rawPath);
  } catch {
    resolved = path.resolve(rawPath);
  }
  return process.platform === "darwin" || process.platform === "win32"
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Resolve the Codex CLI executable across macOS, Linux, and Windows.
 */
export function resolveCodexCommand(
  configured?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (configured && configured.trim()) {
    return configured.trim();
  }
  if (platform === "win32") {
    const candidates = [
      env.APPDATA ? path.join(env.APPDATA, "npm", "codex.cmd") : "",
      env.USERPROFILE
        ? path.join(env.USERPROFILE, ".local", "bin", "codex.exe")
        : "",
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (isFilePresent(candidate)) return candidate;
    }
    return "codex";
  }

  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const searchDirs = [
    ...pathDirs,
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, "codex");
    if (isFilePresent(candidate)) return candidate;
  }
  return "codex";
}

function buildSpawnArgs(
  executable: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; spawnArgs: string[] } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    return {
      command: process.env.ComSpec || "cmd.exe",
      spawnArgs: ["/d", "/s", "/c", executable, ...args],
    };
  }
  return { command: executable, spawnArgs: args };
}

/**
 * Thread-safe, pure Node.js JSON-lines RPC adapter for `codex app-server`.
 */
export class CodexRpcAdapter {
  private readonly rpcTimeoutMs: number;
  private readonly taskTimeoutMs: number;
  private readonly startDesktopTurnFn: typeof startDesktopTurn;
  private readonly configuredExecutable?: string;
  private readonly customArgs?: string[];

  private process: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private startPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private stdoutBuffer = "";
  private counter = 0;

  private readonly pending = new Map<number, PendingRpc>();
  private readonly tasks = new Map<string, InternalTask>();
  private readonly active = new Map<string, string>();

  constructor(options: CodexRpcAdapterOptions = {}) {
    this.configuredExecutable = options.executable;
    this.customArgs = options.args;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.taskTimeoutMs = options.taskTimeoutMs ?? 1_800_000;
    this.startDesktopTurnFn = options.startDesktopTurnFn ?? startDesktopTurn;
  }

  private async ensureStarted(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise;
    }
    if (this.process && !this.process.killed) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const promise = (async () => {
      const executable = resolveCodexCommand(this.configuredExecutable);
      const args = this.customArgs ?? ["app-server"];
      const { command, spawnArgs } = buildSpawnArgs(executable, args);
      const child = spawn(command, spawnArgs, {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });

      this.process = child;
      this.stdoutBuffer = "";

      child.stdin.on("error", () => {
        // Handled via close/disconnect handler.
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (this.process !== child) return;
        this.onStdout(chunk);
      });
      child.once("error", (err: Error) => {
        if (this.process !== child) return;
        this.handleDisconnect(err.message || "Codex app-server disconnected");
      });
      child.once("close", () => {
        if (this.process !== child) return;
        this.handleDisconnect("Codex app-server disconnected");
      });

      try {
        await this.rawRpc("initialize", {
          clientInfo: { name: "cindy-status", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        });
        this.rawSend({ method: "initialized" });
      } catch (err) {
        this.handleDisconnect(
          err instanceof Error ? err.message : "Codex initialize failed",
        );
        try {
          child.kill();
        } catch {
          // Ignore kill failure
        }
        throw err;
      }
    })();

    this.startPromise = promise;
    try {
      await promise;
    } catch (err) {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
      throw err;
    }
  }

  private handleDisconnect(failure: string): void {
    this.process = null;
    this.startPromise = null;
    this.stdoutBuffer = "";

    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(failure));
      this.pending.delete(id);
    }

    for (const task of this.tasks.values()) {
      if (
        task.status === "starting" ||
        task.status === "queued" ||
        task.status === "running" ||
        task.status === "inProgress" ||
        task.status === "approval"
      ) {
        this.clearDeadline(task);
        task.status = "uncertain";
        task.error = failure;
      }
    }
    this.active.clear();
  }

  private rawSend(message: Record<string, unknown>): void {
    const child = this.process;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("Codex app-server disconnected");
    }
    child.stdin.write(JSON.stringify(message) + "\n", "utf8");
  }

  private rawRpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.counter += 1;
    const ident = this.counter;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(ident);
        reject(new RpcTimeoutError("Codex RPC timed out: " + method));
      }, this.rpcTimeoutMs);
      timer.unref?.();

      this.pending.set(ident, { resolve, reject, timer, method });
      try {
        this.rawSend({ id: ident, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(ident);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    return this.rawRpc(method, params);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim()) {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch (err) {
          this.handleDisconnect(
            err instanceof Error ? err.message : "Invalid Codex JSON output",
          );
          return;
        }
        this.handleMessage(message);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleMessage(message: Record<string, unknown>): void {
    if (typeof message.method !== "string") {
      const id = message.id as number | undefined;
      if (id === undefined || id === null) return;
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      clearTimeout(waiter.timer);

      if ("error" in message && message.error !== undefined) {
        const error = message.error;
        const detail =
          error && typeof error === "object" && "message" in error
            ? String((error as { message?: unknown }).message ?? "")
            : String(error);
        if (
          waiter.method === "thread/resume" &&
          detail.toLowerCase().includes("already has an active writer")
        ) {
          waiter.reject(new ThreadBusy(THREAD_BUSY_MESSAGE));
          return;
        }
        waiter.reject(new Error(detail || "Codex 请求失败"));
        return;
      }

      waiter.resolve((message.result as Record<string, unknown>) || {});
      return;
    }

    this.handleEvent(message);
  }

  private handleEvent(message: Record<string, unknown>): void {
    const method = String(message.method);
    const p =
      (message.params as Record<string, unknown> | undefined) ?? {};
    const threadId = typeof p.threadId === "string" ? p.threadId : "";
    const activeTaskId = threadId ? this.active.get(threadId) : undefined;
    const task = activeTaskId ? this.tasks.get(activeTaskId) : undefined;
    const hasRequestId =
      "id" in message && message.id !== undefined && message.id !== null;

    if (!task) {
      if (hasRequestId) {
        try {
          this.rawSend({
            id: message.id,
            error: { code: -32601, message: "Unsupported request" },
          });
        } catch {
          // Ignore send failure
        }
      }
      return;
    }

    if (hasRequestId) {
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval"
      ) {
        task.status = "approval";
        task.approval = {
          id: message.id as number | string,
          method,
          params: p,
        };
      } else {
        try {
          this.rawSend({
            id: message.id,
            error: { code: -32601, message: "Unsupported interactive request" },
          });
        } catch {
          // Ignore send failure
        }
      }
      return;
    }

    if (method === "turn/started") {
      const turn = p.turn as { id?: unknown } | undefined;
      if (typeof turn?.id === "string") {
        task._turnId = turn.id;
      }
    } else if (method === "item/agentMessage/delta") {
      const itemId = typeof p.itemId === "string" ? p.itemId : null;
      const newBlock =
        Boolean(task.text) && Boolean(itemId) && task._messageItem !== itemId;
      const separator = newBlock ? "\n\n" : "";
      const delta = typeof p.delta === "string" ? p.delta : "";
      task.text = (task.text + separator + delta).slice(-MAX_TASK_TEXT_CHARS);
      task._messageItem = itemId;
    } else if (method === "turn/completed") {
      const turn = (p.turn as Record<string, unknown> | undefined) ?? {};
      task.status =
        typeof turn.status === "string" ? turn.status : "completed";
      task.error = turn.error ?? null;
      task.approval = null;
      this.clearDeadline(task);
      if (threadId) {
        this.active.delete(threadId);
      }
    }
  }

  private clearDeadline(task: InternalTask): void {
    if (task._deadlineTimer) {
      clearTimeout(task._deadlineTimer);
      task._deadlineTimer = undefined;
    }
  }

  private armDeadline(task: InternalTask): void {
    this.clearDeadline(task);
    if (
      task.status !== "running" &&
      task.status !== "approval"
    ) {
      return;
    }
    const timer = setTimeout(() => {
      task._deadlineTimer = undefined;
      if (task.status !== "running" && task.status !== "approval") {
        return;
      }
      void this.stop(task.id).catch((err) => {
        task.status = "uncertain";
        task.error = err instanceof Error ? err.message : String(err);
      });
    }, this.taskTimeoutMs);
    timer.unref?.();
    task._deadlineTimer = timer;
  }

  private snapshot(ident: string): CodexTaskPublic {
    const t = this.tasks.get(ident);
    if (!t) {
      throw new CodexNotFoundError("任务不存在");
    }
    const out: CodexTaskPublic = {
      id: t.id,
      thread_id: t.thread_id,
      status: t.status,
      text: t.text,
      approval: t.approval
        ? structuredClone(t.approval)
        : null,
      error: t.error !== undefined && t.error !== null ? structuredClone(t.error) : null,
    };
    if (t.execution) {
      out.execution = t.execution;
    }
    return out;
  }

  private async pages<T>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    while (true) {
      const data = await this.rpc(method, {
        ...params,
        limit: 100,
        cursor,
      });
      const page = Array.isArray(data.data) ? (data.data as T[]) : [];
      items.push(...page);
      cursor =
        typeof data.nextCursor === "string" && data.nextCursor
          ? data.nextCursor
          : null;
      if (!cursor) {
        return items;
      }
    }
  }

  async projects(): Promise<CodexProjectRaw[]> {
    return this.pages<CodexProjectRaw>("project/list", {});
  }

  async sessions(
    cwd: string,
    projectId?: string,
    roots?: string[],
  ): Promise<CodexSessionSummary[]> {
    const filters = {
      modelProviders: [],
      sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
      sortKey: "updated_at",
    };
    const threads = new Map<string, Record<string, unknown>>();

    if (projectId) {
      const byProject = await this.pages<Record<string, unknown>>(
        "thread/list",
        { projectId, ...filters },
      );
      for (const thread of byProject) {
        if (typeof thread.id === "string") {
          threads.set(thread.id, thread);
        }
      }
    }

    const cwdTarget = roots && roots.length > 0 ? roots : path.resolve(cwd);
    const byCwd = await this.pages<Record<string, unknown>>("thread/list", {
      cwd: cwdTarget,
      ...filters,
    });
    for (const thread of byCwd) {
      if (typeof thread.id !== "string") continue;
      if (
        !projectId ||
        thread.projectId === null ||
        thread.projectId === undefined ||
        thread.projectId === projectId
      ) {
        if (!threads.has(thread.id)) {
          threads.set(thread.id, thread);
        }
      }
    }

    const ordered = [...threads.values()].sort(
      (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    );
    return ordered.map((t) => ({
      id: String(t.id),
      title: String(t.name || t.preview || ""),
      updated_at: t.updatedAt ?? null,
      status: t.status ?? null,
    }));
  }

  private async checkThreadProject(
    threadId: string,
    cwd: string,
    projectId?: string,
    roots?: string[],
  ): Promise<void> {
    const res = await this.rpc("thread/read", {
      threadId,
      includeTurns: false,
    });
    const existing = res.thread as Record<string, unknown> | undefined;
    if (!existing || typeof existing.cwd !== "string") {
      throw new CodexNotFoundError("会话不存在");
    }
    const membership =
      typeof existing.projectId === "string" ? existing.projectId : null;
    const normalizedExisting = await normalizeFsPath(existing.cwd);
    const candidateRoots = roots && roots.length > 0 ? roots : [cwd];
    const normalizedRoots = new Set(
      await Promise.all(candidateRoots.map((r) => normalizeFsPath(r))),
    );
    const sameRoot = normalizedRoots.has(normalizedExisting);
    const matches =
      projectId && membership ? membership === projectId : sameRoot;
    if (!matches) {
      throw new CodexValidationError("会话不属于所选项目");
    }
  }

  async history(
    threadId: string,
    cwd: string,
    projectId?: string,
    roots?: string[],
  ): Promise<CodexHistoryMessage[]> {
    await this.checkThreadProject(threadId, cwd, projectId, roots);
    const messages: CodexHistoryMessage[] = [];
    let cursor: string | null = null;

    while (messages.length < 10) {
      const page = await this.rpc("thread/turns/list", {
        threadId,
        itemsView: "full",
        limit: 10,
        cursor,
      });
      const turns = Array.isArray(page.data)
        ? (page.data as Record<string, unknown>[])
        : [];
      for (const turn of turns) {
        const items = Array.isArray(turn.items)
          ? (turn.items as Record<string, unknown>[])
          : [];
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i];
          let role: "user" | "assistant";
          let text: string;
          if (item.type === "userMessage") {
            const parts: string[] = [];
            const content = Array.isArray(item.content)
              ? (item.content as Record<string, unknown>[])
              : [];
            for (const part of content) {
              if (part.type === "text" && typeof part.text === "string") {
                parts.push(part.text);
              } else if (
                part.type === "image" ||
                part.type === "localImage"
              ) {
                parts.push("[图片]");
              }
            }
            role = "user";
            text = parts.join("\n");
          } else if (
            item.type === "agentMessage" &&
            item.phase !== "commentary"
          ) {
            role = "assistant";
            text = typeof item.text === "string" ? item.text : "";
          } else {
            continue;
          }

          if (text.trim()) {
            messages.push({ role, text });
          }
          if (messages.length === 10) {
            return messages.reverse();
          }
        }
      }
      cursor =
        typeof page.nextCursor === "string" && page.nextCursor
          ? page.nextCursor
          : null;
      if (!cursor) {
        break;
      }
    }

    return messages.reverse();
  }

  async submit(
    cwd: string,
    threadId: string | null,
    text: string,
    requestId: string,
    projectId?: string,
    roots?: string[],
  ): Promise<CodexTaskPublic> {
    const absCwd = path.resolve(cwd);
    if (this.tasks.has(requestId)) {
      return this.snapshot(requestId);
    }

    const task: InternalTask = {
      id: requestId,
      thread_id: threadId,
      status: "starting",
      text: "",
      approval: null,
      error: null,
    };
    this.tasks.set(requestId, task);

    if (threadId && this.active.has(threadId)) {
      task.status = "blocked";
      task.error = THREAD_BUSY_MESSAGE;
      return this.snapshot(requestId);
    }

    if (threadId) {
      this.active.set(threadId, requestId);
    }

    let targetThreadId = threadId;
    try {
      if (targetThreadId) {
        await this.checkThreadProject(targetThreadId, absCwd, projectId, roots);
        try {
          await this.rpc("thread/resume", {
            threadId: targetThreadId,
            excludeTurns: true,
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
          });
        } catch (err) {
          if (err instanceof ThreadBusy) {
            return await this.submitToOwner(task, text);
          }
          throw err;
        }
      } else {
        const params: Record<string, unknown> = {
          cwd: absCwd,
          approvalPolicy: "on-request",
          sandbox: "workspace-write",
        };
        if (projectId) {
          params.projectId = projectId;
        }
        const started = await this.rpc("thread/start", params);
        const startedThread = started.thread as { id?: unknown } | undefined;
        if (typeof startedThread?.id !== "string" || !startedThread.id) {
          throw new Error("Codex 未返回有效会话 ID");
        }
        targetThreadId = startedThread.id;
      }

      task.thread_id = targetThreadId;
      task.status = "running";
      this.active.set(targetThreadId, requestId);

      const response = await this.rpc("turn/start", {
        threadId: targetThreadId,
        input: [{ type: "text", text }],
      });
      const turn = response.turn as { id?: unknown } | undefined;
      if (typeof turn?.id === "string") {
        task._turnId = turn.id;
      }
      this.armDeadline(task);
    } catch (err) {
      if (err instanceof CodexValidationError) {
        this.tasks.delete(requestId);
        if (targetThreadId && this.active.get(targetThreadId) === requestId) {
          this.active.delete(targetThreadId);
        }
        throw err;
      }
      const status =
        err instanceof ThreadBusy
          ? "blocked"
          : err instanceof RpcTimeoutError || err instanceof DeliveryUnconfirmed
            ? "uncertain"
            : "failed";
      task.status = status;
      task.error = err instanceof Error ? err.message : String(err);
      if (
        status !== "uncertain" &&
        targetThreadId &&
        this.active.get(targetThreadId) === requestId
      ) {
        this.active.delete(targetThreadId);
      }
    }

    return this.task(requestId);
  }

  private async submitToOwner(
    task: InternalTask,
    text: string,
  ): Promise<CodexTaskPublic> {
    const threadId = task.thread_id!;
    const ident = task.id;
    if (await this.canDeliverDirectly(threadId)) {
      try {
        const turnId = await this.startDesktopTurnFn(threadId, text, ident);
        task.status = "running";
        task.execution = "desktop";
        task._turnId = turnId;
        return this.snapshot(ident);
      } catch (err) {
        if (!(err instanceof OwnerUnavailable)) {
          throw err;
        }
      }
    }

    const res = await this.rpc("thread/queue/add", {
      threadId,
      input: [{ type: "text", text }],
      clientUserMessageId: ident,
    });
    const accepted = res.queuedSubmission as { id?: unknown } | undefined;
    task.status = "queued";
    task.execution = "desktop";
    task._submissionId =
      typeof accepted?.id === "string" ? accepted.id : undefined;
    return this.snapshot(ident);
  }

  private async canDeliverDirectly(threadId: string): Promise<boolean> {
    try {
      const latestRes = await this.rpc("thread/turns/list", {
        threadId,
        itemsView: "notLoaded",
        limit: 1,
      });
      const waitingRes = await this.rpc("thread/queue/list", {
        threadId,
        limit: 1,
      });
      const latest = Array.isArray(latestRes.data)
        ? (latestRes.data as Record<string, unknown>[])
        : [];
      const waiting = Array.isArray(waitingRes.data) ? waitingRes.data : [];
      return Boolean(
        latest.length > 0 &&
          latest[0].completedAt &&
          (latest[0].status === "completed" ||
            latest[0].status === "failed" ||
            latest[0].status === "interrupted") &&
          waiting.length === 0,
      );
    } catch {
      return false;
    }
  }

  private async desktopTurn(
    task: InternalTask,
  ): Promise<Record<string, unknown> | null> {
    const result = await this.rpc("thread/turns/list", {
      threadId: task.thread_id,
      itemsView: "full",
      limit: 12,
    });
    const turns = Array.isArray(result.data)
      ? (result.data as Record<string, unknown>[])
      : [];
    for (const turn of turns) {
      if (task._turnId && turn.id === task._turnId) {
        return turn;
      }
      const items = Array.isArray(turn.items)
        ? (turn.items as Record<string, unknown>[])
        : [];
      if (
        items.some(
          (item) =>
            item.type === "userMessage" && item.clientId === task.id,
        )
      ) {
        return turn;
      }
    }
    return null;
  }

  private async refreshDesktop(task: InternalTask): Promise<void> {
    const turn = await this.desktopTurn(task);
    if (!turn) return;

    const items = Array.isArray(turn.items)
      ? (turn.items as Record<string, unknown>[])
      : [];
    const blocks = items
      .filter(
        (item) =>
          item.type === "agentMessage" &&
          typeof item.text === "string" &&
          item.text.length > 0,
      )
      .map((item) =>
        String(item.text).replace(/^[\r\n]+|[\r\n]+$/g, ""),
      )
      .filter(Boolean);
    const text = blocks.join("\n\n").slice(-MAX_TASK_TEXT_CHARS);

    let status = typeof turn.status === "string" ? turn.status : "running";
    // The persisted view can label a live turn interrupted before the owner
    // writes its completion event. Only trust a finalized turn here.
    if (
      (status === "failed" || status === "interrupted") &&
      !turn.completedAt
    ) {
      status = "running";
    }

    const actual = this.tasks.get(task.id);
    if (
      !actual ||
      (actual.status !== "queued" &&
        actual.status !== "running" &&
        actual.status !== "inProgress")
    ) {
      return;
    }

    actual.status = status;
    actual.text = text;
    if (typeof turn.id === "string") {
      actual._turnId = turn.id;
    }
    if (
      status === "completed" ||
      status === "failed" ||
      status === "interrupted"
    ) {
      if (actual.thread_id && this.active.get(actual.thread_id) === actual.id) {
        this.active.delete(actual.thread_id);
      }
    }
  }

  private async cancelDesktop(task: InternalTask): Promise<CodexTaskPublic> {
    if (task._turnId || (await this.desktopTurn(task))) {
      throw new Error("该轮由电脑端执行，请在电脑端停止");
    }
    const result = await this.rpc("thread/queue/delete", {
      threadId: task.thread_id,
      queuedSubmissionId: task._submissionId,
    });
    if (!result.deleted) {
      throw new Error("消息已离开队列，请在电脑端确认状态");
    }
    task.status = "interrupted";
    if (task.thread_id && this.active.get(task.thread_id) === task.id) {
      this.active.delete(task.thread_id);
    }
    return this.snapshot(task.id);
  }

  async task(ident: string): Promise<CodexTaskPublic> {
    const current = this.tasks.get(ident);
    if (!current) {
      throw new CodexNotFoundError("任务不存在");
    }
    if (
      current.execution === "desktop" &&
      (current.status === "queued" ||
        current.status === "running" ||
        current.status === "inProgress")
    ) {
      await this.refreshDesktop(current);
    }
    return this.snapshot(ident);
  }

  async stop(ident: string): Promise<CodexTaskPublic> {
    const task = this.tasks.get(ident);
    if (!task) {
      throw new CodexNotFoundError("任务不存在");
    }
    if (task.execution === "desktop") {
      if (
        task.status === "queued" ||
        task.status === "running" ||
        task.status === "inProgress"
      ) {
        return this.cancelDesktop(task);
      }
      return this.snapshot(ident);
    }
    if (
      task.status !== "running" &&
      task.status !== "approval" &&
      task.status !== "uncertain"
    ) {
      return this.snapshot(ident);
    }
    if (!task._turnId) {
      throw new Error("Turn identity is uncertain; interruption unavailable");
    }
    await this.rpc("turn/interrupt", {
      threadId: task.thread_id,
      turnId: task._turnId,
    });
    return this.task(ident);
  }

  async approve(ident: string, decision: string): Promise<CodexTaskPublic> {
    if (decision !== "accept" && decision !== "decline") {
      throw new CodexValidationError("Invalid approval decision");
    }
    const task = this.tasks.get(ident);
    if (!task) {
      throw new CodexNotFoundError("任务不存在");
    }
    const approval = task.approval;
    if (!approval) {
      throw new CodexValidationError("Task has no pending approval");
    }
    this.rawSend({ id: approval.id, result: { decision } });
    task.approval = null;
    task.status = "running";
    return this.task(ident);
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    const run = (async () => {
      for (const task of this.tasks.values()) {
        this.clearDeadline(task);
      }
      const child = this.process;
      this.handleDisconnect("Codex app-server closed");
      if (!child) return;

      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          resolve();
        };
        child.once("close", finish);
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore kill failure
          }
          finish();
        }, 3000);
        killTimer.unref?.();
        try {
          child.kill();
        } catch {
          finish();
        }
      });
    })();
    this.closePromise = run;
    try {
      await run;
    } finally {
      if (this.closePromise === run) {
        this.closePromise = null;
      }
    }
  }
}
