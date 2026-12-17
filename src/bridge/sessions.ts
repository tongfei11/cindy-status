import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CodexNotFoundError,
  CodexRpcAdapter,
  CodexValidationError,
  normalizeFsPath,
  type CodexSessionSummary,
} from "./codexRpc.js";
import { BridgeHttpError, type BridgeSessionRequest } from "./server.js";
import { sanitizeDeviceName, type ManualProjectRecord } from "./types.js";

export const STANDALONE_PROJECT_ID = "standalone";
const MAX_PERSISTED_TASKS = 200;
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PublishedProject {
  id: string;
  name: string;
  path: string;
  roots?: string[];
  source: "codex" | "manual";
}

interface TaskOwnerRecord {
  deviceId: string;
  threadId: string | null;
}

export interface BridgeSessionControllerOptions {
  bridgeDir: string;
  codex: CodexRpcAdapter;
  getManualProjects: () => ManualProjectRecord[];
  setManualProjects: (projects: ManualProjectRecord[]) => Promise<void> | void;
  onChange?: () => void;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

async function isExistingDirectory(candidate: string): Promise<boolean> {
  if (!path.isAbsolute(candidate)) return false;
  try {
    const info = await stat(candidate);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export class BridgeSessionController {
  private readonly bridgeDir: string;
  public readonly standaloneDir: string;
  private readonly tasksFilePath: string;
  private readonly taskOwners = new Map<string, TaskOwnerRecord>();
  private saveTasksQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: BridgeSessionControllerOptions) {
    this.bridgeDir = path.resolve(options.bridgeDir);
    this.standaloneDir = path.join(this.bridgeDir, "standalone");
    this.tasksFilePath = path.join(this.bridgeDir, "tasks.json");
  }

  async init(): Promise<void> {
    await mkdir(this.bridgeDir, { recursive: true, mode: 0o700 });
    await mkdir(this.standaloneDir, { recursive: true, mode: 0o700 });
    try {
      const raw = JSON.parse(
        await readFile(this.tasksFilePath, "utf8"),
      ) as Record<string, unknown>;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const entries = Object.entries(raw).slice(-MAX_PERSISTED_TASKS);
        for (const [taskId, value] of entries) {
          if (!value || typeof value !== "object") continue;
          const record = value as Record<string, unknown>;
          if (typeof record.deviceId !== "string" || !record.deviceId) {
            continue;
          }
          this.taskOwners.set(taskId, {
            deviceId: record.deviceId,
            threadId:
              typeof record.threadId === "string" ? record.threadId : null,
          });
        }
      }
    } catch {
      // Missing or invalid tasks.json starts clean
    }
  }

  private persistTasks(): Promise<void> {
    while (this.taskOwners.size > MAX_PERSISTED_TASKS) {
      const oldestKey = this.taskOwners.keys().next().value;
      if (oldestKey === undefined) break;
      this.taskOwners.delete(oldestKey);
    }
    const payload = JSON.stringify(
      Object.fromEntries(this.taskOwners.entries()),
      null,
      2,
    );
    const tmp = `${this.tasksFilePath}.${process.pid}.tmp`;
    this.saveTasksQueue = this.saveTasksQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(this.bridgeDir, { recursive: true, mode: 0o700 });
        await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmp, this.tasksFilePath);
      });
    return this.saveTasksQueue;
  }

  async listProjects(): Promise<{
    projects: PublishedProject[];
    warning: string | null;
  }> {
    let discovered: Awaited<ReturnType<CodexRpcAdapter["projects"]>> = [];
    let warning: string | null = null;
    try {
      discovered = await this.options.codex.projects();
    } catch {
      discovered = [];
      warning = "Codex 项目暂不可读，显示手动添加的目录";
    }

    const manual = [...this.options.getManualProjects()];
    const published: PublishedProject[] = [];
    const covered = new Set<string>();

    for (const project of discovered) {
      const rawRoots = Array.isArray(project.roots) ? project.roots : [];
      const roots: string[] = [];
      for (const entry of rawRoots) {
        if (entry?.path && (await isExistingDirectory(entry.path))) {
          roots.push(entry.path);
        }
      }
      if (roots.length === 0) continue;
      for (const root of roots) {
        covered.add(await normalizeFsPath(root));
      }
      published.push({
        id: project.id,
        name: project.name,
        path: roots[0],
        roots,
        source: "codex",
      });
    }

    for (const row of manual) {
      const norm = await normalizeFsPath(row.path);
      if (!covered.has(norm)) {
        published.push({
          id: row.id,
          name: row.name,
          path: row.path,
          source: "manual",
        });
      }
    }

    return { projects: published, warning };
  }

  private async resolveProject(identifier: string): Promise<PublishedProject> {
    if (identifier === STANDALONE_PROJECT_ID) {
      await mkdir(this.standaloneDir, { recursive: true, mode: 0o700 });
      return {
        id: STANDALONE_PROJECT_ID,
        name: "无项目会话",
        path: this.standaloneDir,
        source: "manual",
      };
    }
    const { projects } = await this.listProjects();
    const matched = projects.find((p) => p.id === identifier);
    if (matched) return matched;

    // Paired devices may still hold an old manual ID even after Codex discovered it.
    const manual = this.options
      .getManualProjects()
      .find((p) => p.id === identifier);
    if (manual) {
      return {
        id: manual.id,
        name: manual.name,
        path: manual.path,
        source: "manual",
      };
    }
    throw new BridgeHttpError(404, "项目不存在");
  }

  async addManualProject(
    nameInput: unknown,
    folderPathInput: unknown,
  ): Promise<ManualProjectRecord> {
    const expanded = expandHome(String(folderPathInput ?? "").trim());
    if (!(await isExistingDirectory(expanded))) {
      throw new BridgeHttpError(400, "请选择电脑上的现有绝对目录");
    }
    const resolved = await realpath(expanded);
    const rawName = typeof nameInput === "string" ? nameInput.trim() : "";
    const name = sanitizeDeviceName(
      rawName || path.basename(resolved) || resolved,
      "Project",
    );
    const id = randomUUID().replace(/-/g, "");
    const record: ManualProjectRecord = { id, name, path: resolved };
    const next = [...this.options.getManualProjects(), record];
    await this.options.setManualProjects(next);
    this.options.onChange?.();
    return record;
  }

  async removeManualProject(id: string): Promise<void> {
    const next = this.options.getManualProjects().filter((p) => p.id !== id);
    await this.options.setManualProjects(next);
    this.options.onChange?.();
  }

  async listSessionsForProject(
    projectId: string,
  ): Promise<CodexSessionSummary[]> {
    const project = await this.resolveProject(projectId);
    if (project.source === "codex") {
      return this.options.codex.sessions(
        project.path,
        project.id,
        project.roots,
      );
    }
    return this.options.codex.sessions(project.path);
  }

  async handleRequest(
    req: BridgeSessionRequest,
  ): Promise<{ status?: number; body: unknown }> {
    try {
      const { method, path: pathname, query, body, device } = req;

      if (method === "GET" && pathname === "/api/projects") {
        const { projects, warning } = await this.listProjects();
        return {
          status: 200,
          body: {
            projects: projects.map((p) => ({ id: p.id, name: p.name })),
            standalone: STANDALONE_PROJECT_ID,
            warning,
          },
        };
      }

      if (method === "GET" && pathname === "/api/sessions") {
        const projectId = query.get("project") ?? "";
        const sessions = await this.listSessionsForProject(projectId);
        return { status: 200, body: { sessions } };
      }

      if (method === "GET" && pathname === "/api/history") {
        const project = await this.resolveProject(query.get("project") ?? "");
        const threadId = query.get("thread_id") ?? "";
        if (!threadId) {
          throw new BridgeHttpError(400, "请选择已有会话");
        }
        const codexProjectId =
          project.source === "codex" ? project.id : undefined;
        const messages = await this.options.codex.history(
          threadId,
          project.path,
          codexProjectId,
          project.roots,
        );
        return { status: 200, body: { messages } };
      }

      if (method === "POST" && pathname === "/api/tasks") {
        const result = await this.submitTask(body, device.id);
        return { status: 200, body: result };
      }

      const taskMatch =
        /^\/api\/tasks\/([0-9a-f-]{36})(?:\/(stop|approve))?$/.exec(pathname);
      if (taskMatch) {
        const [, taskId, action] = taskMatch;
        const saved = this.taskOwners.get(taskId);
        if (!saved || saved.deviceId !== device.id) {
          throw new BridgeHttpError(404, "任务不存在");
        }

        if (method === "GET" && !action) {
          try {
            return { status: 200, body: await this.options.codex.task(taskId) };
          } catch (err) {
            if (err instanceof CodexNotFoundError) {
              return {
                status: 200,
                body: {
                  id: taskId,
                  thread_id: saved.threadId,
                  text: "",
                  status: "unknown",
                  approval: null,
                  error: "提交状态待核对",
                },
              };
            }
            throw err;
          }
        }

        if (method === "POST" && action === "stop") {
          return { status: 200, body: await this.options.codex.stop(taskId) };
        }

        if (method === "POST" && action === "approve") {
          const decision = body.decision;
          if (decision !== "accept" && decision !== "decline") {
            throw new BridgeHttpError(400, "请选择允许或拒绝");
          }
          return {
            status: 200,
            body: await this.options.codex.approve(taskId, decision),
          };
        }
      }

      throw new BridgeHttpError(404, "接口不存在");
    } catch (err) {
      if (err instanceof BridgeHttpError) throw err;
      if (err instanceof CodexValidationError) {
        throw new BridgeHttpError(400, err.message);
      }
      if (err instanceof CodexNotFoundError) {
        throw new BridgeHttpError(404, "任务或会话不存在");
      }
      throw new BridgeHttpError(
        503,
        err instanceof Error && err.message ? err.message : "Codex 暂不可用",
      );
    }
  }

  private async submitTask(
    body: Record<string, unknown>,
    deviceId: string,
  ): Promise<unknown> {
    const identifier = String(body.request_id ?? "");
    if (!CANONICAL_UUID_RE.test(identifier)) {
      throw new BridgeHttpError(400, "请求 ID 无效");
    }

    const project = await this.resolveProject(String(body.project ?? ""));
    const text = body.text;
    const target = body.thread_id;
    if (typeof text !== "string" || !text.trim() || text.length > 12000) {
      throw new BridgeHttpError(400, "任务文字为空或超出长度限制");
    }
    if (
      !("thread_id" in body) ||
      (target !== null && typeof target !== "string")
    ) {
      throw new BridgeHttpError(400, "请选择已有会话或显式新建");
    }

    const existingOwner = this.taskOwners.get(identifier);
    if (existingOwner) {
      if (existingOwner.deviceId !== deviceId) {
        throw new BridgeHttpError(404, "任务不存在");
      }
      try {
        return await this.options.codex.task(identifier);
      } catch (err) {
        if (err instanceof CodexNotFoundError) {
          return {
            id: identifier,
            thread_id: existingOwner.threadId,
            text: "",
            status: "unknown",
            approval: null,
            error: "提交状态待核对",
          };
        }
        throw err;
      }
    }

    this.taskOwners.set(identifier, { deviceId, threadId: target });
    await this.persistTasks();

    try {
      const result =
        project.source === "codex"
          ? await this.options.codex.submit(
              project.path,
              target,
              text,
              identifier,
              project.id,
              project.roots,
            )
          : await this.options.codex.submit(
              project.path,
              target,
              text,
              identifier,
            );
      if (result.thread_id && result.thread_id !== target) {
        this.taskOwners.set(identifier, {
          deviceId,
          threadId: result.thread_id,
        });
        await this.persistTasks();
      }
      return result;
    } catch (err) {
      if (err instanceof CodexValidationError) {
        this.taskOwners.delete(identifier);
        await this.persistTasks();
      }
      throw err;
    }
  }
}
