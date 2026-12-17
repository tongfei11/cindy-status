import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import {
  getAgentIslandQuotaChipWidth,
  getAgentIslandQuotaTextWidth,
} from "./vendor/quotaWidth.js";
import type { Account, Reading } from "./service.js";
import {
  DEFAULT_ISLAND_WIDTH,
  islandCarrierWidth,
  islandContentWidth,
} from "./islandLayout.js";
import { islandQuotaText } from "./islandQuota.js";
import { providerLogoSvg } from "./providerLogos.js";
export class IslandHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private metrics: any[] = [];
  private expanded = false;
  private buffer = "";
  private stopping = false;
  private restarts = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  enabled = true;
  hideOnNotch = true;
  width = DEFAULT_ISLAND_WIDTH;
  displayId: number | null = null;
  centerXRatio = 0.5;
  constructor(
    private binary: string,
    private changed: () => void,
    private open: () => void,
    private saved: () => void,
    private error: (text: string) => void,
  ) {}
  private accounts: Account[] = [];
  private readings = new Map<string, Reading>();
  static readonly maxVisibleAccounts = 5;
  update(accounts: Account[], readings: Map<string, Reading>) {
    this.accounts = accounts;
    this.readings = readings;
    if (this.enabled) {
      this.start();
      this.publish();
    } else this.stop();
  }
  private start() {
    if (this.child || this.stopping) return;
    const child = spawn(this.binary, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        XDT_AGENT_ISLAND_ASSET_DIR: path.dirname(this.binary),
      },
    });
    this.child = child;
    child.stdin.on("error", () => {});
    child.stderr.on("data", () => {});
    child.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString();
      if (this.buffer.length > 2 * 1024 * 1024) {
        this.buffer = "";
        return;
      }
      let i;
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        try {
          this.event(JSON.parse(line));
        } catch {}
      }
    });
    child.on("error", () => this.error("原生灵动岛无法启动，请重新构建应用"));
    child.on("close", () => {
      if (this.child !== child) return;
      this.child = null;
      if (this.enabled && !this.stopping && this.restarts++ < 3) {
        this.timer = setTimeout(() => this.start(), 2000);
      } else if (this.enabled && !this.stopping)
        this.error("原生灵动岛已退出，请重新启动应用");
    });
  }
  private event(m: any) {
    if (m.type === "screen-metrics") {
      this.metrics = m.screens || [];
      this.changed();
      this.publish();
    }
    if (m.type === "ready") {
      this.publish();
    }
    // 暂时屏蔽灵动岛点击交互（展开/收起/打开控制台），待确定交互方案后再恢复。
    // if (m.type === "expand") {
    //   this.expanded = true;
    //   this.publish();
    // }
    // if (m.type === "collapse" || m.type === "outside-click") {
    //   this.expanded = false;
    //   this.publish();
    // }
    // if (["open-settings", "new-message"].includes(m.type)) this.open();
    if (
      m.type === "layout" &&
      Number.isFinite(m.contentWidth) &&
      Number.isFinite(m.centerXRatio)
    ) {
      this.width = Math.min(1000, Math.max(180, m.contentWidth));
      this.centerXRatio = Math.min(1, Math.max(0, m.centerXRatio));
      this.saved();
    }
    if (m.type === "error") this.error("灵动岛状态更新失败，请重新启动应用");
  }
  screens() {
    return this.metrics.map((m) => ({
      id: m.displayId,
      name: `显示器 ${m.displayId}${m.isMain ? "（主屏）" : ""}${m.hasNotch ? " · 刘海屏" : ""}`,
    }));
  }

  /**
   * Accounts the carrier is allowed to show: enabled, not hand-hidden, and no
   * more than maxVisibleAccounts. Hidden accounts keep reporting in the console.
   */
  islandAccounts() {
    return this.accounts
      .filter((a) => a.enabled && !a.islandHidden)
      .slice(0, IslandHost.maxVisibleAccounts);
  }

  /**
   * Resolves the target display for the island. When `hideOnNotch` is enabled,
   * returns `null` instead of displaying on a notched Mac screen (including when
   * a specified external display is disconnected and only a notch screen remains).
   */
  selectDisplay(metrics = this.metrics) {
    if (!metrics.length) return null;
    const requested =
      this.displayId !== null
        ? metrics.find((m) => m.displayId === this.displayId) || null
        : null;
    if (requested) {
      return this.hideOnNotch && requested.hasNotch ? null : requested;
    }
    const candidates = this.hideOnNotch
      ? metrics.filter((m) => !m.hasNotch)
      : metrics;
    return candidates.find((m) => m.isMain) || candidates[0] || null;
  }

  private buildState(rows: any[], visible: boolean, expandedDisplayId: number | null) {
    return {
      quota: rows,
      visible,
      mode: this.expanded ? "expanded" : "compact",
      notchStatus: this.expanded ? "open" : "closed",
      displayPolicy: this.expanded ? "manualExpanded" : "closed",
      displaySurface: this.expanded ? "sessionList" : "collapsed",
      layoutMode: "compact",
      appFocused: false,
      smartSuppressed: false,
      shadowVisible: this.expanded,
      currentSessionId: null,
      expandedDisplayId,
      pillSnapshot: {
        priorityId: null,
        priorityStatus: "idle",
        priorityMicroTitle: "",
        priorityCompactTitle: "",
        sessionCount: 0,
        runningSessionCount: 0,
        pendingInteractionCount: 0,
        unreadCompletedCount: 0,
        deferredRevealCount: 0,
        attentionCount: 0,
      },
      sessions: [],
      totalCount: 0,
      measuredContentHeight: 0,
      updatedAt: Date.now(),
      soundSettings: { enabled: false, sounds: {} },
      mascotSkin: "pululu",
      strings: strings,
    };
  }

  private publish() {
    if (!this.child || !this.metrics.length) return;
    const rows = this.accounts
      .filter((a) => a.enabled && !a.islandHidden)
      .flatMap((a) => {
        const r = this.readings.get(a.id);
        const q = r?.quota;
        if (!q) return [];
        const value = q.windows.length
          ? Math.min(...q.windows.map((w) => w.remaining))
          : null;
        // Providers with neither a percentage window nor a balance are omitted.
        if (value === null && !q.balance) return [];
        const text = islandQuotaText(a.provider, q);
        if (!text) return [];
        // Credits and balances are not percentages, so they carry no level.
        const percent = /%/.test(text) ? value : null;
        return [
          {
            id: a.id,
            text,
            minimumRemaining: percent,
            level:
              percent !== null && percent < 15
                ? "error"
                : percent !== null && percent < 30
                  ? "warn"
                  : "normal",
            stale: r.status === "error",
            accessibilityLabel: `${a.name} 剩余 ${text.includes("/") ? "5 小时 / 每周 " : ""}${text}`,
            lowest: false,
            logoSvg: providerLogoSvg(a.provider, "#F3F4F6", a.badge, true),
            logoColored: true,
            width: getAgentIslandQuotaChipWidth(text),
            textWidth: getAgentIslandQuotaTextWidth(text),
          },
        ];
      })
      .slice(0, IslandHost.maxVisibleAccounts);
    const percentRows = rows.filter((r) => r.minimumRemaining !== null);
    if (percentRows.length)
      percentRows.reduce((a, b) =>
        a.minimumRemaining! <= b.minimumRemaining! ? a : b,
      ).lowest = true;
    const m = this.selectDisplay();
    if (!m) {
      // Keep the native process alive so it continues reporting screen-metrics
      // when an external monitor is reconnected; empty frames closes its panels.
      this.expanded = false;
      this.child.stdin.write(
        JSON.stringify({
          type: "update",
          state: this.buildState(rows, false, null),
          frames: [],
        }) + "\n",
      );
      return;
    }
    const b = m.frame;
    const contentWidth = islandContentWidth(
      rows.map((r) => r.width),
      m,
      this.centerXRatio,
      this.width,
    );
    const w = islandCarrierWidth(contentWidth, this.expanded, b.width);
    let center = b.x + b.width * this.centerXRatio;
    if (m.hasSystemIsland && this.centerXRatio === 0.5) center += 350;
    center = Math.min(b.x + b.width - w / 2, Math.max(b.x + w / 2, center));
    const state = this.buildState(rows, true, this.expanded ? m.displayId : null);
    this.child.stdin.write(
      JSON.stringify({
        type: "update",
        state,
        frames: [
          {
            x: center - w / 2,
            y: 0,
            width: w,
            height: 640,
            displayId: m.displayId,
            displayBounds: { x: b.x, y: 0, width: b.width, height: b.height },
            contentWidth: contentWidth,
          },
        ],
      }) + "\n",
    );
  }
  stop() {
    this.stopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const c = this.child;
    this.child = null;
    if (c) {
      c.stdin.end(JSON.stringify({ type: "shutdown" }) + "\n");
      const killTimer = setTimeout(() => c.kill(), 500);
      killTimer.unref();
      c.once("close", () => clearTimeout(killTimer));
    }
    this.stopping = false;
  }
}
const strings = {
  appName: "Quota",
  newConversationTitle: "额度控制台",
  newConversationHint: "打开额度控制台",
  muteSound: "静音",
  enableSound: "启用声音",
  settings: "显示设置",
  newMessage: "控制台",
  review: "查看",
  needsInput: "待配置",
  completed: "已更新",
  error: "查询失败",
  input: "输入",
  done: "完成",
  running: "查询中",
  awaitingPermission: "等待授权",
  awaitingQuestion: "等待输入",
  awaitingPlan: "等待确认",
  permissionPromptTitle: "确认",
  allowOnce: "允许一次",
  alwaysAllowForSession: "允许",
  deny: "拒绝",
};
