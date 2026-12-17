import { contextBridge, ipcRenderer } from "electron";
const allowed = new Set([
  "get-state",
  "discover-accounts",
  "add-discovered",
  "save-account",
  "delete-account",
  "toggle-account",
  "toggle-island-visibility",
  "refresh",
  "settings",
  "pick-path",
  "open-dashboard",
  "login-item",
  "bridge-save-config",
  "bridge-start-pair",
  "bridge-cancel-pair",
  "bridge-rename-device",
  "bridge-revoke-device",
  "bridge-tailscale",
  "bridge-refresh-network",
  "bridge-save-asr",
  "bridge-sync-asr",
  "bridge-list-projects",
  "bridge-add-project",
  "bridge-remove-project",
  "bridge-list-sessions",
  "copy-text",
  "open-external",
]);
contextBridge.exposeInMainWorld("api", {
  call: async (channel: string, data?: unknown) => {
    if (!allowed.has(channel)) throw Error("未知操作");
    const r = await ipcRenderer.invoke(channel, data);
    if (!r.ok) throw Error(r.error);
    return r.value;
  },
  subscribe: (fn: (value: unknown) => void) => {
    ipcRenderer.on("state", (_e, value) => fn(value));
  },
});
