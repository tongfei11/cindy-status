import { providerLogoSvg } from "./providerLogos.js";
declare global {
  interface Window {
    api: {
      call: (channel: string, data?: any) => Promise<any>;
      subscribe: (fn: (s: any) => void) => void;
    };
    __smoke: () => Promise<any>;
  }
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const select = (id: string) => $<HTMLSelectElement>(id);
let state: any;
let editing: string | undefined;
let renamingDeviceId: string | undefined;
let tab = "overview";
let bridgeFormSynced = false;
let asrFormSynced = false;
let asrFormDirty = false;
let asrModelsKey = "";
let pairTimer: ReturnType<typeof setInterval> | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let noticeTab: string | null = null;
const escape = (v: any) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
function countdown(reset: number | null) {
  if (!reset) return "重置时间未知";
  const delta = reset - Date.now();
  if (delta <= 0) return "等待服务端重置";
  const mins = Math.ceil(delta / 60000);
  return `${mins >= 1440 ? `${Math.floor(mins / 1440)}天 ` : ""}${Math.floor((mins % 1440) / 60)}小时 ${mins % 60}分后重置`;
}
function formatPairRemaining(expiresAt: number) {
  const sec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `剩余 ${mm}:${ss} · 单次有效`;
}
function formatDateTime(ms: number) {
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
function notify(message: string, targetTab: string | null = tab) {
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  noticeTab = message ? targetTab : null;
  $("notice").textContent = message;
  $("notice").hidden = !message || (noticeTab !== null && noticeTab !== tab);
  if (message && targetTab !== null) {
    noticeTimer = setTimeout(() => {
      if (noticeTab === targetTab) notify("");
    }, 4000);
  }
}
async function call(channel: string, data?: any) {
  try {
    return await window.api.call(channel, data);
  } catch (e) {
    notify(e instanceof Error ? e.message : "操作失败");
    throw e;
  }
}
function syncSettingsForm(s: any) {
  input("magpie-enabled").checked = !!s.magpie?.enabled;
  input("island-enabled").checked = s.settings.enabled;
  input("island-hide-on-notch").checked = s.settings.hideOnNotch !== false;
  input("island-width").value = String(s.settings.width);
  select("interval").value = String(s.settings.refreshSeconds);
  syncDisplayOptions(s, String(s.settings.displayId ?? ""));
}
function syncDisplayOptions(s: any, savedDisplayId: string) {
  const hasSavedDisplay =
    savedDisplayId !== "" &&
    s.screens.some((d: any) => String(d.id) === savedDisplayId);
  select("display").innerHTML =
    '<option value="">自动选择主屏</option>' +
    s.screens
      .map((d: any) => `<option value="${d.id}">${escape(d.name)}</option>`)
      .join("") +
    (savedDisplayId && !hasSavedDisplay
      ? `<option value="${escape(savedDisplayId)}">显示器 ${escape(savedDisplayId)}（未连接）</option>`
      : "");
  select("display").value = savedDisplayId;
}
function syncBridgeForm(b: any) {
  if (!b) return;
  input("bridge-enabled").checked = Boolean(b.enabled);
  select("bridge-listen").value = b.listen || "0.0.0.0";
  input("bridge-port").value = String(b.port || 8743);
  bridgeFormSynced = true;
}
function updateAsrModelUi() {
  const models: any[] = state?.bridge?.asrModels || [];
  const kind = select("asr-kind").value;
  const tokenPlan = kind === "token-plan";
  select("asr-region").disabled = tokenPlan;
  input("asr-workspace").disabled = tokenPlan;
  select("asr-model").disabled = tokenPlan;
  $<HTMLButtonElement>("asr-save").disabled = tokenPlan;
  const selected = models.find((m: any) => m.id === select("asr-model").value);
  $("asr-model-note").textContent = tokenPlan
    ? "此处的 3.1 模型使用百炼 API Key。已有配置可在已同步设备上继续使用。"
    : selected?.transport === "websocket"
      ? "按住录音时由 Zero 直接向百炼实时发送音频。"
      : "松键后由 Zero 提交整段短录音。";
}
function syncAsrForm(b: any, force = false) {
  if (!b) return;
  const models: any[] = Array.isArray(b.asrModels) ? b.asrModels : [];
  const nextModelsKey = models.map((m) => m.id).join(",");
  const modelSelect = select("asr-model");
  if (
    models.length &&
    (nextModelsKey !== asrModelsKey || modelSelect.options.length === 0)
  ) {
    const prevValue = modelSelect.value;
    modelSelect.innerHTML = models
      .map((m: any) => {
        const suffix = m.transport === "file" ? " · 需要公网音频地址" : "";
        return `<option value="${escape(m.id)}" ${m.transport === "file" ? "disabled" : ""}>${escape(m.id)} · ${escape(m.label)}${escape(suffix)}</option>`;
      })
      .join("");
    asrModelsKey = nextModelsKey;
    if (
      prevValue &&
      models.some((m) => m.id === prevValue && m.transport !== "file")
    ) {
      modelSelect.value = prevValue;
    }
  }
  const maskedKey = b.asr?.maskedKey;
  $("asr-key-status").textContent = maskedKey
    ? `已保存 · ${maskedKey}`
    : "尚未保存 API Key";
  input("asr-key").placeholder = maskedKey
    ? "留空保留当前 Key"
    : "输入百炼 API Key";

  if (force || !asrFormSynced || !asrFormDirty) {
    select("asr-kind").value = b.asr?.kind || "standard";
    select("asr-region").value = b.asr?.region || "beijing";
    input("asr-workspace").value = b.asr?.workspace || "";
    const defaultModel =
      models.find((m) => m.transport !== "file")?.id ||
      "qwen-audio-3.1-asr-flash";
    const targetModel = b.asr?.model || defaultModel;
    if (models.some((m) => m.id === targetModel && m.transport !== "file")) {
      modelSelect.value = targetModel;
    }
    asrFormSynced = true;
    asrFormDirty = false;
  }
  updateAsrModelUi();
}
async function refreshBridgeProjects() {
  const summary = $("bridge-project-summary");
  const container = $("bridge-projects");
  const refreshBtn = $<HTMLButtonElement>("bridge-refresh-projects");
  if (refreshBtn.disabled) return;
  refreshBtn.disabled = true;
  if (!container.innerHTML) {
    summary.textContent = "正在读取 Codex 项目…";
  }
  try {
    const res = await window.api.call("bridge-list-projects");
    const projects: any[] = Array.isArray(res?.projects) ? res.projects : [];
    const codexCount = projects.filter((p) => p.source === "codex").length;
    const manualCount = projects.filter((p) => p.source === "manual").length;
    summary.textContent =
      res?.warning ||
      `已从 Codex 自动读取 ${codexCount} 个项目${manualCount ? `，另含 ${manualCount} 个手动目录` : ""}`;
    container.innerHTML = projects.length
      ? projects
          .map((p: any) => {
            const rootsNote =
              Array.isArray(p.roots) && p.roots.length > 1
                ? `（${p.roots.length} 个目录）`
                : "";
            const badge = p.source === "codex" ? "Codex" : "手动";
            const removeBtn =
              p.source === "manual"
                ? `<button type="button" data-project-action="remove" data-id="${escape(p.id)}">移除</button>`
                : "";
            return `<div class="device-row"><div class="device-info"><strong>${escape(p.name)}<span class="device-badge">${badge}</span></strong><small>${escape(p.path)}${escape(rootsNote)}</small></div><div class="device-actions"><button type="button" data-project-action="sessions" data-id="${escape(p.id)}" data-name="${escape(p.name)}">查看会话</button>${removeBtn}</div></div>`;
          })
          .join("")
      : '<p class="hint">未发现 Codex 项目，可在下方手动补充目录，或直接使用无项目会话。</p>';
  } catch (e) {
    summary.textContent =
      e instanceof Error ? e.message : "读取 Codex 项目失败";
  } finally {
    refreshBtn.disabled = false;
  }
}
function updatePairCountdown() {
  const pairing = state?.bridge?.pairing;
  if (!pairing || pairing.expiresAt <= Date.now()) {
    $("bridge-pair-box").hidden = true;
    $("bridge-cancel-pair").hidden = true;
    if (pairTimer) {
      clearInterval(pairTimer);
      pairTimer = null;
    }
    return;
  }
  $("bridge-pair-countdown").textContent = formatPairRemaining(
    pairing.expiresAt,
  );
}
function renderBridge(s: any) {
  const b = s.bridge;
  if (!b) return;
  if (!bridgeFormSynced) {
    syncBridgeForm(b);
  }
  const pill = $("bridge-status-pill");
  if (b.error) {
    pill.textContent = "启动失败";
    pill.className = "status-pill error";
  } else if (b.running) {
    pill.textContent = `运行中 · :${b.activePort}`;
    pill.className = "status-pill live";
  } else {
    pill.textContent = "已停止";
    pill.className = "status-pill";
  }
  $("bridge-error").hidden = !b.error;
  $("bridge-error").textContent = b.error || "";
  const addressEntries: any[] = Array.isArray(b.addresses)
    ? b.addresses
    : (b.lanAddresses || []).map((addr: string) => ({
        address: addr,
        ip: addr.split(":")[0] || addr,
        interfaceName: "",
        source: "other",
        label: "其他",
      }));
  $("bridge-addresses").innerHTML = addressEntries.length
    ? addressEntries
        .map(
          (entry: any) =>
            `<span class="addr-chip" title="${escape(entry.interfaceName)}"><span class="addr-tag addr-tag-${escape(entry.source)}">${escape(entry.label)}</span><code class="mono-code">${escape(entry.address)}</code><button type="button" data-copy="${escape(entry.address)}">复制</button></span>`,
        )
        .join("")
    : '<span class="hint">暂无可用地址</span>';
  $("bridge-fingerprint").textContent = b.verificationCode || "尚未生成";

  const hasPairing = Boolean(b.pairing && b.pairing.expiresAt > Date.now());
  $("bridge-pair-box").hidden = !hasPairing;
  $("bridge-cancel-pair").hidden = !hasPairing;
  if (hasPairing) {
    $("bridge-pair-code").textContent = b.pairing.formattedCode;
    updatePairCountdown();
    if (!pairTimer) {
      pairTimer = setInterval(updatePairCountdown, 1000);
    }
  } else if (pairTimer) {
    clearInterval(pairTimer);
    pairTimer = null;
  }

  $("bridge-devices-empty").hidden = b.devices.length > 0;
  $("bridge-devices").innerHTML = b.devices
    .map((d: any) => {
      const seen = d.lastSeenAt
        ? `最近访问 ${formatDateTime(d.lastSeenAt)}${d.lastIp ? ` (${d.lastIp})` : ""}`
        : "尚未连接";
      const tailscaleBadge = d.viaTailscale
        ? '<span class="device-badge">Tailscale</span>'
        : "";
      const asrBadge = d.asrSynced
        ? `<span class="device-badge" title="${escape(d.asrModel || "")}">已同步 ASR${d.asrModel ? ` · ${escape(d.asrModel)}` : ""}</span>`
        : "";
      return `<div class="device-row"><div class="device-info"><strong>${escape(d.name)}${tailscaleBadge}${asrBadge}</strong><small>配对时间 ${escape(formatDateTime(d.createdAt))} · ${escape(seen)}</small></div><div class="device-actions"><button type="button" data-device-action="sync-asr" data-id="${escape(d.id)}" ${b.asr ? "" : "disabled"}>同步 ASR</button><button type="button" data-device-action="rename" data-id="${escape(d.id)}">重命名</button><button type="button" data-device-action="revoke" data-id="${escape(d.id)}">解除配对</button></div></div>`;
    })
    .join("");
  $("asr-sync-empty").hidden = b.devices.length > 0;
  $("asr-sync-devices").innerHTML = b.devices
    .map((d: any) => {
      const seen = d.lastSeenAt
        ? `最近访问 ${formatDateTime(d.lastSeenAt)}${d.lastIp ? ` (${d.lastIp})` : ""}`
        : "尚未连接";
      const asrSyncBadge = d.asrSynced
        ? `<span class="device-badge" title="${escape(d.asrModel || "")}">已同步 ASR${d.asrModel ? ` · ${escape(d.asrModel)}` : ""}</span>`
        : '<span class="status-pill">未同步</span>';
      return `<div class="device-row"><div class="device-info"><strong>${escape(d.name)}${asrSyncBadge}</strong><small>${escape(seen)}</small></div><div class="device-actions"><button type="button" data-asr-sync-id="${escape(d.id)}" ${b.asr ? "" : "disabled"}>同步 ASR</button></div></div>`;
    })
    .join("");
  syncAsrForm(b);
  $("bridge-capabilities-summary").textContent =
    `当前已接入 ${b.exposedAccounts} 个已启用账号的额度；ASR ${b.asr ? `已配置（${b.asr.model}）` : "未配置"}；桥接状态：${b.running ? `监听 ${b.listen}:${b.activePort}` : "未启动"}。`;
}
function render(s: any) {
  const screensChanged = JSON.stringify(state?.screens) !== JSON.stringify(s.screens);
  state = s;
  const isMagpie = !!s.magpie?.enabled;
  $("account-count").textContent = isMagpie
    ? s.magpie.error
      ? `Magpie 模式 · ${s.magpie.error}`
      : `Magpie 模式 · ${s.accounts.length} 个供应商账号`
    : `${s.accounts.length} 个账号 · ${s.accounts.filter((a: any) => a.enabled).length} 个已启用`;
  $("refresh-info").textContent = isMagpie
    ? `Magpie 模式 · 自动检查 ${s.settings.refreshSeconds / 60} 分钟`
    : `自动检查 · ${s.settings.refreshSeconds / 60} 分钟`;
  $("empty").hidden = !!s.accounts.length;
  $("add").hidden = isMagpie;
  $("empty-add").hidden = isMagpie;
  $("empty-sources").hidden = isMagpie;
  if (isMagpie) {
    $("empty-title").textContent = "等待 Magpie 供应商";
    $("empty-desc").textContent =
      s.magpie?.error ||
      "当前未从 Magpie 读取到已添加的供应商，请先在 Magpie 中添加账号后点击刷新。";
    const dlg = $<HTMLDialogElement>("account-dialog");
    if (dlg.open) dlg.close();
  } else {
    $("empty-title").textContent = "连接你的 AI 工具";
    $("empty-desc").innerHTML =
      "复用本机 CLI 登录，或添加 API 凭证。<br />每个来源独立查询，互不影响。";
  }
  $("accounts").innerHTML = s.accounts
    .map((a: any) => {
      const p = s.providers.find((p: any) => p.id === a.provider);
      const providerLabel = p?.name || a.providerName || a.provider;
      const r = a.reading;
      const stale = r.status === "error";
      const updated = r.updatedAt
        ? new Date(r.updatedAt).toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "尚未查询";
      const status = a.enabled
        ? r.status === "refreshing"
          ? "正在刷新…"
          : updated
        : "已暂停";
      const dashBtn = p?.dashboard
        ? `<button data-action="dashboard" data-id="${escape(a.id)}">官网</button>`
        : "";
      const actions = a.virtual
        ? `${dashBtn}<button data-action="hide" data-id="${escape(a.id)}" title="仅隐藏灵动岛，控制台仍显示">${a.islandHidden ? "显示" : "隐藏"}</button>`
        : `${dashBtn}<button data-action="edit" data-id="${escape(a.id)}">配置</button><button data-action="toggle" data-id="${escape(a.id)}">${a.enabled ? "暂停" : "启用"}</button><button data-action="hide" data-id="${escape(a.id)}" title="仅隐藏灵动岛，控制台仍显示">${a.islandHidden ? "显示" : "隐藏"}</button><button data-action="delete" data-id="${escape(a.id)}" aria-label="删除 ${escape(a.name)}">×</button>`;
      return `<article class="account"><div class="account-heading"><div class="account-identity"><div class="provider-icon" aria-hidden="true">${providerLogoSvg(a.provider, "currentColor", a.badge)}</div><div><h2>${escape(a.name)}</h2><small>${escape(providerLabel)} · ${status}${a.islandHidden ? " · 已隐藏灵动岛" : ""}</small></div></div><div class="account-actions">${actions}</div></div>${r.quota?.balance ? `<div class="balance">${escape(r.quota.balance)}</div>` : ""}<div class="meters">${(r.quota?.windows || []).map((m: any) => `<div><div class="meter-top"><span>${escape(m.label)}${m.display ? `：${escape(m.display)}` : ""}</span><strong class="meter-value">${Math.round(m.remaining * 10) / 10}%<span>剩余</span></strong></div><progress class="bar ${m.remaining < 15 ? "low" : ""}" max="100" value="${m.remaining}" aria-label="${escape(m.label)} 剩余 ${m.remaining}%"></progress><div class="reset">${escape(countdown(m.resetsAt))}</div></div>`).join("")}</div>${stale ? `<p class="reading-note error">${escape(r.error)}${r.quota ? " · 上次结果已过期" : ""}</p>` : ""}${r.quota?.note ? `<p class="reading-note">${escape(r.quota.note)}</p>` : ""}${a.enabled && !r.quota && r.status === "idle" ? '<p class="reading-note">等待查询</p>' : ""}</article>`;
    })
    .join("");
  if (s.nativeError) notify(s.nativeError, null);
  $("island-settings-group").hidden = Boolean(
    s.platform && s.platform !== "darwin",
  );
  // Avoid overwriting form controls while the user edits settings.
  if (tab !== "settings") {
    syncSettingsForm(s);
  } else if (screensChanged) {
    syncDisplayOptions(s, select("display").value);
  }
  renderBridge(s);
}
function switchTab(next: string) {
  tab = next;
  for (const id of ["overview", "bridge", "sessions", "asr", "settings"]) {
    $(id).hidden = id !== tab;
    $(`${id}-tab`).classList.toggle("active", id === tab);
  }
  $("overview-actions").hidden = tab !== "overview";
  if (noticeTab !== null && noticeTab !== tab) {
    notify("");
  }
  if (tab === "bridge") {
    if (state?.bridge) syncBridgeForm(state.bridge);
    void refreshBridgeAddresses(false);
  }
  if (tab === "sessions") {
    void refreshBridgeProjects();
  }
  if (tab === "asr" && state?.bridge) {
    syncAsrForm(state.bridge);
  }
  if (tab === "settings" && state) {
    syncSettingsForm(state);
  }
  if (tab === "overview") {
    $("page-title").textContent = "额度概览";
    $("page-description").textContent = "把每个工具的剩余额度，放在一处。";
  } else if (tab === "bridge") {
    $("page-title").textContent = "设备桥接";
    $("page-description").textContent =
      "管理设备 HTTPS 桥接、配对码与 Tailscale 跨网连接。";
  } else if (tab === "sessions") {
    $("page-title").textContent = "Codex 会话";
    $("page-description").textContent =
      "管理自动发现与手动补充的 Codex 项目目录，并预览已有会话。";
  } else if (tab === "asr") {
    $("page-title").textContent = "语音 ASR";
    $("page-description").textContent =
      "配置阿里云百炼语音识别并加密同步到已配对设备。";
  } else {
    $("page-title").textContent = "全局配置";
    $("page-description").textContent =
      "管理顶部灵动岛、自动刷新频率与应用数据。";
  }
}
function sourceFields() {
  const p = state.providers.find((p: any) => p.id === select("provider").value);
  $("provider-hint").textContent = p.hint;
  const cli = p.kind === "cli",
    local = p.kind === "local",
    codex = p.id === "codex";
  $("secret-row").hidden = cli;
  $("local-fields").hidden = !cli && !local;
  $("cli-row").hidden = !cli;
  $("workspace-row").hidden = !codex;
}
function openAccount(a?: any) {
  if (state?.magpie?.enabled && !a?.virtual) {
    notify("Magpie 模式下账号由网关提供，请先关闭 Magpie 模式再添加普通账号。");
    return;
  }
  editing = a?.id;
  select("provider").innerHTML = state.providers
    .filter((p: any) => !p.magpieOnly)
    .map((p: any) => `<option value="${p.id}">${escape(p.name)}</option>`)
    .join("");
  select("provider").value = a?.provider || "antigravity";
  select("provider").disabled = !!a;
  input("account-name").value = a?.name || "";
  input("secret").value = "";
  input("credential-path").value = a?.credentialPath || "";
  input("cli-path").value = a?.cliPath || "";
  input("account-id").value = a?.accountId || "";
  $("dialog-error").textContent = "";
  $("dialog-title").textContent = a ? "配置账号" : "添加账号";
  sourceFields();
  $("quick-add").hidden = !!a;
  $<HTMLDetailsElement>("manual-settings").open = !!a;
  if (!a) void scanAccounts();
  $<HTMLDialogElement>("account-dialog").showModal();
}
for (const id of ["add", "empty-add"]) $(id).onclick = () => openAccount();
for (const id of ["close-dialog", "cancel-dialog"])
  $(id).onclick = () => {
    $<HTMLDialogElement>("account-dialog").close();
    input("secret").value = "";
  };
select("provider").onchange = sourceFields;
$("overview-tab").onclick = () => switchTab("overview");
$("bridge-tab").onclick = () => switchTab("bridge");
$("sessions-tab").onclick = () => switchTab("sessions");
$("asr-tab").onclick = () => switchTab("asr");
$("settings-tab").onclick = () => switchTab("settings");
$("refresh").onclick = async () => {
  const b = $<HTMLButtonElement>("refresh");
  b.disabled = true;
  try {
    await call("refresh");
  } finally {
    b.disabled = false;
  }
};
$("accounts").onclick = async (event) => {
  const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-action]",
  );
  if (!b) return;
  const a = state.accounts.find((a: any) => a.id === b.dataset.id);
  if (!a) return;
  switch (b.dataset.action) {
    case "edit":
      openAccount(a);
      break;
    case "dashboard":
      await call("open-dashboard", a.provider);
      break;
    case "toggle":
      await call("toggle-account", { id: a.id, enabled: !a.enabled });
      break;
    case "hide":
      await call("toggle-island-visibility", { id: a.id });
      break;
    case "delete":
      if (confirm(`删除“${a.name}”的本机配置？`))
        await call("delete-account", a.id);
      break;
  }
};
$("account-form").onsubmit = async (event) => {
  event.preventDefault();
  const button = $<HTMLButtonElement>(
    "account-form",
  ).querySelector<HTMLButtonElement>("button[type=submit]")!;
  button.disabled = true;
  try {
    await window.api.call("save-account", {
      id: editing,
      provider: select("provider").value,
      name: input("account-name").value,
      secret: input("secret").value,
      credentialPath: input("credential-path").value,
      cliPath: input("cli-path").value,
      accountId: input("account-id").value,
      enabled: editing
        ? state.accounts.find((a: any) => a.id === editing).enabled
        : true,
    });
    input("secret").value = "";
    $<HTMLDialogElement>("account-dialog").close();
  } catch (e) {
    $("dialog-error").textContent = e instanceof Error ? e.message : "保存失败";
  } finally {
    button.disabled = false;
  }
};
$("choose-credential").onclick = async () => {
  const provider = state.providers.find(
    (p: any) => p.id === select("provider").value,
  );
  const p = await call(
    "pick-path",
    provider?.kind === "local" ? "file" : "directory",
  );
  if (p) input("credential-path").value = p;
};
$("choose-cli").onclick = async () => {
  const p = await call("pick-path", "file");
  if (p) input("cli-path").value = p;
};
input("magpie-enabled").onchange = async () => {
  const box = input("magpie-enabled");
  const enabled = box.checked;
  box.disabled = true;
  try {
    await call("settings", { magpieEnabled: enabled });
    notify(
      enabled
        ? "已切换到 Magpie 模式，正在读取已添加供应商"
        : "已关闭 Magpie 模式，已恢复手动配置",
    );
  } catch {
    box.checked = !enabled;
  } finally {
    box.disabled = false;
  }
};
$("save-settings").onclick = async () => {
  await call("settings", {
    magpieEnabled: input("magpie-enabled").checked,
    enabled: input("island-enabled").checked,
    hideOnNotch: input("island-hide-on-notch").checked,
    width: Number(input("island-width").value),
    displayId: select("display").value ? Number(select("display").value) : null,
    refreshSeconds: Number(select("interval").value),
  });
  notify("设置已保存");
};
$("save-bridge").onclick = async () => {
  const b = $<HTMLButtonElement>("save-bridge");
  b.disabled = true;
  try {
    const next = await call("bridge-save-config", {
      enabled: input("bridge-enabled").checked,
      listen: select("bridge-listen").value,
      port: Number(input("bridge-port").value),
    });
    if (state) {
      state.bridge = next;
      syncBridgeForm(next);
      renderBridge(state);
    }
    notify(
      next.enabled && next.running
        ? "桥接配置已应用"
        : next.error || "桥接设置已保存",
    );
  } finally {
    b.disabled = false;
  }
};
$("bridge-pair").onclick = async () => {
  await call("bridge-start-pair");
};
$("bridge-cancel-pair").onclick = async () => {
  await call("bridge-cancel-pair");
};
$("copy-fingerprint").onclick = async () => {
  const code = state?.bridge?.verificationCode;
  if (!code) return;
  await call("copy-text", code);
  notify("已复制设备校验码");
};
$("copy-pair-code").onclick = async () => {
  const code = state?.bridge?.pairing?.code;
  if (!code) return;
  await call("copy-text", code);
  notify("已复制 8 位配对码");
};
async function refreshBridgeAddresses(showNotice = false) {
  const btn = $<HTMLButtonElement>("bridge-refresh-addresses");
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const next = await call("bridge-refresh-network");
    if (state) {
      state.bridge = next;
      renderBridge(state);
    }
    if (showNotice) {
      notify("已刷新可用地址");
    }
  } catch {
    // Error already notified via call()
  } finally {
    btn.disabled = false;
  }
}
$("bridge-refresh-addresses").onclick = () => void refreshBridgeAddresses(true);
$("bridge-addresses").onclick = async (event) => {
  const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-copy]",
  );
  if (!b?.dataset.copy) return;
  await call("copy-text", b.dataset.copy);
  notify(`已复制地址：${b.dataset.copy}`);
};
$("bridge-devices").onclick = async (event) => {
  const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-device-action]",
  );
  if (!b) return;
  const device = state?.bridge?.devices?.find(
    (d: any) => d.id === b.dataset.id,
  );
  if (!device) return;
  if (b.dataset.deviceAction === "sync-asr") {
    const next = await call("bridge-sync-asr", { id: device.id });
    if (state) {
      state.bridge = next;
      renderBridge(state);
    }
    notify(`已将 ASR 配置同步到“${device.name}”`);
  } else if (b.dataset.deviceAction === "rename") {
    renamingDeviceId = device.id;
    input("rename-input").value = device.name;
    $("rename-error").textContent = "";
    $<HTMLDialogElement>("rename-dialog").showModal();
    input("rename-input").select();
  } else if (b.dataset.deviceAction === "revoke") {
    if (confirm(`解除“${device.name}”的配对？设备需重新输入配对码才能连接。`)) {
      await call("bridge-revoke-device", { id: device.id });
    }
  }
};
$("asr-sync-devices").onclick = async (event) => {
  const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-asr-sync-id]",
  );
  if (!b?.dataset.asrSyncId) return;
  const device = state?.bridge?.devices?.find(
    (d: any) => d.id === b.dataset.asrSyncId,
  );
  if (!device) return;
  const next = await call("bridge-sync-asr", { id: device.id });
  if (state) {
    state.bridge = next;
    renderBridge(state);
  }
  notify(`已将 ASR 配置同步到“${device.name}”`);
};
$("bridge-refresh-projects").onclick = () => void refreshBridgeProjects();
$("bridge-choose-project").onclick = async () => {
  const picked = await call("pick-path", "directory");
  if (picked) input("bridge-project-path").value = picked;
};
$("bridge-project-form").onsubmit = async (event) => {
  event.preventDefault();
  await call("bridge-add-project", {
    name: input("bridge-project-name").value,
    path: input("bridge-project-path").value,
  });
  input("bridge-project-name").value = "";
  input("bridge-project-path").value = "";
  $<HTMLDetailsElement>("bridge-add-project-panel").open = false;
  await refreshBridgeProjects();
  notify("已添加 Codex 项目目录");
};
$("bridge-projects").onclick = async (event) => {
  const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-project-action]",
  );
  if (!b?.dataset.id) return;
  if (b.dataset.projectAction === "remove") {
    await call("bridge-remove-project", { id: b.dataset.id });
    await refreshBridgeProjects();
    notify("已移除手动项目目录");
  } else if (b.dataset.projectAction === "sessions") {
    const projectName = b.dataset.name || "项目";
    $("bridge-sessions-box").hidden = false;
    $("bridge-session-summary").textContent = `正在读取 ${projectName} 的会话…`;
    $("bridge-sessions").innerHTML = "";
    try {
      const sessions: any[] = await call("bridge-list-sessions", {
        id: b.dataset.id,
      });
      $("bridge-session-summary").textContent =
        `${projectName} · ${sessions.length} 条会话`;
      $("bridge-sessions").innerHTML = sessions.length
        ? sessions
            .map(
              (sess: any) =>
                `<li><strong>${escape(sess.title || "未命名会话")}</strong><small>${escape(sess.id)}</small></li>`,
            )
            .join("")
        : '<li class="hint">暂无会话记录</li>';
    } catch (e) {
      $("bridge-session-summary").textContent =
        e instanceof Error ? e.message : "读取会话失败";
    }
  }
};
$("bridge-close-sessions").onclick = () => {
  $("bridge-sessions-box").hidden = true;
};
$("asr-form").addEventListener("input", () => {
  asrFormDirty = true;
});
$("asr-form").addEventListener("change", () => {
  asrFormDirty = true;
});
select("asr-kind").onchange = updateAsrModelUi;
select("asr-model").onchange = updateAsrModelUi;
$("asr-form").onsubmit = async (event) => {
  event.preventDefault();
  const submitBtn = $<HTMLButtonElement>("asr-save");
  submitBtn.disabled = true;
  try {
    const next = await call("bridge-save-asr", {
      kind: select("asr-kind").value,
      region: select("asr-region").value,
      workspace: input("asr-workspace").value,
      key: input("asr-key").value,
      model: select("asr-model").value,
    });
    input("asr-key").value = "";
    asrFormDirty = false;
    if (state) {
      state.bridge = next;
      syncAsrForm(next, true);
      renderBridge(state);
    }
    notify("已保存百炼 ASR 配置，请同步到设备");
  } finally {
    updateAsrModelUi();
  }
};
for (const id of ["close-rename", "cancel-rename"]) {
  $(id).onclick = () => $<HTMLDialogElement>("rename-dialog").close();
}
$("rename-form").onsubmit = async (event) => {
  event.preventDefault();
  if (!renamingDeviceId) return;
  try {
    await window.api.call("bridge-rename-device", {
      id: renamingDeviceId,
      name: input("rename-input").value,
    });
    $<HTMLDialogElement>("rename-dialog").close();
  } catch (e) {
    $("rename-error").textContent =
      e instanceof Error ? e.message : "重命名失败";
  }
};
async function refreshTailscale() {
  const check = $<HTMLButtonElement>("tailscale-check");
  if (check.disabled) return;
  check.disabled = true;
  $("tailscale-status").textContent = "正在检测本机 Tailscale 状态…";
  try {
    const status = await call("bridge-tailscale");
    const messages: Record<string, string> = {
      ready: "电脑 Tailscale 已连接",
      offline: "电脑 Tailscale 未连接，请在官方客户端登录后再检测。",
      unavailable: "未检测到 Tailscale，请确认已安装官方客户端。",
      listen:
        "电脑 Tailscale 已连接，但当前监听为“仅本机回环”，请改用 0.0.0.0 后保存。",
    };
    $("tailscale-status").textContent = messages[status.state] || "";
    $("tailscale-ready").hidden = !status.address;
    input("tailscale-address").value = status.address || "";
    $("tailscale-verification").textContent = status.verified?.length
      ? "已通过 Tailscale 完成认证的设备"
      : "尚未收到经 Tailscale 发来的已配对请求。";
    $("tailscale-verified").innerHTML = (status.verified || [])
      .map(
        (d: any) =>
          `<li>${escape(d.name)} · ${escape(d.address)} · ${escape(formatDateTime(d.seenAt * 1000))}</li>`,
      )
      .join("");
  } catch {
    $("tailscale-ready").hidden = true;
    input("tailscale-address").value = "";
    $("tailscale-verification").textContent = "";
    $("tailscale-verified").innerHTML = "";
  } finally {
    check.disabled = false;
  }
}
$("tailscale-check").onclick = () => void refreshTailscale();
$<HTMLDetailsElement>("tailscale-panel").ontoggle = () => {
  if ($<HTMLDetailsElement>("tailscale-panel").open) void refreshTailscale();
};
$("copy-tailscale-address").onclick = async () => {
  const addr = input("tailscale-address").value;
  if (!addr) return;
  await call("copy-text", addr);
  notify("已复制 Tailscale 地址");
};
$("tailscale-address").onfocus = () => input("tailscale-address").select();
$("tailscale-panel").onclick = (event) => {
  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>(
    "a[data-external]",
  );
  if (!link?.dataset.external) return;
  event.preventDefault();
  void call("open-external", link.dataset.external);
};
window.api.subscribe(render);
void call("get-state").then(render);
setInterval(() => {
  if (state) render(state);
}, 60000);
window.__smoke = async () => {
  const s = await window.api.call("get-state");
  render(s);
  openAccount();
  await scanAccounts();
  const candidates = await window.api.call("discover-accounts");
  let quickAdded = false;
  if (candidates.length) {
    const id = await window.api.call("add-discovered", candidates[0].key);
    const after = await window.api.call("get-state");
    quickAdded = after.accounts.some((a: any) => a.id === id);
    await window.api.call("delete-account", id);
  }
  const choices = select("provider").options.length;
  const anti = select("provider").value;
  $<HTMLDialogElement>("account-dialog").close();

  switchTab("bridge");
  const hasBridgeDom =
    !$("bridge").hidden &&
    Boolean($("bridge-refresh-addresses")) &&
    Boolean($("bridge-fingerprint").textContent) &&
    $("bridge-fingerprint").textContent !== "--";
  const savedBridge = await window.api.call("bridge-save-config", {
    enabled: true,
    listen: "127.0.0.1",
    port: 18743,
  });
  const pair = await window.api.call("bridge-start-pair");
  await window.api.call("bridge-cancel-pair");
  const restoredBridge = await window.api.call("bridge-save-config", {
    enabled: false,
    listen: "0.0.0.0",
    port: 8743,
  });

  switchTab("sessions");
  const hasSessionsDom = !$("sessions").hidden && Boolean($("bridge-projects"));

  switchTab("asr");
  const hasAsrDom =
    !$("asr").hidden &&
    Boolean($("asr-form")) &&
    select("asr-model").options.length === 4 &&
    Boolean($("asr-sync-devices"));

  switchTab("settings");
  const hasSettingsDom =
    !$("settings").hidden && $("page-title").textContent === "全局配置";

  switchTab("overview");
  const hasAddressEntries =
    Array.isArray(s.bridge?.addresses) &&
    s.bridge.addresses.every(
      (a: any) => Boolean(a?.label) && Boolean(a?.address),
    );
  const bridgeOk =
    hasBridgeDom &&
    hasSessionsDom &&
    hasAsrDom &&
    hasSettingsDom &&
    hasAddressEntries &&
    Boolean(s.bridge?.fingerprint) &&
    s.bridge?.capabilities?.asr === true &&
    s.bridge?.capabilities?.sessions === true &&
    savedBridge?.enabled === true &&
    savedBridge?.addresses?.[0]?.source === "loopback" &&
    savedBridge?.addresses?.[0]?.label === "本机" &&
    /^\d{8}$/.test(pair?.code || "") &&
    restoredBridge?.enabled === false &&
    restoredBridge?.running === false;
  return {
    ok: choices === 11 && anti === "antigravity" && !!$("accounts"),
    bridgeOk,
    quickAdded,
    discovered: candidates.length,
    providers: choices,
    accounts: s.accounts.length,
    title: document.title,
  };
};
export {};

async function scanAccounts() {
  $("discovered").textContent = "正在识别本机账号…";
  const button = $<HTMLButtonElement>("rescan");
  button.disabled = true;
  try {
    const rows = await call("discover-accounts");
    $("discovered").innerHTML = rows.length
      ? rows
          .map(
            (r: any) =>
              `<div class="discovered-row"><div><strong>${escape(r.name)}</strong><small>${escape(r.status)}</small><small>${escape(r.location)}</small></div><button type="button" data-key="${escape(r.key)}" ${r.added ? "disabled" : ""}>${r.added ? "已添加" : "快速添加"}</button></div>`,
          )
          .join("")
      : "未发现可复用的登录。先在 Claude / Codex / Cursor / Kiro / agy CLI 登录，或展开高级配置添加其他来源。";
  } catch {
    $("discovered").textContent = "扫描失败，请重新扫描。";
  } finally {
    button.disabled = false;
  }
}
$("rescan").onclick = () => void scanAccounts();
$("discovered").onclick = async (event) => {
  const b = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-key]",
  );
  if (!b) return;
  b.disabled = true;
  try {
    await call("add-discovered", b.dataset.key);
    b.textContent = "已添加";
  } catch {
    b.disabled = false;
  }
};
