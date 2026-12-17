import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { parseKimiCodingUsage } from "./vendor/kimiCodingUsage.js";
import { parseOpenCodeGoUsage } from "./vendor/opencodeGoUsage.js";
import {
  parseDeepSeekAccountUsage,
  parseZhipuCodingPlanQuota,
} from "./vendor/accountParsers.js";
import { codexWebUsageResponseToSnapshot } from "./vendor/codexUsage.js";
import { parseClaudeOAuthUsageResponse } from "./vendor/claudeSubscriptionUsage.js";
import { parseXaiBillingCreditsConfig } from "./vendor/xaiSubscriptionUsage.js";
import { readAntigravity } from "./antigravity.js";
import { readMagpieQuota } from "./magpie.js";

export const PROVIDERS = [
  {
    id: "claude",
    name: "Claude Code",
    kind: "cli",
    hint: "复用 claude 已有登录；可指定 CLI 和 CLAUDE_CONFIG_DIR。",
    dashboard: "https://claude.ai/settings/usage",
  },
  {
    id: "codex",
    name: "Codex",
    kind: "local",
    hint: "读取 ~/.codex/auth.json（或自选文件）；也可保存访问令牌。",
    dashboard: "https://chatgpt.com/codex/settings/usage",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "cli",
    hint: "复用已登录的 agy CLI，以 /usage 查询，不发模型消息。",
    dashboard: "https://antigravity.google/",
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "local",
    hint: "读取本机 Cursor 登录凭证（state.vscdb）；也可保存访问令牌。",
    dashboard: "https://cursor.com/dashboard?tab=usage",
  },
  {
    id: "xai",
    name: "SuperGrok",
    kind: "token",
    hint: "填写 Grok CLI OAuth access token；过期后需重新配置。",
    dashboard: "https://grok.com/",
  },
  {
    id: "kimi",
    name: "Kimi Code",
    kind: "key",
    hint: "Kimi Code API Key 或有效 OAuth access token。",
    dashboard: "https://www.kimi.com/code/console",
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    kind: "key",
    hint: "填写 OpenCode Go API Key。",
    dashboard: "https://opencode.ai/",
  },
  {
    id: "zhipu",
    name: "智谱 Coding Plan",
    kind: "key",
    hint: "填写中国区 Coding Plan API Key。",
    dashboard: "https://bigmodel.cn/",
  },
  {
    id: "zai",
    name: "Z.ai Coding Plan",
    kind: "key",
    hint: "填写国际区 Coding Plan API Key。",
    dashboard: "https://z.ai/",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    kind: "key",
    hint: "填写官方 API Key，显示账户余额。",
    dashboard: "https://platform.deepseek.com/usage",
  },
  {
    id: "kiro",
    name: "Kiro",
    kind: "local",
    hint: "读取本机 kiro-cli 登录凭证（data.sqlite3）；也可保存访问令牌。",
    dashboard: "https://kiro.dev/",
  },
  {
    id: "qoder",
    name: "Qoder",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://qoder.com/",
    magpieOnly: true,
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://qoder.com/",
    magpieOnly: true,
  },
  {
    id: "loomy",
    name: "讯飞 Loomy",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://loomy.xf-yun.com/",
    magpieOnly: true,
  },
  {
    id: "qwenwork",
    name: "QwenWork",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://chat.qwen.ai/",
    magpieOnly: true,
  },
  {
    id: "doubao",
    name: "豆包工作",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://www.doubao.com/",
    magpieOnly: true,
  },
  {
    id: "muse-web",
    name: "Muse Web",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://muse.ai/",
    magpieOnly: true,
  },
  {
    id: "ai-studio",
    name: "Google AI Studio",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机订阅额度。",
    dashboard: "https://aistudio.google.com/",
    magpieOnly: true,
  },
  {
    id: "agy-cli",
    name: "Antigravity",
    kind: "magpie",
    hint: "由 Magpie 网关读取本机 agy CLI 额度；按需自动触发刷新。",
    dashboard: "https://antigravity.google/",
    magpieOnly: true,
  },
] as const;
export type KnownProviderId = (typeof PROVIDERS)[number]["id"];
export type ProviderId = KnownProviderId | (string & {});
export interface AccountConfig {
  provider: ProviderId;
  secret?: string;
  credentialPath?: string;
  cliPath?: string;
  accountId?: string;
  magpieUser?: string;
  magpieIndex?: number;
}
export interface Meter {
  label: string;
  remaining: number;
  resetsAt: number | null;
  /** Credit-based windows: unit (e.g. "credits"), amount used and total limit. */
  unit?: string;
  amount?: number;
  limit?: number;
}
export interface Quota {
  windows: Meter[];
  note?: string;
  balance?: string;
}
export class QueryError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryAfter = 0,
  ) {
    super(message);
  }
}
export async function officialJson(
  url: string,
  secret: string,
  fetcher: typeof fetch,
  extra: Record<string, string> = {},
  raw = false,
  init: { method?: string; body?: string } = {},
) {
  const response = await fetcher(url, {
    method: init.method || "GET",
    ...(init.body !== undefined ? { body: init.body } : {}),
    headers: {
      Authorization: raw ? secret : `Bearer ${secret}`,
      Accept: "application/json",
      ...extra,
    },
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (response.status === 401 || response.status === 403)
    throw new QueryError(
      "auth",
      "登录已失效或无查询权限，请重新登录 / 更新凭证",
    );
  if (response.status === 429) {
    const sec = Number(response.headers.get("retry-after"));
    throw new QueryError(
      "rate-limit",
      "查询过于频繁，稍后自动重试",
      Number.isFinite(sec)
        ? Math.min(3600000, Math.max(60000, sec * 1000))
        : 60000,
    );
  }
  if (!response.ok)
    throw new QueryError(
      "network",
      `额度服务暂不可用（HTTP ${response.status}）`,
    );
  const text = await response.text();
  if (text.length > 1024 * 1024)
    throw new QueryError("response", "额度响应过大");
  return JSON.parse(text);
}
const pct = (
  label: string,
  used: number,
  reset: number | null | undefined,
): Meter => ({
  label,
  remaining: Math.max(0, Math.min(100, 100 - used)),
  resetsAt: reset ?? null,
});
const labels: Record<string, string> = {
  limit_5h: "5 小时",
  limit_7d: "每周",
  limit_month_total: "每月总量",
  limit_month_code: "每月代码",
  rolling: "滚动窗口",
  weekly: "每周",
  monthly: "每月",
};
export async function readQuota(
  c: AccountConfig,
  fetcher: typeof fetch = fetch,
): Promise<Quota> {
  if (c.magpieUser !== undefined) return readMagpieQuota(c, fetcher);
  if (c.provider === "antigravity")
    return readAntigravity({
      credentialPath: c.credentialPath,
      executablePath: c.cliPath,
    });
  if (c.provider === "claude") return readClaude(c);
  if (c.provider === "codex" && !c.secret) return readCodexLocal(c, fetcher);
  if (c.provider === "cursor") return readCursorQuota(c, fetcher);
  if (c.provider === "kiro") return readKiroQuota(c, fetcher);
  let secret = c.secret;
  let accountId = c.accountId;
  if (!secret) throw new QueryError("auth", "请先配置凭证");
  const now = Date.now();
  const get = (url: string, extra = {}, raw = false) =>
    officialJson(url, secret!, fetcher, extra, raw);
  let windows: Meter[] = [];
  let note: string | undefined;
  let balance: string | undefined;
  switch (c.provider) {
    case "codex": {
      const data = await get(
        "https://chatgpt.com/backend-api/wham/usage",
        accountId ? { "ChatGPT-Account-Id": accountId } : {},
      );
      const s = codexWebUsageResponseToSnapshot(data, now);
      if (!s) throw new QueryError("response", "未读取到 Codex 额度窗口");
      for (const [key, label] of [
        ["primary", "主窗口"],
        ["secondary", "周窗口"],
      ])
        if (s[key])
          windows.push(
            pct(
              label,
              s[key].usedPercent,
              s[key].resetsAt ? s[key].resetsAt * 1000 : null,
            ),
          );
      balance = s.credits?.balance ? `${s.credits.balance} credits` : undefined;
      break;
    }
    case "kimi":
    case "opencode-go": {
      const kimi = c.provider === "kimi";
      const data = await get(
        kimi
          ? "https://api.kimi.com/coding/v1/usages"
          : "https://opencode.ai/zen/go/v1/usage",
      );
      const s = kimi
        ? parseKimiCodingUsage(data, now)
        : parseOpenCodeGoUsage(data, now);
      windows = s.windows.map((w) =>
        pct(labels[w.id] || w.id, w.usedPercent, w.resetsAt),
      );
      break;
    }
    case "zhipu":
    case "zai": {
      const data = await get(
        c.provider === "zai"
          ? "https://api.z.ai/api/monitor/usage/quota/limit"
          : "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
        { "Content-Type": "application/json", "Accept-Language": "en-US,en" },
        true,
      );
      const s = parseZhipuCodingPlanQuota(data, now);
      if (s.noPlan) note = "当前账号未开通 Coding Plan";
      if (s.fiveHour)
        windows.push(
          pct("5 小时", s.fiveHour.usedPercent, s.fiveHour.resetsAt),
        );
      if (s.weekly)
        windows.push(pct("每周", s.weekly.usedPercent, s.weekly.resetsAt));
      break;
    }
    case "deepseek": {
      const s = parseDeepSeekAccountUsage(
        await get("https://api.deepseek.com/user/balance"),
        now,
      );
      balance = s.balances
        .map((b) => `${b.totalBalance} ${b.currency}`)
        .join(" · ");
      note = s.isAvailable ? "余额可用" : "余额不可用";
      break;
    }
    case "xai": {
      const data = await get(
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        {
          "X-XAI-Token-Auth": "xai-grok-cli",
          "x-grok-client-version": "1.0.3",
          "x-grok-client-mode": "interactive",
        },
      );
      const s = parseXaiBillingCreditsConfig(data, now);
      if (!s || typeof s.creditUsagePercent !== "number")
        throw new QueryError("response", "未读取到 SuperGrok 有效周额度");
      windows = [
        pct(
          "每周",
          s.creditUsagePercent,
          s.resetsAt ? s.resetsAt * 1000 : null,
        ),
      ];
      break;
    }
  }
  if (!windows.length && !balance && !note)
    throw new QueryError("response", "服务未返回可识别额度；保留上次结果");
  return { windows, note, balance };
}
async function readClaude(c: AccountConfig): Promise<Quota> {
  const binary = c.cliPath || "claude";
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources",
    "",
  ];
  // Run outside a project, remove inference/proxy overrides; CLI owns its existing login.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(c.credentialPath ? { CLAUDE_CONFIG_DIR: c.credentialPath } : {}),
  };
  for (const k of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDECODE",
  ])
    delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: homedir(),
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    let done = false;
    const finish = (err?: Error, result?: Quota) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
      kill.unref();
      if (err) reject(err);
      else resolve(result!);
    };
    const timer = setTimeout(
      () =>
        finish(
          new QueryError("timeout", "Claude 额度查询超时，请确认 CLI 已登录"),
        ),
      20000,
    );
    child.on("error", () =>
      finish(new QueryError("cli", "找不到 Claude CLI，请配置可执行文件路径")),
    );
    child.on("close", () => {
      if (!done)
        finish(
          new QueryError("cli", "Claude CLI 未返回额度，请检查登录和 CLI 版本"),
        );
    });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > 1024 * 1024) {
        finish(new QueryError("response", "Claude 响应过大"));
        return;
      }
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try {
          const m = JSON.parse(line);
          if (
            m.type !== "control_response" ||
            m.response?.request_id !== "status-usage"
          )
            continue;
          const r = m.response;
          if (r.subtype !== "success") {
            finish(
              new QueryError("cli", "Claude CLI 不支持额度查询或登录已失效"),
            );
            return;
          }
          const data = r.response;
          if (data?.rate_limits_available === false) {
            finish(undefined, {
              windows: [],
              note: "当前登录没有可查询的订阅额度",
            });
            return;
          }
          const s = parseClaudeOAuthUsageResponse(
            data?.rate_limits,
            Date.now(),
          );
          if (!s) {
            finish(new QueryError("response", "Claude 返回的额度结构无法识别"));
            return;
          }
          const windows: Meter[] = [];
          if (s.fiveHour)
            windows.push(
              pct(
                "5 小时",
                s.fiveHour.utilization,
                s.fiveHour.resetsAt ? s.fiveHour.resetsAt * 1000 : null,
              ),
            );
          if (s.sevenDay)
            windows.push(
              pct(
                "每周",
                s.sevenDay.utilization,
                s.sevenDay.resetsAt ? s.sevenDay.resetsAt * 1000 : null,
              ),
            );
          for (const w of s.scoped || [])
            windows.push(
              pct(
                w.modelDisplayName || "模型周额度",
                w.utilization,
                w.resetsAt ? w.resetsAt * 1000 : null,
              ),
            );
          finish(undefined, { windows });
        } catch {
          /* Ignore non protocol stdout. */
        }
      }
    });
    child.stdin.write(
      JSON.stringify({
        type: "control_request",
        request_id: "status-init",
        request: { subtype: "initialize" },
      }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({
        type: "control_request",
        request_id: "status-usage",
        request: { subtype: "get_usage", skip_behaviors: true },
      }) + "\n",
    );
  });
}

async function readCodexLocal(
  c: AccountConfig,
  fetcher: typeof fetch,
): Promise<Quota> {
  let firstError: unknown;
  try {
    const auth = JSON.parse(
      await readFile(
        c.credentialPath || path.join(homedir(), ".codex/auth.json"),
        "utf8",
      ),
    );
    const secret = auth.tokens?.access_token;
    const accountId = auth.tokens?.account_id;
    if (!secret) throw new QueryError("auth", "请先配置凭证");
    const data = await officialJson(
      "https://chatgpt.com/backend-api/wham/usage",
      secret,
      fetcher,
      accountId ? { "ChatGPT-Account-Id": accountId } : {},
    );
    const s = codexWebUsageResponseToSnapshot(data, Date.now());
    if (!s) throw new QueryError("response", "未读取到 Codex 额度窗口");
    const windows: Meter[] = [];
    for (const [key, label] of [
      ["primary", "主窗口"],
      ["secondary", "周窗口"],
    ]) {
      if (s[key]) {
        windows.push(
          pct(
            label,
            s[key].usedPercent,
            s[key].resetsAt ? s[key].resetsAt * 1000 : null,
          ),
        );
      }
    }
    return {
      windows,
      balance: s.credits?.balance ? `${s.credits.balance} credits` : undefined,
    };
  } catch (err) {
    firstError = err;
  }
  try {
    return await readCodexAppServer(c);
  } catch {
    if (firstError instanceof QueryError) throw firstError;
    throw new QueryError(
      "auth",
      "未找到 Codex 登录或服务暂不可用；请检查 codex login",
    );
  }
}

export async function readCodexAppServer(c: AccountConfig): Promise<Quota> {
  return new Promise((resolve, reject) => {
    let done = false;
    let buffer = "";
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (c.credentialPath) env.CODEX_HOME = path.dirname(c.credentialPath);
    const child = spawn(c.cliPath || "codex", ["app-server"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (err?: unknown, quota?: Quota) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      if (err) reject(err);
      else resolve(quota!);
    };
    const timer = setTimeout(
      () => finish(new QueryError("network", "Codex CLI 查询超时")),
      8000,
    );
    child.on("error", () => finish(new QueryError("cli", "未找到 codex CLI")));
    child.on("close", () => {
      if (!done) finish(new QueryError("response", "Codex CLI 未返回额度"));
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "account/rateLimits/read",
                params: {},
              }) + "\n",
            );
          } else if (msg.id === 2) {
            const rl = msg.result?.rateLimits;
            if (!rl) {
              finish(new QueryError("response", "未读取到 Codex 额度窗口"));
              return;
            }
            const windows: Meter[] = [];
            if (rl.primary && typeof rl.primary.usedPercent === "number") {
              windows.push(
                pct(
                  "主窗口",
                  rl.primary.usedPercent,
                  rl.primary.resetsAt ? rl.primary.resetsAt * 1000 : null,
                ),
              );
            }
            if (rl.secondary && typeof rl.secondary.usedPercent === "number") {
              windows.push(
                pct(
                  "周窗口",
                  rl.secondary.usedPercent,
                  rl.secondary.resetsAt ? rl.secondary.resetsAt * 1000 : null,
                ),
              );
            }
            if (!windows.length && rl.credits?.balance == null) {
              finish(new QueryError("response", "未读取到 Codex 额度窗口"));
              return;
            }
            finish(undefined, {
              windows,
              balance:
                rl.credits?.balance !== undefined &&
                rl.credits?.balance !== null
                  ? `${rl.credits.balance} credits`
                  : undefined,
            });
          }
        } catch {}
      }
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "cindy-status", version: "0.1.0" } },
      }) + "\n",
    );
  });
}

async function readSqliteValue(dbPath: string, sql: string): Promise<string> {
  const { stdout } = await execFileAsync("sqlite3", [dbPath, sql], {
    timeout: 3000,
    maxBuffer: 256 * 1024,
  });
  return stdout.trim();
}

function defaultCursorDbPath() {
  return process.platform === "darwin"
    ? path.join(
        homedir(),
        "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
      )
    : path.join(homedir(), ".config/Cursor/User/globalStorage/state.vscdb");
}

function defaultKiroDbPath() {
  return process.platform === "darwin"
    ? path.join(homedir(), "Library/Application Support/kiro-cli/data.sqlite3")
    : path.join(homedir(), ".local/share/kiro-cli/data.sqlite3");
}

async function readCursorQuota(
  c: AccountConfig,
  fetcher: typeof fetch,
): Promise<Quota> {
  let secret = c.secret;
  if (!secret) {
    try {
      secret = await readSqliteValue(
        c.credentialPath || defaultCursorDbPath(),
        "SELECT value FROM ItemTable WHERE key='cursorAuth/accessToken';",
      );
    } catch {
      throw new QueryError(
        "auth",
        "未找到 Cursor 登录；请先在 Cursor 登录或填写访问令牌",
      );
    }
  }
  if (!secret)
    throw new QueryError(
      "auth",
      "未找到 Cursor 登录；请先在 Cursor 登录或填写访问令牌",
    );
  const data = await officialJson(
    "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
    secret,
    fetcher,
    { "Content-Type": "application/json" },
    false,
    { method: "POST", body: "{}" },
  );
  const used = Number(data?.planUsage?.totalPercentUsed);
  if (!Number.isFinite(used))
    throw new QueryError("response", "未读取到 Cursor 额度窗口");
  const resetMs = Number(data?.billingCycleEnd);
  return {
    windows: [
      pct(
        "本月额度",
        used,
        Number.isFinite(resetMs) && resetMs > 0 ? resetMs : null,
      ),
    ],
    note:
      typeof data?.displayMessage === "string" && data.displayMessage.trim()
        ? data.displayMessage.trim()
        : undefined,
  };
}

async function readKiroToken(dbPath: string) {
  const raw = await readSqliteValue(
    dbPath,
    "SELECT value FROM auth_kv WHERE key='kirocli:odic:token';",
  );
  if (!raw) return null;
  const tok = JSON.parse(raw);
  return typeof tok?.access_token === "string" && tok.access_token ? tok : null;
}

async function readKiroQuota(
  c: AccountConfig,
  fetcher: typeof fetch,
): Promise<Quota> {
  let accessToken = c.secret;
  let region = "us-east-1";
  if (!accessToken) {
    const dbPath = c.credentialPath || defaultKiroDbPath();
    let tok: any;
    try {
      tok = await readKiroToken(dbPath);
    } catch {
      tok = null;
    }
    if (tok?.expires_at && Date.parse(tok.expires_at) <= Date.now() + 30000) {
      try {
        await execFileAsync(c.cliPath || "kiro-cli", ["whoami"], {
          timeout: 5000,
        });
        tok = await readKiroToken(dbPath);
      } catch {}
    }
    if (!tok?.access_token)
      throw new QueryError(
        "auth",
        "未找到 Kiro 登录；请先执行 kiro-cli login 或填写访问令牌",
      );
    accessToken = tok.access_token;
    if (typeof tok.region === "string" && tok.region) region = tok.region;
  }
  const data = await officialJson(
    `https://q.${encodeURIComponent(region)}.amazonaws.com/getUsageLimits?origin=AI_EDITOR&resourceType=AGENTIC_REQUEST`,
    accessToken!,
    fetcher,
    { "Content-Type": "application/json" },
  );
  const list = Array.isArray(data?.usageBreakdownList)
    ? data.usageBreakdownList
    : [];
  const item = list.find((x: any) => x?.resourceType === "CREDIT") || list[0];
  if (!item) throw new QueryError("response", "未读取到 Kiro 额度窗口");
  const used = Number(item.currentUsageWithPrecision ?? item.currentUsage ?? 0);
  const limit = Number(item.usageLimitWithPrecision ?? item.usageLimit ?? 0);
  const resetSec = Number(item.nextDateReset ?? data?.nextDateReset);
  const resetsAt =
    Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : null;
  const windows: Meter[] = [
    {
      label: "本月积分",
      remaining:
        limit > 0 ? Math.max(0, Math.min(100, 100 - (used / limit) * 100)) : 0,
      resetsAt,
      ...(limit > 0 ? { unit: "credits", amount: used, limit } : {}),
    },
  ];
  return {
    windows,
    note:
      typeof data?.subscriptionInfo?.subscriptionTitle === "string"
        ? data.subscriptionInfo.subscriptionTitle
        : undefined,
  };
}
