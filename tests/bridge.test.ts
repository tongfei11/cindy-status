import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  X509Certificate,
  createHash,
  createPrivateKey,
} from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ensureBridgeCertificate,
  formatVerificationCode,
  generateSelfSignedCert,
} from "../src/bridge/tls.js";
import {
  classifyBridgeInterface,
  isBenchmarkFakeIp,
  isTailscaleIp,
  listBridgeAddresses,
  listLanIpv4,
  parseMacHardwarePorts,
  parseTailscaleStatus,
  parseZeroTierNetworks,
} from "../src/bridge/network.js";
import { buildLegacyUsage, buildUsageV2 } from "../src/bridge/quotaAdapter.js";
import { BridgeService } from "../src/bridge/server.js";
import { validateBridgeConfig } from "../src/bridge/types.js";
import type { Account, Reading } from "../src/service.js";

const execFileAsync = promisify(execFile);

function requestHttps(
  port: number,
  pathname: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  json: any;
  headers: Record<string, string | string[] | undefined>;
  peerFingerprint: string;
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path: pathname,
        method: options.method || "GET",
        rejectUnauthorized: false,
        headers: options.headers,
      },
      (res) => {
        const sock = res.socket as import("node:tls").TLSSocket;
        const peer = sock.getPeerCertificate(false);
        const peerFingerprint = peer?.raw
          ? createHash("sha256").update(peer.raw).digest("hex")
          : "";
        const chunks: Buffer[] = [];
        res.on("data", (c) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode || 0,
            json: text ? JSON.parse(text) : null,
            headers: res.headers,
            peerFingerprint,
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test("generates valid P-256 self-signed cert and persists stable fingerprint", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cindy-bridge-tls-"));
  try {
    const generated = generateSelfSignedCert();
    const x509 = new X509Certificate(generated.certPem);
    assert.equal(x509.checkPrivateKey(createPrivateKey(generated.keyPem)), true);
    assert.match(generated.fingerprint, /^[0-9a-f]{64}$/);
    assert.match(
      formatVerificationCode(generated.fingerprint),
      /^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/,
    );

    const first = await ensureBridgeCertificate(dir);
    const second = await ensureBridgeCertificate(dir);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(second.certPem, first.certPem);

    await writeFile(path.join(dir, "server.pem"), "corrupted");
    const regenerated = await ensureBridgeCertificate(dir);
    assert.notEqual(regenerated.fingerprint, first.fingerprint);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("network helpers classify Tailscale, LAN IPv4, and status JSON", () => {
  assert.equal(isTailscaleIp("100.64.0.1"), true);
  assert.equal(isTailscaleIp("::ffff:100.100.42.9"), true);
  assert.equal(isTailscaleIp("100.127.255.254"), true);
  assert.equal(isTailscaleIp("100.128.0.1"), false);
  assert.equal(isTailscaleIp("192.168.1.20"), false);

  const lan = listLanIpv4({
    lo0: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
    en0: [
      {
        address: "192.168.2.50",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:01",
        internal: false,
        cidr: "192.168.2.50/24",
      },
      {
        address: "169.254.1.2",
        netmask: "255.255.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:01",
        internal: false,
        cidr: "169.254.1.2/16",
      },
    ],
    utun4: [
      {
        address: "100.88.1.2",
        netmask: "255.192.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:02",
        internal: false,
        cidr: "100.88.1.2/10",
      },
    ],
  });
  assert.deepEqual(lan, ["192.168.2.50"]);

  assert.deepEqual(
    parseTailscaleStatus(
      JSON.stringify({
        BackendState: "Running",
        TailscaleIPs: ["100.90.1.5", "fd7a:115c:a1e0::1"],
      }),
      "0.0.0.0",
      8743,
    ),
    { state: "ready", ip: "100.90.1.5", address: "100.90.1.5:8743" },
  );
  assert.deepEqual(
    parseTailscaleStatus(
      JSON.stringify({
        BackendState: "Running",
        TailscaleIPs: ["100.90.1.5"],
      }),
      "127.0.0.1",
      8743,
    ),
    { state: "listen", ip: "100.90.1.5", address: null },
  );
  assert.deepEqual(
    parseTailscaleStatus(
      JSON.stringify({ BackendState: "Stopped", TailscaleIPs: [] }),
      "0.0.0.0",
      8743,
    ),
    { state: "offline", ip: null, address: null },
  );
});

test("quota adapter maps ms->sec timestamps, Codex priority, fallback, and redaction", () => {
  const accounts: Account[] = [
    {
      id: "codex-1",
      provider: "codex",
      name: "Codex · .codex",
      enabled: true,
      credentialPath: "/Users/secret/.codex/auth.json",
      encryptedSecret: "enc-secret",
    },
    {
      id: "ds-1",
      provider: "deepseek",
      name: "DeepSeek",
      enabled: true,
      encryptedSecret: "enc-ds",
    },
    {
      id: "kimi-disabled",
      provider: "kimi",
      name: "Kimi Disabled",
      enabled: false,
    },
  ];
  const readings = new Map<string, Reading>([
    [
      "codex-1",
      {
        status: "ready",
        updatedAt: 1_700_000_123_456,
        quota: {
          windows: [
            { label: "主窗口", remaining: 88.44, resetsAt: 1_700_010_000_000 },
            { label: "周窗口", remaining: 42, resetsAt: 1_700_500_000_000 },
          ],
        },
      },
    ],
    [
      "ds-1",
      {
        status: "error",
        updatedAt: 1_700_000_000_000,
        error: "网络超时",
        quota: {
          windows: [],
          balance: "18.50 CNY",
          note: "余额可用",
        },
      },
    ],
  ]);

  const legacy = buildLegacyUsage(accounts, readings, {}, 1_700_000_200_000);
  assert.equal(legacy.fetched_at, 1_700_000_123);
  assert.deepEqual(legacy.windows, [
    { label: "5小时", remaining: 88.4, resets_at: 1_700_010_000 },
    { label: "7天", remaining: 42, resets_at: 1_700_500_000 },
  ]);
  assert.equal(legacy.accounts.length, 2);
  const serialized = JSON.stringify(legacy);
  assert.equal(serialized.includes("enc-secret"), false);
  assert.equal(serialized.includes("/Users/secret"), false);

  const v2 = buildUsageV2(accounts, readings, 1_700_000_200_000);
  assert.equal(v2.schema_version, 2);
  assert.equal(v2.accounts[1].stale, true);
  assert.equal(v2.accounts[1].balance, "18.50 CNY");
  assert.equal(v2.accounts[1].error, "网络超时");

  // Fallback when no enabled Codex account exists
  const nonCodexAccounts: Account[] = [
    {
      id: "claude-1",
      provider: "claude",
      name: "Claude · work",
      enabled: true,
    },
  ];
  const nonCodexReadings = new Map<string, Reading>([
    [
      "claude-1",
      {
        status: "ready",
        updatedAt: 1_700_000_050_000,
        quota: {
          windows: [
            { label: "5 小时", remaining: 75, resetsAt: 1_700_005_000_000 },
          ],
        },
      },
    ],
  ]);
  const fallback = buildLegacyUsage(nonCodexAccounts, nonCodexReadings);
  assert.deepEqual(fallback.windows, [
    { label: "Claude · work · 5小时", remaining: 75, resets_at: 1_700_005_000 },
  ]);
});

test("BridgeService HTTPS lifecycle, pairing lockout, quota endpoints, and revocation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cindy-bridge-srv-"));
  let refreshCalls = 0;
  let persistedCount = 0;
  const accounts: Account[] = [
    { id: "c1", provider: "codex", name: "Codex", enabled: true },
  ];
  const readings = new Map<string, Reading>();

  const bridge = new BridgeService({
    certDir: dir,
    allowEphemeralPort: true,
    config: validateBridgeConfig(
      { enabled: true, listen: "127.0.0.1", port: 0, devices: [] },
      { allowEphemeralPort: true },
    ),
    getAccounts: () => ({ accounts, readings }),
    refreshQuotas: async (force) => {
      refreshCalls += force ? 10 : 1;
      readings.set("c1", {
        status: "ready",
        updatedAt: 1_700_000_100_000,
        quota: {
          windows: [
            { label: "主窗口", remaining: 91, resetsAt: 1_700_020_000_000 },
          ],
        },
      });
    },
    onPersist: () => {
      persistedCount++;
    },
    onChange: () => {},
  });

  try {
    await bridge.start();
    assert.equal(bridge.isRunning, true);
    const port = bridge.boundPort!;
    assert.ok(port > 0);

    // /api/info is public and reports TLS fingerprint match
    const info = await requestHttps(port, "/api/info");
    assert.equal(info.status, 200);
    assert.equal(info.json.app, "cindy-status");
    assert.equal(info.json.capabilities.usage, true);
    assert.equal(info.json.capabilities.sessions, false);
    assert.equal(info.peerFingerprint, bridge.fingerprint);
    assert.equal(info.headers["x-content-type-options"], "nosniff");

    // Unauthenticated access rejected
    const unauth = await requestHttps(port, "/api/usage");
    assert.equal(unauth.status, 401);

    // Lockout after 5 failed pairing attempts
    const firstPair = bridge.startPairing();
    for (let i = 0; i < 5; i++) {
      const bad = await requestHttps(port, "/api/pair", {
        method: "POST",
        body: JSON.stringify({ code: "00000000", name: "Bad" }),
      });
      assert.equal(bad.status, 403);
    }
    const locked = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: firstPair.code, name: "Zero" }),
    });
    assert.equal(locked.status, 403);

    // Valid pairing with spaces in code; single-use; stores hash only
    const secondPair = bridge.startPairing();
    const okPair = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({
        code: `${secondPair.code.slice(0, 4)} ${secondPair.code.slice(4)}`,
        name: "My Zero",
      }),
    });
    assert.equal(okPair.status, 200);
    const token = okPair.json.token as string;
    assert.ok(token.length >= 32);
    assert.equal(persistedCount >= 1, true);
    assert.equal(bridge.config.devices.length, 1);
    assert.equal(bridge.config.devices[0].tokenHash.includes(token), false);

    // Replay same pairing code fails
    const replay = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: secondPair.code, name: "Replay" }),
    });
    assert.equal(replay.status, 403);

    // Authenticated requests trigger initial fetch when readings are empty
    const authHeaders = { Authorization: `Bearer ${token}` };
    const usage = await requestHttps(port, "/api/usage", {
      headers: authHeaders,
    });
    assert.equal(usage.status, 200);
    assert.equal(refreshCalls, 1);
    assert.equal(usage.json.windows[0].label, "5小时");
    assert.equal(usage.json.windows[0].remaining, 91);
    assert.equal(usage.json.windows[0].resets_at, 1_700_020_000);

    // ?refresh=1 forces refresh
    const usageForced = await requestHttps(port, "/api/usage?refresh=1", {
      headers: authHeaders,
    });
    assert.equal(usageForced.status, 200);
    assert.equal(refreshCalls, 11);

    const v2 = await requestHttps(port, "/api/v2/usage", {
      headers: authHeaders,
    });
    assert.equal(v2.status, 200);
    assert.equal(v2.json.schema_version, 2);

    const cfg = await requestHttps(port, "/api/config", {
      headers: authHeaders,
    });
    assert.deepEqual(cfg.json, { asr: null });

    const proj = await requestHttps(port, "/api/projects", {
      headers: authHeaders,
    });
    assert.equal(proj.status, 200);
    assert.deepEqual(proj.json.projects, []);

    const sess = await requestHttps(port, "/api/sessions?project=x", {
      headers: authHeaders,
    });
    assert.equal(sess.status, 501);

    // Oversized body rejected
    const huge = await requestHttps(port, "/api/pair", {
      method: "POST",
      body: JSON.stringify({ code: "12345678", pad: "a".repeat(70_000) }),
    });
    assert.equal(huge.status, 413);

    // Rename and revoke device
    await bridge.renameDevice(okPair.json.device_id, "Desk Zero");
    assert.equal(bridge.config.devices[0].name, "Desk Zero");

    await bridge.revokeDevice(okPair.json.device_id);
    const afterRevoke = await requestHttps(port, "/api/usage", {
      headers: authHeaders,
    });
    assert.equal(afterRevoke.status, 401);

    // Verify Python ssl + http.client compatibility (matches ZeroAgent/device.py)
    const pyPair = bridge.startPairing();
    const pyScript = `
import hashlib, http.client, json, ssl, sys
port, code, expected_fp = int(sys.argv[1]), sys.argv[2], sys.argv[3]
ctx = ssl._create_unverified_context()
conn = http.client.HTTPSConnection("127.0.0.1", port, context=ctx, timeout=5)
conn.connect()
fp = hashlib.sha256(conn.sock.getpeercert(binary_form=True)).hexdigest()
assert fp == expected_fp, (fp, expected_fp)
conn.request("POST", "/api/pair", json.dumps({"code": code, "name": "PyZero"}), {"Content-Type": "application/json"})
res = conn.getresponse()
assert res.status == 200, res.status
token = json.loads(res.read())["token"]
conn.request("GET", "/api/usage", None, {"Authorization": "Bearer " + token})
u_res = conn.getresponse()
assert u_res.status == 200, u_res.status
data = json.loads(u_res.read())
print(json.dumps({"fp": fp, "remaining": data["windows"][0]["remaining"]}))
conn.close()
`;
    const { stdout } = await execFileAsync(
      "python3",
      ["-c", pyScript, String(port), pyPair.code, bridge.fingerprint],
      { timeout: 10_000 },
    );
    const pyOut = JSON.parse(stdout.trim());
    assert.equal(pyOut.fp, bridge.fingerprint);
    assert.equal(pyOut.remaining, 91);

    const state = bridge.publicState();
    assert.deepEqual(state.lanAddresses, [`127.0.0.1:${port}`]);
    assert.deepEqual(state.addresses, [
      {
        address: `127.0.0.1:${port}`,
        ip: "127.0.0.1",
        interfaceName: "lo",
        source: "loopback",
        label: "本机",
      },
    ]);
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("isBenchmarkFakeIp, parseMacHardwarePorts, and parseZeroTierNetworks parse real host formats", () => {
  assert.equal(isBenchmarkFakeIp("198.18.0.1"), true);
  assert.equal(isBenchmarkFakeIp("198.19.255.254"), true);
  assert.equal(isBenchmarkFakeIp("::ffff:198.19.0.1"), true);
  assert.equal(isBenchmarkFakeIp("198.17.255.255"), false);
  assert.equal(isBenchmarkFakeIp("198.20.0.1"), false);
  assert.equal(isBenchmarkFakeIp("192.168.1.10"), false);

  const macStdout = `
Hardware Port: Ethernet Adapter (en3)
Device: en3
Ethernet Address: d2:9b:0c:d6:a6:fb

Hardware Port: USB 10/100/1G/2.5G LAN
Device: en5
Ethernet Address: 00:e0:4c:68:04:06

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 36:60:39:ec:42:c0

Hardware Port: Wi-Fi
Device: en0
Ethernet Address: 1c:57:dc:2b:4e:51

Hardware Port: iPhone USB
Device: en7
Ethernet Address: aa:bb:cc:dd:ee:ff

VLAN Configurations
===================
`;
  const ports = parseMacHardwarePorts(macStdout);
  assert.equal(ports.get("en0"), "Wi-Fi");
  assert.equal(ports.get("en3"), "Ethernet Adapter (en3)");
  assert.equal(ports.get("en5"), "USB 10/100/1G/2.5G LAN");
  assert.equal(ports.get("bridge0"), "Thunderbolt Bridge");
  assert.equal(ports.get("en7"), "iPhone USB");

  const ztIps = parseZeroTierNetworks(
    JSON.stringify([
      {
        nwid: "885033839077e580",
        portDeviceName: "feth4963",
        assignedAddresses: ["172.27.100.86/16", "fd88::1/64"],
      },
      {
        nwid: "other",
        assignedAddresses: ["10.147.20.5/24"],
      },
    ]),
  );
  assert.deepEqual([...ztIps].sort(), ["10.147.20.5", "172.27.100.86"]);
});

test("classifyBridgeInterface handles macOS, Windows, and Linux interfaces accurately", () => {
  const macPorts = new Map<string, string>([
    ["en0", "Wi-Fi"],
    ["en5", "USB 10/100/1G/2.5G LAN"],
    ["en7", "iPhone USB"],
  ]);
  const zt = new Set(["172.27.100.86", "10.147.17.9"]);

  // Loopback
  assert.deepEqual(classifyBridgeInterface("lo0", "127.0.0.1"), {
    source: "loopback",
    label: "本机",
  });
  assert.deepEqual(classifyBridgeInterface("lo", "10.0.0.1"), {
    source: "loopback",
    label: "本机",
  });

  // Tailscale (by CGNAT, explicit IP, or interface name)
  assert.deepEqual(classifyBridgeInterface("utun4", "100.88.1.2"), {
    source: "tailscale",
    label: "Tailscale",
  });
  assert.deepEqual(
    classifyBridgeInterface("utun5", "10.200.1.2", { tailscaleIp: "10.200.1.2" }),
    { source: "tailscale", label: "Tailscale" },
  );
  assert.deepEqual(
    classifyBridgeInterface("Tailscale", "10.200.1.3", { platform: "win32" }),
    { source: "tailscale", label: "Tailscale" },
  );

  // ZeroTier (by assigned IPs or interface name)
  assert.deepEqual(
    classifyBridgeInterface("feth4963", "172.27.100.86", { zeroTierIps: zt }),
    { source: "zerotier", label: "ZeroTier" },
  );
  assert.deepEqual(
    classifyBridgeInterface("utun8", "10.147.17.9", { zeroTierIps: zt }),
    { source: "zerotier", label: "ZeroTier" },
  );
  assert.deepEqual(
    classifyBridgeInterface("zt3j2abc", "172.30.1.2", { platform: "linux" }),
    { source: "zerotier", label: "ZeroTier" },
  );
  assert.deepEqual(
    classifyBridgeInterface("ZeroTier One [885033839077e580]", "172.27.1.2", {
      platform: "win32",
    }),
    { source: "zerotier", label: "ZeroTier" },
  );

  // macOS hardwarePorts + fallback
  assert.deepEqual(
    classifyBridgeInterface("en0", "192.168.25.46", {
      platform: "darwin",
      hardwarePorts: macPorts,
    }),
    { source: "wifi", label: "Wi-Fi" },
  );
  assert.deepEqual(
    classifyBridgeInterface("en5", "192.168.22.21", {
      platform: "darwin",
      hardwarePorts: macPorts,
    }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("en7", "172.20.10.2", {
      platform: "darwin",
      hardwarePorts: macPorts,
    }),
    { source: "lan", label: "USB 网络" },
  );
  assert.deepEqual(
    classifyBridgeInterface("en0", "192.168.1.10", { platform: "darwin" }),
    { source: "wifi", label: "Wi-Fi" },
  );
  assert.deepEqual(
    classifyBridgeInterface("en6", "192.168.1.11", { platform: "darwin" }),
    { source: "lan", label: "LAN" },
  );

  // Windows adapters
  assert.deepEqual(
    classifyBridgeInterface("WLAN", "192.168.1.20", { platform: "win32" }),
    { source: "wifi", label: "Wi-Fi" },
  );
  assert.deepEqual(
    classifyBridgeInterface("Wi-Fi", "192.168.1.21", { platform: "win32" }),
    { source: "wifi", label: "Wi-Fi" },
  );
  assert.deepEqual(
    classifyBridgeInterface("Ethernet", "192.168.1.22", { platform: "win32" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("以太网", "192.168.1.23", { platform: "win32" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("本地连接", "192.168.1.24", { platform: "win32" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("vEthernet (WSL)", "172.24.0.1", {
      platform: "win32",
    }),
    { source: "other", label: "虚拟网络" },
  );
  assert.deepEqual(
    classifyBridgeInterface("VirtualBox Host-Only Ethernet Adapter", "192.168.56.1", {
      platform: "win32",
    }),
    { source: "other", label: "虚拟网络" },
  );
  assert.deepEqual(
    classifyBridgeInterface("VMware Virtual Ethernet Adapter for VMnet8", "192.168.80.1", {
      platform: "win32",
    }),
    { source: "other", label: "虚拟网络" },
  );
  assert.deepEqual(
    classifyBridgeInterface("WireGuard Tunnel", "10.8.0.2", {
      platform: "win32",
    }),
    { source: "vpn", label: "WireGuard" },
  );
  assert.deepEqual(
    classifyBridgeInterface("OpenVPN Wintun", "10.9.0.2", {
      platform: "win32",
    }),
    { source: "vpn", label: "VPN" },
  );

  // Linux adapters
  assert.deepEqual(
    classifyBridgeInterface("wlp3s0", "192.168.1.30", { platform: "linux" }),
    { source: "wifi", label: "Wi-Fi" },
  );
  assert.deepEqual(
    classifyBridgeInterface("wlan0", "192.168.1.31", { platform: "linux" }),
    { source: "wifi", label: "Wi-Fi" },
  );
  assert.deepEqual(
    classifyBridgeInterface("enp0s3", "192.168.1.32", { platform: "linux" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("eno1", "192.168.1.33", { platform: "linux" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("ens33", "192.168.1.34", { platform: "linux" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("eth0", "192.168.1.35", { platform: "linux" }),
    { source: "lan", label: "LAN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("wg0", "10.66.0.2", { platform: "linux" }),
    { source: "vpn", label: "WireGuard" },
  );
  assert.deepEqual(
    classifyBridgeInterface("tun0", "10.88.0.2", { platform: "linux" }),
    { source: "vpn", label: "VPN" },
  );
  assert.deepEqual(
    classifyBridgeInterface("docker0", "172.17.0.1", { platform: "linux" }),
    { source: "other", label: "虚拟网络" },
  );
  assert.deepEqual(
    classifyBridgeInterface("br-1234", "172.18.0.1", { platform: "linux" }),
    { source: "other", label: "虚拟网络" },
  );
  assert.deepEqual(
    classifyBridgeInterface("foo0", "192.0.2.5", { platform: "linux" }),
    { source: "other", label: "其他" },
  );
});

test("listBridgeAddresses filters Fake-IP/link-local, deduplicates, and sorts by source priority", () => {
  const mk = (address: string, internal = false): os.NetworkInterfaceInfo => ({
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:01",
    internal,
    cidr: `${address}/24`,
  });

  // Loopback listen mode returns only 127.0.0.1
  assert.deepEqual(
    listBridgeAddresses(8743, {
      listen: "127.0.0.1",
      interfaces: { en0: [mk("192.168.25.46")] },
    }),
    [
      {
        address: "127.0.0.1:8743",
        ip: "127.0.0.1",
        interfaceName: "lo",
        source: "loopback",
        label: "本机",
      },
    ],
  );

  const hardwarePorts = new Map<string, string>([
    ["en0", "Wi-Fi"],
    ["en5", "USB 10/100/1G/2.5G LAN"],
  ]);
  const zeroTierIps = new Set(["172.27.100.86"]);

  const addresses = listBridgeAddresses(8743, {
    listen: "0.0.0.0",
    platform: "darwin",
    hardwarePorts,
    zeroTierIps,
    interfaces: {
      lo0: [mk("127.0.0.1", true)],
      utun29: [mk("198.19.0.1")],
      utun30: [mk("198.18.0.2")],
      en1: [mk("169.254.12.34")],
      foo0: [mk("192.0.2.10")],
      utun2: [mk("10.8.0.5")],
      feth4963: [mk("172.27.100.86")],
      utun4: [mk("100.90.1.5")],
      en5: [mk("192.168.22.21")],
      en0: [mk("192.168.25.46"), mk("192.168.25.46")],
    },
  });

  assert.deepEqual(
    addresses.map((a) => ({
      address: a.address,
      interfaceName: a.interfaceName,
      source: a.source,
      label: a.label,
    })),
    [
      {
        address: "192.168.25.46:8743",
        interfaceName: "en0",
        source: "wifi",
        label: "Wi-Fi",
      },
      {
        address: "192.168.22.21:8743",
        interfaceName: "en5",
        source: "lan",
        label: "LAN",
      },
      {
        address: "100.90.1.5:8743",
        interfaceName: "utun4",
        source: "tailscale",
        label: "Tailscale",
      },
      {
        address: "172.27.100.86:8743",
        interfaceName: "feth4963",
        source: "zerotier",
        label: "ZeroTier",
      },
      {
        address: "10.8.0.5:8743",
        interfaceName: "utun2",
        source: "vpn",
        label: "VPN",
      },
      {
        address: "192.0.2.10:8743",
        interfaceName: "foo0",
        source: "other",
        label: "其他",
      },
    ],
  );
});
