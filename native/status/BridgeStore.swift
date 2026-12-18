import SwiftUI
import CryptoKit
import Security

struct BridgeDevice: Identifiable, Codable {
    let id: String
    var name: String
    let tokenHash: String
    let createdAt: Double
    var lastSeenAt: Double?
    var lastIp: String?
    var viaTailscale: Bool?

    static func clean(_ value: String) -> String {
        let clean = value.components(separatedBy: .controlCharacters).joined().trimmingCharacters(in: .whitespacesAndNewlines)
        return String(clean.prefix(80))
    }
}

struct BridgeSettings: Codable {
    var enabled = false
    var listen = "0.0.0.0"
    var port: UInt16 = 8743
    var devices: [BridgeDevice] = []
}

struct BridgePairing {
    let code: String
    let expires: Date
    var attempts = 0
    var formatted: String { "\(code.prefix(4)) \(code.suffix(4))" }
}

@MainActor
final class BridgeStore: ObservableObject {
    @Published private(set) var settings = BridgeSettings()
    @Published private(set) var running = false
    @Published private(set) var verification = ""
    @Published private(set) var pairing: BridgePairing?
    @Published private(set) var addresses = [BridgeAddress]()
    @Published var issue = ""
    @Published var tailscale = ""
    var devices: [BridgeDevice] { settings.devices }
    var usage: (Bool, [String: String]) -> JSONObject = { _, _ in [:] }
    var refreshQuotas: () async -> Void = {}

    private var server: BridgeServer?
    private var expiry: Task<Void, Never>?
    private var persisted = Date.distantPast
    private let directory: URL
    private let legacy: URL?
    private var configURL: URL { directory.appendingPathComponent("settings.json") }

    init(directory: URL = URL.applicationSupportDirectory.appending(path: "Cindy Status Swift/bridge"),
         legacy: URL? = URL.applicationSupportDirectory.appending(path: "Cindy Status")) {
        self.directory = directory
        self.legacy = legacy
        do {
            if FileManager.default.fileExists(atPath: configURL.path) {
                settings = try JSONDecoder().decode(BridgeSettings.self, from: Data(contentsOf: configURL))
            } else if let url = legacy?.appendingPathComponent("settings.json"),
                      FileManager.default.fileExists(atPath: url.path) {
                let root = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? JSONObject
                if let old = root?["bridge"] as? JSONObject {
                    settings.enabled = old["enabled"] as? Bool ?? false
                    settings.listen = old.string("listen") == "127.0.0.1" ? "127.0.0.1" : "0.0.0.0"
                    if let port = old["port"] as? UInt16, port >= 1024 { settings.port = port }
                    for item in old["devices"] as? [JSONObject] ?? [] {
                        let json = try JSONSerialization.data(withJSONObject: item)
                        guard let device = try? JSONDecoder().decode(BridgeDevice.self, from: json),
                              !device.id.isEmpty, device.tokenHash.count == 64,
                              device.tokenHash.allSatisfy(\.isHexDigit) else { continue }
                        settings.devices.append(device)
                    }
                }
            }
            guard settings.port >= 1024, ["127.0.0.1", "0.0.0.0"].contains(settings.listen) else {
                throw BridgeError.malformed
            }
        } catch {
            settings = BridgeSettings()
            issue = "桥接配置读取失败，已停用服务。"
        }
    }

    private func persist(_ next: BridgeSettings) throws {
        try BridgeCrypto.write(JSONEncoder().encode(next), to: configURL)
        settings = next
        persisted = Date()
    }

    func start() {
        refreshAddresses()
        guard settings.enabled, server == nil else { return }
        do {
            let (identity, code) = try BridgeCrypto.identity(directory: directory, legacy: legacy)
            verification = code
            let listener = try BridgeServer(port: settings.port, loopback: settings.listen == "127.0.0.1", identity: identity)
            listener.onState = { [weak self] ready, error in
                self?.running = ready
                self?.issue = error
                if !ready { self?.cancelPairing(); self?.server = nil }
            }
            listener.handle = { [weak self] request, remote, local in
                guard let self, self.running else { return (503, ["error": "桥接已停止"]) }
                return await self.route(request, remote: remote, local: local)
            }
            server = listener
            listener.start()
        } catch {
            issue = "桥接服务启动失败：\(error.localizedDescription)"
        }
    }

    func stop() {
        cancelPairing()
        server?.stop()
        server = nil
        running = false
        CodexStore.shared.stop()
    }

    func save(enabled: Bool, localOnly: Bool, port: String) {
        guard let number = UInt16(port), number >= 1024 else { issue = "端口范围需在 1024–65535 之间"; return }
        var next = settings
        next.enabled = enabled
        next.listen = localOnly ? "127.0.0.1" : "0.0.0.0"
        next.port = number
        let restart = !enabled || settings.port != number || settings.listen != next.listen
        do { try persist(next) } catch { issue = "无法保存桥接配置"; return }
        issue = ""
        if restart { stop() }
        start()
    }

    func startPairing() {
        guard running else { return }
        cancelPairing()
        let code = String(format: "%08d", Int.random(in: 0..<100_000_000))
        pairing = BridgePairing(code: code, expires: Date().addingTimeInterval(180))
        expiry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(180)) } catch { return }
            self?.pairing = nil
        }
    }

    func cancelPairing() {
        expiry?.cancel()
        expiry = nil
        pairing = nil
    }

    func rename(_ id: String, to name: String) {
        guard let index = devices.firstIndex(where: { $0.id == id }) else { return }
        let newName = BridgeDevice.clean(name)
        guard !newName.isEmpty else { issue = "请输入设备名称"; return }
        var next = settings
        next.devices[index].name = newName
        do { try persist(next); issue = "" } catch { issue = "无法保存设备名称" }
    }

    func revoke(_ id: String) {
        var next = settings
        next.devices.removeAll { $0.id == id }
        do {
            try persist(next)
            ASRStore.shared.remove(id: id)
            issue = ""
        } catch { issue = "撤销失败，请检查配置目录写入权限" }
    }

    func refreshAddresses() {
        addresses = BridgeAddress.list(localOnly: settings.listen == "127.0.0.1", port: settings.port)
        tailscale = ""
    }

    func checkTailscale() {
        refreshAddresses()
        tailscale = "检测中…"
        Task {
            let result = await Task.detached { BridgeAddress.tailscaleIP() }.value
            if let ip = result {
                tailscale = ip.isEmpty ? "客户端未连接，请先登录 Tailscale。" :
                    settings.listen == "127.0.0.1" ? "已连接。请将监听范围改为局域网与 Tailscale。" :
                    "本机已连接 · \(ip):\(settings.port)"
            } else { tailscale = "无法读取 Tailscale 客户端状态。" }
        }
    }

    private func pair(_ body: JSONObject) throws -> JSONObject {
        guard var active = pairing, active.expires > Date(), active.attempts < 5 else {
            cancelPairing()
            throw BridgeError(status: 403, message: "配对码已失效，请在电脑端重新生成")
        }
        let text = body.string("code").filter { !$0.isWhitespace && $0 != "-" }
        guard BridgeCrypto.equal(text, active.code) else {
            active.attempts += 1
            if active.attempts >= 5 { cancelPairing() } else { pairing = active }
            throw BridgeError(status: 403, message: "配对码错误")
        }
        cancelPairing()
        let token = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let name = BridgeDevice.clean(body.string("name"))
        let device = BridgeDevice(id: UUID().uuidString.lowercased(), name: name.isEmpty ? "Cardputer Zero" : name,
                                  tokenHash: BridgeCrypto.hash(Data(token.utf8)), createdAt: Date().timeIntervalSince1970 * 1000)
        var next = settings
        next.devices.append(device)
        try persist(next)
        return ["token": token, "device_id": device.id, "name": device.name]
    }

    private func authenticate(_ header: String, remote: String, local: String) throws -> String {
        let invalid = BridgeError(status: 401, message: "设备未认证或配对已撤销，请重新配对")
        guard header.hasPrefix("Bearer "), header.count > 7 else { throw invalid }
        let digest = BridgeCrypto.hash(Data(header.dropFirst(7).utf8))
        var matched: Int?
        for i in devices.indices where BridgeCrypto.equal(digest, devices[i].tokenHash.lowercased()) { matched = i }
        guard let index = matched else { throw invalid }
        let viaTailscale = BridgeAddress.isTailscale(remote) || BridgeAddress.isTailscale(local)
        var next = settings
        let changed = devices[index].lastIp != remote || devices[index].viaTailscale != viaTailscale
        next.devices[index].lastSeenAt = Date().timeIntervalSince1970 * 1000
        next.devices[index].lastIp = remote
        next.devices[index].viaTailscale = viaTailscale
        if changed || Date().timeIntervalSince(persisted) >= 60 {
            try persist(next)
        } else if (next.devices[index].lastSeenAt ?? 0) - (devices[index].lastSeenAt ?? 0) >= 5000 {
            settings = next
        }
        return devices[index].id
    }

    private func route(_ request: BridgeRequest, remote: String, local: String) async -> (Int, JSONObject) {
        let method = request.method, path = request.path
        let missing: (Int, JSONObject) = (404, ["error": "接口不存在"])
        guard method == "GET" || method == "POST" else { return missing }
        do {
            if method == "GET", path == "/api/info" {
                return (200, ["app": "cindy-status", "protocol": 2, "verification_code": verification,
                              "capabilities": ["usage": true, "usageV2": true, "asr": true, "sessions": true]])
            }
            if method == "POST", path == "/api/pair" { return (200, try pair(request.body)) }
            let id = try authenticate(request.authorization, remote: remote, local: local)
            if method == "GET", path == "/api/config" {
                let asr: Any = ASRStore.shared.snapshot(id: id) as Any? ?? NSNull()
                return (200, ["asr": asr])
            }
            if method == "GET", path == "/api/usage" || path == "/api/v2/usage" {
                let accounts = usage(false, [:])["accounts"] as? [JSONObject] ?? []
                if request.query["refresh"] == "1" || (!accounts.isEmpty && accounts.allSatisfy({ $0.string("status") == "idle" })) {
                    await refreshQuotas()
                }
                guard devices.contains(where: { $0.id == id }) else { return (401, ["error": "配对已撤销"]) }
                return (200, usage(path == "/api/usage", request.query))
            }
            if ["/api/projects", "/api/sessions", "/api/history", "/api/tasks"].contains(path)
                || path.range(of: #"^/api/tasks/[0-9a-f-]{36}(/(stop|approve))?$"#, options: .regularExpression) != nil {
                return await CodexStore.shared.handle(method: method, path: path, query: request.query,
                                                      body: request.body, deviceID: id)
            }
            return missing
        } catch let error as BridgeError {
            return (error.status, ["error": error.message])
        } catch { return (500, ["error": "服务内部错误"]) }
    }
}
