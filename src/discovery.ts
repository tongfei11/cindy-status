import { access, readFile, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type { AccountConfig } from "./providers.js";
const exec = promisify(execFile);
export interface LocalLogin {
  key: string;
  provider: AccountConfig["provider"];
  name: string;
  location: string;
  status: string;
  config: AccountConfig;
  fingerprint: string;
}
async function findCli(name: string) {
  const dirs = [
    ...(process.env.PATH || "").split(":"),
    path.join(os.homedir(), ".local/bin"),
    path.join(os.homedir(), ".agy/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      await access(file, constants.X_OK);
      return await realpath(file);
    } catch {}
  }
  return null;
}
export async function discoverLocalAccounts(
  options: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    findCli?: (name: string) => Promise<string | null>;
    readSqlite?: (dbPath: string, sql: string) => Promise<string>;
  } = {},
): Promise<LocalLogin[]> {
  const home = options.home || os.homedir(),
    env = options.env || process.env,
    cli = options.findCli || findCli,
    sqlite =
      options.readSqlite ||
      (async (dbPath: string, sql: string) => {
        const { stdout } = await exec("sqlite3", [dbPath, sql], {
          timeout: 3000,
          maxBuffer: 256 * 1024,
        });
        return stdout.trim();
      });
  const rows: LocalLogin[] = [];
  const seen = new Set<string>();
  const add = (
    config: AccountConfig,
    name: string,
    location: string,
    status: string,
    identity: string,
  ) => {
    const key = createHash("sha256")
      .update(`${config.provider}:${location}`)
      .digest("hex");
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({
      key,
      provider: config.provider,
      name,
      location,
      status,
      config,
      fingerprint: createHash("sha256").update(identity).digest("hex"),
    });
  };
  const names = (await readdir(home).catch(() => []))
    .filter((n) => /^\.(codex|claude)(-.+)?$/.test(n) && !/-cindy-/i.test(n))
    .slice(0, 24);
  const codexDirs = [
    env.CODEX_HOME,
    ...names
      .filter((n) => n.startsWith(".codex"))
      .map((n) => path.join(home, n)),
    path.join(home, ".codex"),
  ].filter(Boolean) as string[];
  for (const dir of codexDirs) {
    try {
      const file = await realpath(path.join(dir, "auth.json"));
      const data = JSON.parse(await readFile(file, "utf8"));
      if (
        typeof data.tokens?.access_token !== "string" ||
        !data.tokens.access_token
      )
        continue;
      add(
        { provider: "codex", credentialPath: file },
        `Codex · ${path.basename(dir)}`,
        file,
        "已发现本地登录",
        data.tokens.access_token,
      );
    } catch {}
  }
  const claude = await cli("claude");
  if (claude) {
    const dirs = [
      env.CLAUDE_CONFIG_DIR,
      path.join(home, ".claude"),
      ...names
        .filter((n) => n.startsWith(".claude-"))
        .map((n) => path.join(home, n)),
    ].filter(Boolean) as string[];
    for (const dir of [...new Set(dirs)].slice(0, 12)) {
      try {
        await access(dir);
        const { stdout } = await exec(claude, ["auth", "status", "--json"], {
          env: { ...env, CLAUDE_CONFIG_DIR: dir },
          timeout: 5000,
          maxBuffer: 65536,
          cwd: home,
        });
        const auth = JSON.parse(stdout);
        if (auth.loggedIn !== true) continue;
        add(
          {
            provider: "claude",
            credentialPath: await realpath(dir),
            cliPath: claude,
          },
          `Claude · ${auth.email || path.basename(dir)}`,
          dir,
          "CLI 已登录",
          JSON.stringify({
            email: auth.email,
            account: auth.accountUuid,
            method: auth.authMethod,
          }),
        );
      } catch {}
    }
  }
  const agy = await cli("agy");
  if (agy) {
    const dir = path.join(home, ".gemini");
    try {
      await access(dir);
      add(
        { provider: "antigravity", cliPath: agy },
        "Antigravity · 本机账号",
        dir,
        "已发现 CLI；添加后查询验证",
        agy,
      );
    } catch {}
  }
  const cursorDb =
    process.platform === "darwin"
      ? path.join(
          home,
          "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
        )
      : path.join(home, ".config/Cursor/User/globalStorage/state.vscdb");
  try {
    const dbFile = await realpath(cursorDb);
    const token = await sqlite(
      dbFile,
      "SELECT value FROM ItemTable WHERE key='cursorAuth/accessToken';",
    );
    if (token) {
      const email = await sqlite(
        dbFile,
        "SELECT value FROM ItemTable WHERE key='cursorAuth/cachedEmail';",
      ).catch(() => "");
      add(
        { provider: "cursor", credentialPath: dbFile },
        email ? `Cursor · ${email}` : "Cursor · 本机账号",
        dbFile,
        "已发现本地登录",
        token,
      );
    }
  } catch {}
  const kiroDb =
    process.platform === "darwin"
      ? path.join(home, "Library/Application Support/kiro-cli/data.sqlite3")
      : path.join(home, ".local/share/kiro-cli/data.sqlite3");
  try {
    const dbFile = await realpath(kiroDb);
    const raw = await sqlite(
      dbFile,
      "SELECT value FROM auth_kv WHERE key='kirocli:odic:token';",
    );
    const tok = raw ? JSON.parse(raw) : null;
    if (typeof tok?.access_token === "string" && tok.access_token) {
      const kiroCli = await cli("kiro-cli");
      add(
        {
          provider: "kiro",
          credentialPath: dbFile,
          ...(kiroCli ? { cliPath: kiroCli } : {}),
        },
        "Kiro · 本机账号",
        dbFile,
        "已发现本地登录",
        tok.access_token,
      );
    }
  } catch {}
  return rows;
}
export function publicLogin(row: LocalLogin) {
  const { config, fingerprint, ...publicRow } = row;
  return publicRow;
}
