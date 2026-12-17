import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  net,
  powerMonitor,
  safeStorage,
  Tray,
  Menu,
  nativeImage,
  dialog,
  shell,
} from "electron";
import { mkdirSync } from "node:fs";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { readQuota, PROVIDERS } from "./providers.js";
import {
  listMagpieAccounts,
  magpieAccountKey,
  type MagpieAccount,
} from "./magpie.js";
import {
  QuotaService,
  newId,
  validateAccount,
  type Account,
} from "./service.js";
import { IslandHost } from "./island.js";
import { renderTrayIconBitmap } from "./trayIcon.js";
import {
  discoverLocalAccounts,
  publicLogin,
  type LocalLogin,
} from "./discovery.js";
import { BridgeService } from "./bridge/server.js";
import { decryptDeviceAsr } from "./bridge/asr.js";
import { CodexRpcAdapter } from "./bridge/codexRpc.js";
import { BridgeSessionController } from "./bridge/sessions.js";
import { validateBridgeConfig } from "./bridge/types.js";
let discovered = new Map<string, LocalLogin>();
import { DEFAULT_ISLAND_WIDTH, migrateIslandWidth } from "./islandLayout.js";
app.setName("Cindy Status");
app.setPath("userData", path.join(app.getPath("appData"), "Cindy Status"));
if (process.argv.includes("--smoke-test")) {
  const dir = path.join(os.tmpdir(), `cindy-status-smoke-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  app.setPath("userData", dir);
}
if (process.platform !== "win32") {
  process.env.PATH = [
    path.join(os.homedir(), ".local/bin"),
    path.join(os.homedir(), ".npm-global/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    process.env.PATH || "",
  ].join(path.delimiter);
}
const smoke = process.argv.includes("--smoke-test");
if (!smoke && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void boot();
}
let win: BrowserWindow | null = null;
let tray: Tray;
let service: QuotaService;
let island: IslandHost | null = null;
let bridge: BridgeService;
let codexRpc: CodexRpcAdapter;
let bridgeSessions: BridgeSessionController;
let nativeError = "";
let magpieError = "";
let config: any = {
  accounts: [],
  magpie: { enabled: false, hidden: [] as string[] },
  island: { enabled: true, hideOnNotch: true, width: DEFAULT_ISLAND_WIDTH },
  refreshSeconds: 180,
  bridge: validateBridgeConfig(undefined),
};
let saveQueue = Promise.resolve();
let quitting = false;
let interval: ReturnType<typeof setInterval>;
let magpieSyncSeq = 0;
let activeMagpieSync: Promise<void> | null = null;
function show() {
  void app.dock?.show();
  if (win) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 1020,
    height: 740,
    minWidth: 760,
    minHeight: 550,
    title: "Cindy Status",
    backgroundColor: "#141619",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  void win.loadFile(path.join(__dirname, "index.html"));
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win?.hide();
      app.dock?.hide();
    }
  });
  win.on("closed", () => (win = null));
}
function state() {
  return {
    providers: PROVIDERS,
    accounts: service.snapshot(),
    magpie: {
      enabled: !!config.magpie?.enabled,
      hidden: config.magpie?.hidden || [],
      error: magpieError,
    },
    settings: {
      ...config.island,
      hideOnNotch: island
        ? island.hideOnNotch
        : config.island?.hideOnNotch !== false,
      refreshSeconds: config.refreshSeconds,
    },
    bridge: bridge?.publicState(),
    platform: process.platform,
    screens: island?.screens() || [],
    nativeError,
    version: "0.1.0",
    build: "0018",
  };
}
function changed() {
  if (!service) return;
  resequenceBadges();
  win?.webContents.send("state", state());
  island?.update(service.accounts, service.readings);
}
function save() {
  if (!config.magpie?.enabled) {
    config.accounts = service.accounts
      .filter((a) => !a.virtual)
      .map(({ badge, virtual, magpieUser, magpieIndex, ...rest }) => rest);
  }
  if (island) {
    config.island = {
      enabled: island.enabled,
      hideOnNotch: island.hideOnNotch,
      width: island.width,
      layoutVersion: 3,
      displayId: island.displayId,
      centerXRatio: island.centerXRatio,
    };
  }
  if (bridge) {
    config.bridge = bridge.config;
  }
  const data = JSON.stringify(config, null, 2);
  saveQueue = saveQueue
    .catch(() => {})
    .then(async () => {
      const f = path.join(app.getPath("userData"), "settings.json");
      await mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
      await writeFile(f + ".tmp", data, { mode: 0o600 });
      await rename(f + ".tmp", f);
    });
  return saveQueue;
}
function syncMagpieAccounts(): Promise<void> {
  const stale = service.accounts.filter((a) => a.virtual);
  const persistent = service.accounts.filter((a) => !a.virtual);
  if (persistent.length) config.accounts = persistent;
  if (!config.magpie?.enabled) {
    magpieSyncSeq++;
    activeMagpieSync = null;
    magpieError = "";
    for (const a of stale) service.invalidate(a.id);
    service.accounts = config.accounts;
    changed();
    void service.refreshAll(true);
    return Promise.resolve();
  }
  if (activeMagpieSync) return activeMagpieSync;
  const seq = ++magpieSyncSeq;
  for (const a of persistent) service.invalidate(a.id);
  service.accounts = stale;
  const run = (async () => {
    let rows: MagpieAccount[];
    try {
      rows = await listMagpieAccounts(net.fetch as unknown as typeof fetch);
      if (seq !== magpieSyncSeq || !config.magpie?.enabled) return;
      magpieError = "";
    } catch (error) {
      if (seq !== magpieSyncSeq || !config.magpie?.enabled) return;
      magpieError =
        error instanceof Error ? error.message : "Magpie 网关未启动或无法连接";
      changed();
      // Keep the last known Magpie accounts so their quotas stay visible while the
      // gateway is briefly unreachable; the console reports the gateway error.
      return;
    }
    const hidden = new Set<string>(config.magpie.hidden || []);
    const live = new Set(rows.map((r) => magpieAccountKey(r.provider, r.user, r.index)));
    for (const a of stale) if (!live.has(a.id)) service.invalidate(a.id);
    const remaining = new Map(stale.map((a) => [a.id, a]));
    const now = Date.now();
    const nextAccounts: Account[] = [];
    for (const r of rows) {
      const key = magpieAccountKey(r.provider, r.user, r.index);
      const prior = remaining.get(key);
      const isHidden = hidden.has(`${r.provider}:${r.user}`);
      if (prior) {
        prior.name = r.name;
        prior.providerName = r.providerName;
        prior.islandHidden = isHidden;
        nextAccounts.push(prior);
      } else {
        nextAccounts.push({
          id: key,
          provider: r.provider,
          providerName: r.providerName,
          name: r.name,
          enabled: true,
          virtual: true,
          magpieUser: r.user,
          magpieIndex: r.index,
          islandHidden: isHidden,
        });
      }
      if (r.error) {
        const priorReading = service.readings.get(key);
        const hasQuota =
          r.quota.windows.length > 0 || Boolean(r.quota.balance);
        service.readings.set(key, {
          quota: r.quota,
          updatedAt:
            r.readAt ??
            (hasQuota ? priorReading?.updatedAt ?? now : now),
          status: "error",
          error: r.error,
        });
      } else {
        service.readings.set(key, {
          quota: r.quota,
          updatedAt: r.readAt ?? now,
          status: "ready",
        });
      }
    }
    service.accounts = nextAccounts;
    changed();
  })().finally(() => {
    if (seq === magpieSyncSeq) activeMagpieSync = null;
  });
  activeMagpieSync = run;
  return run;
}
function resequenceBadges() {
  const totals = new Map<string, number>();
  for (const a of service.accounts) {
    if (!a.enabled) continue;
    totals.set(a.provider, (totals.get(a.provider) || 0) + 1);
  }
  const counters = new Map<string, number>();
  for (const a of service.accounts) {
    if (!a.enabled) {
      a.badge = undefined;
      continue;
    }
    const total = totals.get(a.provider) || 0;
    if (total <= 1) {
      a.badge = undefined;
      continue;
    }
    const next = (counters.get(a.provider) || 0) + 1;
    counters.set(a.provider, next);
    a.badge = next;
  }
}
async function boot() {
  await app.whenReady();
  try {
    const value = JSON.parse(
      await readFile(
        path.join(app.getPath("userData"), "settings.json"),
        "utf8",
      ),
    );
    if (value && typeof value === "object") {
      if (Array.isArray(value.accounts)) {
        config = { ...config, ...value };
        config.accounts = value.accounts.filter((a: any) => {
          try {
            validateAccount(a);
            return typeof a.id === "string";
          } catch {
            return false;
          }
        });
      }
      config.bridge = validateBridgeConfig(value.bridge);
    }
    config.magpie = {
      enabled: !!value.magpie?.enabled,
      hidden: Array.isArray(value.magpie?.hidden)
        ? value.magpie.hidden.filter((k: unknown) => typeof k === "string")
        : [],
    };
  } catch {}
  service = new QuotaService(
    config.magpie.enabled ? [] : config.accounts,
    (c) => readQuota(c, net.fetch as unknown as typeof fetch),
    (s) => safeStorage.decryptString(Buffer.from(s, "base64")),
    changed,
  );
  const bridgeDir = path.join(app.getPath("userData"), "bridge");
  const encryptBridgeSecret = (plaintext: string): string => {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("系统加密存储不可用，未保存凭证");
    }
    return safeStorage.encryptString(plaintext).toString("base64");
  };
  const decryptBridgeSecret = (encrypted: string): string => {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("系统加密存储不可用");
    }
    return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
  };
  codexRpc = new CodexRpcAdapter({ executable: config.bridge.codexPath });
  bridgeSessions = new BridgeSessionController({
    bridgeDir,
    codex: codexRpc,
    getManualProjects: () => bridge.config.projects ?? [],
    setManualProjects: async (projects) => {
      bridge.config.projects = projects;
      await save();
    },
    onChange: () => {
      win?.webContents.send("state", state());
    },
  });
  bridge = new BridgeService({
    certDir: bridgeDir,
    config: config.bridge,
    getAccounts: () => ({
      accounts: service.accounts,
      readings: service.readings,
    }),
    refreshQuotas: (force) =>
      config.magpie.enabled ? syncMagpieAccounts() : service.refreshAll(force),
    onPersist: async (nextBridgeConfig) => {
      config.bridge = nextBridgeConfig;
      await save();
    },
    onChange: () => {
      win?.webContents.send("state", state());
    },
    encryptSecret: encryptBridgeSecret,
    decryptSecret: decryptBridgeSecret,
    getDeviceAsr: (deviceId) => {
      const device = bridge.config.devices.find((d) => d.id === deviceId);
      return decryptDeviceAsr(device, decryptBridgeSecret);
    },
    sessionHandler: (req) => bridgeSessions.handleRequest(req),
    onStop: () => codexRpc.close(),
  });
  await bridgeSessions.init().catch(() => {});
  await bridge.init().catch(() => {});
  if (!smoke && config.bridge.enabled) {
    await bridge.start();
  }
  if (process.platform === "darwin") {
    island = new IslandHost(
      path.join(__dirname, "agent-island"),
      () => {
        win?.webContents.send("state", state());
      },
      show,
      () => {
        void save();
      },
      (error) => {
        nativeError = error;
        win?.webContents.send("state", state());
      },
    );
    if (config.island.layoutVersion !== 3)
      config.island.width = migrateIslandWidth(config.island.width);
    Object.assign(island, config.island);
    island.hideOnNotch = config.island.hideOnNotch !== false;
    if (smoke) island.enabled = true;
  }
  const icon = nativeImage.createEmpty();
  icon.addRepresentation({
    scaleFactor: 1,
    width: 18,
    height: 18,
    buffer: renderTrayIconBitmap(18),
  });
  icon.addRepresentation({
    scaleFactor: 2,
    width: 36,
    height: 36,
    buffer: renderTrayIconBitmap(36),
  });
  if (process.platform === "darwin") icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("Cindy Status · AI 额度");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开控制台", click: show },
      {
        label: "刷新额度",
        click: () => {
          if (config.magpie.enabled) void syncMagpieAccounts();
          else void service.refreshAll(true);
        },
      },
      { type: "separator" },
      { label: "退出", click: () => app.quit() },
    ]),
  );
  tray.on("click", show);
  const trusted = (event: Electron.IpcMainInvokeEvent) => {
    if (
      event.sender !== win?.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    )
      throw new Error("不受信任的窗口");
  };
  function handle(channel: string, fn: (data: any) => any) {
    ipcMain.handle(channel, async (e, data) => {
      trusted(e);
      try {
        return { ok: true, value: await fn(data) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "操作失败",
        };
      }
    });
  }
  const requireManualMode = () => {
    if (config.magpie?.enabled)
      throw new Error("Magpie 模式下不支持手动管理账号");
  };
  handle("discover-accounts", async () => {
    requireManualMode();
    const rows = await discoverLocalAccounts();
    discovered = new Map(rows.map((r) => [r.key, r]));
    return rows.map((r) => ({
      ...publicLogin(r),
      added: service.accounts.some(
        (a) =>
          a.provider === r.provider &&
          (a.credentialPath || "") === (r.config.credentialPath || ""),
      ),
    }));
  });
  handle("add-discovered", async (key) => {
    requireManualMode();
    const reviewed = discovered.get(key);
    if (!reviewed) throw new Error("请重新扫描账号");
    const fresh = (await discoverLocalAccounts()).find((r) => r.key === key);
    if (!fresh || fresh.fingerprint !== reviewed.fingerprint)
      throw new Error("登录已变化，请重新扫描后添加");
    const existing = service.accounts.find(
      (a) =>
        a.provider === fresh.provider &&
        (a.credentialPath || "") === (fresh.config.credentialPath || ""),
    );
    if (existing) return existing.id;
    const id = newId();
    service.accounts.push({
      ...fresh.config,
      id,
      name: fresh.name,
      enabled: true,
    });
    await save();
    changed();
    void service.refresh(id, true);
    return id;
  });
  handle("get-state", () => state());
  handle("save-account", async (data) => {
    requireManualMode();
    const validated = validateAccount(data);
    let a = service.accounts.find((a) => a.id === data.id);
    const id = a?.id || newId();
    let encryptedSecret = a?.encryptedSecret;
    if (data.clearSecret) encryptedSecret = undefined;
    if (data.secret) {
      if (typeof data.secret !== "string" || data.secret.length > 16384)
        throw new Error("凭证无效");
      if (!safeStorage.isEncryptionAvailable())
        throw new Error("系统加密存储不可用，未保存凭证");
      encryptedSecret = safeStorage
        .encryptString(data.secret.trim())
        .toString("base64");
    }
    if (a && a.provider !== validated.provider)
      throw new Error("请新建账号来更换额度来源");
    const next = {
      ...validated,
      id,
      encryptedSecret,
      islandHidden: a?.islandHidden ?? validated.islandHidden,
    };
    if (a) Object.assign(a, next);
    else service.accounts.push(next);
    service.invalidate(id);
    await save();
    changed();
    void service.refresh(id, true);
    return id;
  });
  handle("delete-account", async (id) => {
    requireManualMode();
    service.accounts = service.accounts.filter((a) => a.id !== id);
    service.invalidate(id);
    await save();
    changed();
  });
  handle("toggle-account", async (data) => {
    requireManualMode();
    const a = service.accounts.find((a) => a.id === data.id);
    if (!a) throw new Error("账号不存在");
    a.enabled = !!data.enabled;
    service.invalidate(a.id);
    await save();
    changed();
    if (a.enabled) void service.refresh(a.id, true);
  });
  handle("toggle-island-visibility", async (data) => {
    const a = service.accounts.find((a) => a.id === data?.id);
    if (!a) throw new Error("账号不存在");
    a.islandHidden = !a.islandHidden;
    if (a.virtual && a.magpieUser) {
      const key = `${a.provider}:${a.magpieUser}`;
      const hidden = new Set<string>(config.magpie.hidden || []);
      if (a.islandHidden) hidden.add(key);
      else hidden.delete(key);
      config.magpie.hidden = [...hidden];
    }
    await save();
    changed();
    return { hidden: a.islandHidden };
  });
  handle("refresh", async (id) => {
    if (config.magpie.enabled) {
      await syncMagpieAccounts();
      return;
    }
    if (id) await service.refresh(id, true);
    else await service.refreshAll(true);
  });
  handle("settings", async (data) => {
    if (
      typeof data.magpieEnabled === "boolean" &&
      data.magpieEnabled !== !!config.magpie?.enabled
    ) {
      config.magpie = {
        enabled: data.magpieEnabled,
        hidden: config.magpie?.hidden || [],
      };
      await syncMagpieAccounts();
    }
    if (island) {
      if (typeof data.enabled === "boolean") island.enabled = data.enabled;
      if (typeof data.hideOnNotch === "boolean")
        island.hideOnNotch = data.hideOnNotch;
      if (Number.isFinite(data.width))
        island.width = Math.max(180, Math.min(1000, data.width));
      if (
        data.displayId === null ||
        data.displayId === island.displayId ||
        island.screens().some((s) => s.id === data.displayId)
      )
        island.displayId = data.displayId;
    }
    if ([60, 180, 300, 600].includes(data.refreshSeconds))
      config.refreshSeconds = data.refreshSeconds;
    await save();
    changed();
  });
  handle("pick-path", async (kind) => {
    const r = await dialog.showOpenDialog(win!, {
      properties: kind === "directory" ? ["openDirectory"] : ["openFile"],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  handle("open-dashboard", (id) => {
    const p = PROVIDERS.find((p) => p.id === id);
    if (p) return shell.openExternal(p.dashboard);
  });
  handle("login-item", async (enabled) => {
    app.setLoginItemSettings({ openAtLogin: !!enabled });
    return app.getLoginItemSettings().openAtLogin;
  });
  handle("bridge-save-config", async (data) => bridge.updateConfig(data || {}));
  handle("bridge-start-pair", () => bridge.startPairing());
  handle("bridge-cancel-pair", () => {
    bridge.cancelPairing();
  });
  handle("bridge-rename-device", async (data) => {
    await bridge.renameDevice(String(data?.id || ""), data?.name);
  });
  handle("bridge-revoke-device", async (data) => {
    await bridge.revokeDevice(String(data?.id || ""));
  });
  handle("bridge-tailscale", () => bridge.tailscaleStatus());
  handle("bridge-refresh-network", () => bridge.refreshNetworkInfo());
  handle("bridge-save-asr", async (data) =>
    bridge.configureAsr(data || {}, encryptBridgeSecret),
  );
  handle("bridge-sync-asr", async (data) =>
    bridge.syncDeviceAsr(String(data?.id || "")),
  );
  handle("bridge-list-projects", () => bridgeSessions.listProjects());
  handle("bridge-add-project", async (data) =>
    bridgeSessions.addManualProject(data?.name, data?.path),
  );
  handle("bridge-remove-project", async (data) => {
    await bridgeSessions.removeManualProject(String(data?.id || ""));
  });
  handle("bridge-list-sessions", (data) =>
    bridgeSessions.listSessionsForProject(String(data?.id || "")),
  );
  handle("copy-text", (text) => {
    clipboard.writeText(String(text ?? ""));
  });
  handle("open-external", async (rawUrl) => {
    if (typeof rawUrl !== "string") throw new Error("链接无效");
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("链接无效");
    }
    const allowed =
      parsed.protocol === "https:" &&
      (parsed.origin === "https://tailscale.com" ||
        parsed.origin === "https://login.tailscale.com");
    if (!allowed) throw new Error("不允许打开此链接");
    await shell.openExternal(parsed.toString());
  });
  show();
  changed();
  if (!smoke) {
    if (config.magpie.enabled) void syncMagpieAccounts();
    else void service.refreshAll();
  }
  let last = Date.now();
  interval = setInterval(() => {
    if (Date.now() - last >= config.refreshSeconds * 1000) {
      last = Date.now();
      if (config.magpie.enabled) void syncMagpieAccounts();
      else void service.refreshAll();
    }
  }, 15000);
  app.on("second-instance", show);
  app.on("activate", show);
  powerMonitor.on("resume", () => {
    last = Date.now();
    if (config.magpie.enabled) void syncMagpieAccounts();
    else void service.refreshAll();
  });
  app.on("before-quit", () => {
    quitting = true;
    clearInterval(interval);
    if (island) {
      island.enabled = false;
      island.stop();
    }
    void codexRpc?.close();
    void bridge?.stop();
  });
  if (smoke) {
    await new Promise<void>((resolve) =>
      win!.webContents.once("did-finish-load", () => resolve()),
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const result = await win!.webContents.executeJavaScript("window.__smoke()");
    const image = await win!.webContents.capturePage();
    const shotPath =
      process.platform === "win32"
        ? path.join(os.tmpdir(), "cindy-status-console.png")
        : "/tmp/cindy-status-console.png";
    await writeFile(shotPath, image.toPNG());
    result.nativeScreens = island?.screens().length || 0;
    result.nativeError = nativeError;
    console.log("SMOKE", JSON.stringify(result));
    if (
      !result?.ok ||
      !result?.bridgeOk ||
      (process.platform === "darwin" && !result.nativeScreens) ||
      nativeError
    )
      process.exitCode = 1;
    app.quit();
  }
}
