import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  BridgeAddressEntry,
  BridgeAddressSource,
  BridgeListenMode,
  TailscaleStatus,
} from "./types.js";

const execFileAsync = promisify(execFile);

export function normalizeIp(ip: string | undefined | null): string | null {
  if (!ip) return null;
  let value = ip.trim();
  if (!value) return null;
  const zoneIdx = value.indexOf("%");
  if (zoneIdx >= 0) value = value.slice(0, zoneIdx);
  if (value.toLowerCase().startsWith("::ffff:")) {
    value = value.slice(7);
  }
  return value || null;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

export function isTailscaleIp(rawIp: string | undefined | null): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  // 100.64.0.0/10 CGNAT space used by Tailscale IPv4.
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export function isLinkLocalIpv4(rawIp: string): boolean {
  const octets = parseIpv4Octets(rawIp);
  if (!octets) return false;
  return octets[0] === 169 && octets[1] === 254;
}

export function isBenchmarkFakeIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  // 198.18.0.0/15 benchmarking range used by Clash/Mihomo/Surge Fake-IP TUN.
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

const SOURCE_PRIORITY: Record<BridgeAddressSource, number> = {
  wifi: 0,
  lan: 1,
  tailscale: 2,
  zerotier: 3,
  vpn: 4,
  other: 5,
  loopback: 6,
};

export function parseMacHardwarePorts(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  let currentPort: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      currentPort = null;
      continue;
    }
    const portMatch = /^Hardware Port:\s*(.+)$/i.exec(line);
    if (portMatch) {
      currentPort = portMatch[1].trim();
      continue;
    }
    const deviceMatch = /^Device:\s*(.+)$/i.exec(line);
    if (deviceMatch && currentPort) {
      map.set(deviceMatch[1].trim(), currentPort);
      currentPort = null;
    }
  }
  return map;
}

export async function detectMacHardwarePorts(): Promise<Map<string, string>> {
  if (process.platform !== "darwin") return new Map();
  for (const bin of ["networksetup", "/usr/sbin/networksetup"]) {
    try {
      const { stdout } = await execFileAsync(bin, ["-listallhardwareports"], {
        timeout: 2500,
        maxBuffer: 512 * 1024,
      });
      return parseMacHardwarePorts(stdout);
    } catch {
      // Try next candidate
    }
  }
  return new Map();
}

export function parseZeroTierNetworks(stdout: string): Set<string> {
  const ips = new Set<string>();
  const parsed = JSON.parse(stdout) as unknown;
  if (!Array.isArray(parsed)) return ips;
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const assigned = (item as { assignedAddresses?: unknown }).assignedAddresses;
    if (!Array.isArray(assigned)) continue;
    for (const raw of assigned) {
      if (typeof raw !== "string") continue;
      const addr = normalizeIp(raw.split("/")[0]);
      if (addr && parseIpv4Octets(addr)) {
        ips.add(addr);
      }
    }
  }
  return ips;
}

export async function detectZeroTierIps(): Promise<Set<string>> {
  const candidates =
    process.platform === "win32"
      ? [
          "zerotier-cli",
          path.join(
            process.env.ProgramData || "C:\\ProgramData",
            "ZeroTier",
            "One",
            "zerotier-cli.bat",
          ),
        ]
      : [
          "zerotier-cli",
          "/usr/local/bin/zerotier-cli",
          "/opt/homebrew/bin/zerotier-cli",
        ];

  for (const bin of candidates) {
    try {
      const isWinBat =
        process.platform === "win32" && bin.toLowerCase().endsWith(".bat");
      const { stdout } = isWinBat
        ? await execFileAsync(
            process.env.ComSpec || "cmd.exe",
            ["/d", "/s", "/c", bin, "listnetworks", "-j"],
            { timeout: 2000, maxBuffer: 512 * 1024, windowsHide: true },
          )
        : await execFileAsync(bin, ["listnetworks", "-j"], {
            timeout: 2000,
            maxBuffer: 512 * 1024,
            windowsHide: true,
          });
      if (stdout.trim().startsWith("[")) {
        return parseZeroTierNetworks(stdout);
      }
    } catch {
      // ZeroTier may be absent or unauthorized; ignore silently
    }
  }
  return new Set();
}

export function classifyBridgeInterface(
  ifaceName: string,
  ip: string,
  options?: {
    platform?: NodeJS.Platform;
    hardwarePorts?: Map<string, string>;
    tailscaleIp?: string | null;
    zeroTierIps?: Set<string>;
  },
): { source: BridgeAddressSource; label: string } {
  const normIp = normalizeIp(ip) || ip.trim();
  const name = ifaceName.trim();
  const platform = options?.platform ?? process.platform;
  const normalizedTsIp = normalizeIp(options?.tailscaleIp);

  if (normIp.startsWith("127.") || /^lo\d*$/i.test(name)) {
    return { source: "loopback", label: "本机" };
  }

  if (
    (normalizedTsIp !== null && normIp === normalizedTsIp) ||
    isTailscaleIp(normIp) ||
    /tailscale/i.test(name)
  ) {
    return { source: "tailscale", label: "Tailscale" };
  }

  if (options?.zeroTierIps?.has(normIp) || /^zt|zerotier|^feth/i.test(name)) {
    return { source: "zerotier", label: "ZeroTier" };
  }

  const hwPort = options?.hardwarePorts?.get(name);
  if (hwPort) {
    if (/wi-fi|wifi|airport|wlan|wireless/i.test(hwPort)) {
      return { source: "wifi", label: "Wi-Fi" };
    }
    if (
      /ethernet|lan|thunderbolt|usb.*(lan|eth)|ax88|realtek|belkin/i.test(
        hwPort,
      )
    ) {
      return { source: "lan", label: "LAN" };
    }
    if (/iphone|ipad|usb/i.test(hwPort)) {
      return { source: "lan", label: "USB 网络" };
    }
  }

  // Check virtual/bridge adapters before generic LAN patterns so names like
  // "vEthernet (WSL)" or "VMware Virtual Ethernet Adapter" stay classified as virtual.
  if (
    /^(bridge|vmenet|vmnet|docker|virbr|br-|veth)|vethernet|virtualbox|vmware|hyper-v|wsl/i.test(
      name,
    )
  ) {
    return { source: "other", label: "虚拟网络" };
  }
  if (/wireguard|^wg\d*$/i.test(name)) {
    return { source: "vpn", label: "WireGuard" };
  }
  if (/^(utun|tun|tap|ppp)|vpn|wintun|clash|mihomo/i.test(name)) {
    return { source: "vpn", label: "VPN" };
  }
  if (/wi-fi|wifi|wlan|wireless|^wl/i.test(name)) {
    return { source: "wifi", label: "Wi-Fi" };
  }
  if (/ethernet|以太网|本地连接|\blan\b|^(eth|enp|eno|ens|em)/i.test(name)) {
    return { source: "lan", label: "LAN" };
  }
  if (platform === "darwin") {
    if (name === "en0") {
      return { source: "wifi", label: "Wi-Fi" };
    }
    if (/^en\d+$/.test(name)) {
      return { source: "lan", label: "LAN" };
    }
  }
  return { source: "other", label: "其他" };
}

export function listBridgeAddresses(
  port: number,
  options?: {
    listen?: BridgeListenMode;
    interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
    platform?: NodeJS.Platform;
    hardwarePorts?: Map<string, string>;
    tailscaleIp?: string | null;
    zeroTierIps?: Set<string>;
  },
): BridgeAddressEntry[] {
  if (options?.listen === "127.0.0.1") {
    return [
      {
        address: `127.0.0.1:${port}`,
        ip: "127.0.0.1",
        interfaceName: "lo",
        source: "loopback",
        label: "本机",
      },
    ];
  }

  const interfaces = options?.interfaces ?? os.networkInterfaces();
  const byIp = new Map<string, BridgeAddressEntry>();

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (entry.internal) continue;
      const ip = normalizeIp(entry.address);
      if (!ip || !parseIpv4Octets(ip)) continue;
      if (isLinkLocalIpv4(ip) || isBenchmarkFakeIp(ip)) continue;

      const classified = classifyBridgeInterface(ifaceName, ip, options);
      const next: BridgeAddressEntry = {
        address: `${ip}:${port}`,
        ip,
        interfaceName: ifaceName,
        source: classified.source,
        label: classified.label,
      };
      const existing = byIp.get(ip);
      if (
        !existing ||
        SOURCE_PRIORITY[next.source] < SOURCE_PRIORITY[existing.source]
      ) {
        byIp.set(ip, next);
      }
    }
  }

  return [...byIp.values()].sort(
    (a, b) =>
      SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source] ||
      (a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0),
  );
}

export function listLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const found = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (entry.internal) continue;
      const addr = normalizeIp(entry.address);
      if (!addr || !parseIpv4Octets(addr)) continue;
      if (isLinkLocalIpv4(addr) || isTailscaleIp(addr)) continue;
      found.add(addr);
    }
  }
  return [...found].sort();
}

export function parseTailscaleStatus(
  stdout: string,
  listen: string,
  port: number,
): Omit<TailscaleStatus, "verified"> {
  const parsed = JSON.parse(stdout) as {
    BackendState?: unknown;
    TailscaleIPs?: unknown;
  };
  if (parsed?.BackendState !== "Running") {
    return { state: "offline", ip: null, address: null };
  }
  const ips = Array.isArray(parsed.TailscaleIPs) ? parsed.TailscaleIPs : [];
  const ipv4 = ips.find(
    (value): value is string => typeof value === "string" && isTailscaleIp(value),
  );
  if (!ipv4) {
    return { state: "offline", ip: null, address: null };
  }
  if (listen === "0.0.0.0" || listen === ipv4) {
    return { state: "ready", ip: ipv4, address: `${ipv4}:${port}` };
  }
  return { state: "listen", ip: ipv4, address: null };
}

export function tailscaleCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates = ["tailscale"];
  if (platform === "darwin") {
    candidates.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  } else if (platform === "win32") {
    candidates.push(
      path.join(
        env.ProgramFiles || "C:\\Program Files",
        "Tailscale",
        "tailscale.exe",
      ),
    );
  }
  return [...new Set(candidates)];
}

export async function detectTailscale(
  listen: string,
  port: number,
): Promise<Omit<TailscaleStatus, "verified">> {
  for (const bin of tailscaleCandidates()) {
    try {
      const { stdout } = await execFileAsync(bin, ["status", "--json"], {
        timeout: 4000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      return parseTailscaleStatus(stdout, listen, port);
    } catch (err: unknown) {
      const stdout =
        err && typeof err === "object" && "stdout" in err
          ? (err as { stdout?: unknown }).stdout
          : undefined;
      if (typeof stdout === "string" && stdout.trim()) {
        try {
          return parseTailscaleStatus(stdout, listen, port);
        } catch {
          // Try next candidate
        }
      }
    }
  }
  return { state: "unavailable", ip: null, address: null };
}
