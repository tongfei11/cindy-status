/**
 * Antigravity quota reader, using Cindy's official plugin's non-inference /usage command.
 * Copyright 2026 XD Inc. Upstream Apache-2.0; adaptation for Cindy Status.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import usage from "./vendor/antigravity-usage.cjs";
import resolver from "./vendor/antigravity-resolve.cjs";

export interface AntigravityConfig {
  token?: string;
  project?: string;
  /** Existing, verified Cindy isolated account directory, not a token JSON file. */
  credentialPath?: string;
  /** Optional absolute path to the official agy executable. */
  executablePath?: string;
}

export interface AntigravityReading {
  windows: Array<{ label: string; remaining: number; resetsAt: number | null }>;
  note?: string;
}

/** Pure upstream parser projection, exported to allow fixture verification. */
export function parseAntigravityReport(
  report: unknown,
): AntigravityReading | null {
  const snapshot = usage.usageFromReport(report);
  if (!snapshot) return null;
  return {
    windows: snapshot.windows.map(
      (entry: {
        label: string;
        remainingPercent: number;
        resetsAt?: number;
      }) => ({
        label: entry.label,
        remaining: entry.remainingPercent,
        resetsAt: entry.resetsAt ?? null,
      }),
    ),
  };
}

export async function readAntigravity(
  config: AntigravityConfig = {},
): Promise<AntigravityReading> {
  // The official plugin delegates all authentication to agy; do not invent an unsupported token path.
  if (config.token?.trim() || config.project?.trim()) {
    throw new Error(
      "Antigravity 通过本机 agy 登录查询，不支持手动 Token 或项目 ID；请先在终端运行 agy 登录。",
    );
  }
  const options: { accountDir?: string; executablePath?: string } = {};
  if (config.executablePath?.trim()) {
    const executable = config.executablePath.trim();
    if (
      !path.isAbsolute(executable) ||
      /[\u0000-\u001f\u007f]/.test(executable)
    ) {
      throw new Error("Antigravity CLI 路径必须是有效的绝对路径。");
    }
    options.executablePath = executable;
  }
  if (config.credentialPath?.trim()) {
    const directory = config.credentialPath.trim();
    if (
      !path.isAbsolute(directory) ||
      /[\u0000-\u001f\u007f]/.test(directory)
    ) {
      throw new Error("Antigravity 账号目录必须是有效的绝对路径。");
    }
    const info = await stat(directory).catch(() => null);
    if (!info?.isDirectory())
      throw new Error(
        "Antigravity 账号目录不可访问；这里需要已有账号目录，不是凭证文件。",
      );
    options.accountDir = directory;
  }
  if (!resolver.resolveAgy(options)) {
    throw new Error(
      "未找到 Antigravity CLI（agy）。请安装并在终端运行 agy 登录，或配置 CLI 的绝对路径。",
    );
  }
  try {
    const result = await usage.readUsage(options);
    if (!result) {
      throw new Error("unavailable");
    }
    return {
      windows: result.windows.map(
        (entry: {
          label: string;
          remainingPercent: number;
          resetsAt?: number;
        }) => ({
          label: entry.label,
          remaining: entry.remainingPercent,
          resetsAt: entry.resetsAt ?? null,
        }),
      ),
      note: options.accountDir
        ? "读取已有隔离账号；agy /usage，不产生模型回合"
        : "复用本机 agy 登录；/usage 不产生模型回合",
    };
  } catch {
    // Never surface raw stdout/stderr, OAuth details, filesystem errors or upstream exception bodies.
    throw new Error(
      "Antigravity 额度暂不可用。请确认 agy 已登录、版本支持 /usage，且账号目录已通过隔离验证；查询超时为 12 秒。",
    );
  }
}
