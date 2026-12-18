import SwiftUI
import Security

struct ASRConfig: Codable {
    static let models = [
        ("qwen-audio-3.1-asr-flash", "短录音"),
        ("qwen-audio-3.1-asr-flash-streaming", "实时流式"),
        ("qwen-audio-3.1-asr-flash-message", "实时语音消息")
    ]
    var region = "beijing"
    var workspace = ""
    var model = models[0].0
    var masked = ""

    func endpoint() throws -> String {
        guard Self.models.contains(where: { $0.0 == model }), ["beijing", "singapore"].contains(region)
        else { throw ASRError("请选择有效的地域和模型") }
        guard workspace.isEmpty || workspace.range(of: #"^ws-[a-zA-Z0-9-]{1,64}$"#, options: .regularExpression) != nil
        else { throw ASRError("业务空间 ID 格式错误") }
        let china = region == "beijing"
        let host = workspace.isEmpty
            ? (china ? "dashscope.aliyuncs.com" : "dashscope-intl.aliyuncs.com")
            : workspace + (china ? ".cn-beijing" : ".ap-southeast-1") + ".maas.aliyuncs.com"
        return model == Self.models[0].0
            ? "https://\(host)/api/v1/services/aigc/multimodal-generation/generation"
            : "wss://\(host)/api-ws/v1/inference"
    }
}

private struct ASRError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

// Each device owns a snapshot. Editing global settings never rotates a paired device's key implicitly.
private enum ASRKeychain {
    static func query(_ id: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "app.cindystatus.swift.asr",
         kSecAttrAccount as String: id]
    }

    static func write(_ data: Data, id: String) throws {
        var query = query(id)
        let value = [kSecValueData as String: data]
        var status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            query[kSecValueData as String] = data
            status = SecItemAdd(query as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw ASRError("无法写入系统钥匙串，请检查访问权限") }
    }

    static func read(_ id: String) throws -> Data {
        var query = query(id)
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess, let data = value as? Data
        else { throw ASRError("未能读取百炼 API Key，请重新输入") }
        return data
    }
}

@MainActor final class ASRStore: ObservableObject {
    static let shared = ASRStore()
    @Published private(set) var config = ASRConfig()
    @Published private(set) var synced: [String: String] = [:]
    private let defaults = UserDefaults.standard
    private(set) var needsMigration = false
    var configured: Bool { !config.masked.isEmpty }

    private init() {
        synced = defaults.dictionary(forKey: "asr.snapshots") as? [String: String] ?? [:]
        if let data = defaults.data(forKey: "asr.settings"),
           let saved = try? JSONDecoder().decode(ASRConfig.self, from: data) {
            config = saved
        } else if let old = CodexStore.legacy["asr"] as? JSONObject {
            needsMigration = true
            let previous = ASRConfig(region: old.string("region"), workspace: old.string("workspace"), model: old.string("model"))
            if (try? previous.endpoint()) != nil { config = previous }
        }
    }

    func save(_ draft: ASRConfig, key: String) throws {
        var next = draft
        next.workspace = draft.workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        _ = try next.endpoint()
        let typed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty {
            guard typed.range(of: #"^[!-~]{8,512}$"#, options: .regularExpression) != nil else {
                throw ASRError("请输入有效的百炼 API Key")
            }
            try ASRKeychain.write(Data(typed.utf8), id: "global")
            next.masked = "••••••••" + typed.suffix(4)
        } else {
            guard configured else { throw ASRError("请先输入百炼 API Key") }
            _ = try ASRKeychain.read("global")
            next.masked = config.masked
        }
        defaults.set(try JSONEncoder().encode(next), forKey: "asr.settings")
        needsMigration = false
        config = next
    }

    func sync(id: String) throws {
        guard configured, !id.isEmpty else { throw ASRError("请先保存 ASR 设置并选择已配对设备") }
        let key = try ASRKeychain.read("global")
        let record = ["key": String(decoding: key, as: UTF8.self), "url": try config.endpoint(), "model": config.model]
        try ASRKeychain.write(JSONEncoder().encode(record), id: "device:" + id)
        synced[id] = config.model
        defaults.set(synced, forKey: "asr.snapshots")
    }

    func model(id: String) -> String? { synced[id] }

    func remove(id: String) {
        synced.removeValue(forKey: id)
        defaults.set(synced, forKey: "asr.snapshots")
        SecItemDelete(ASRKeychain.query("device:" + id) as CFDictionary)
    }

    func snapshot(id: String) -> JSONObject? {
        guard synced[id] != nil, let data = try? ASRKeychain.read("device:" + id) else { return nil }
        return try? JSONDecoder().decode([String: String].self, from: data)
    }
}

struct ASRView: View {
    @ObservedObject var bridge: BridgeStore
    @ObservedObject private var store = ASRStore.shared
    @State private var draft = ASRConfig()
    @State private var key = ""
    @State private var message = ""
    @State private var selected: String?

    var body: some View {
        Form {
            Section("百炼语音识别") {
                if store.needsMigration {
                    Text("已读取旧版语音设置。请重新输入百炼 API Key，保存后向原有设备重新同步。")
                        .foregroundStyle(.orange)
                }
                Picker("地域", selection: $draft.region) {
                    Text("北京").tag("beijing")
                    Text("新加坡").tag("singapore")
                }
                TextField("业务空间 ID", text: $draft.workspace, prompt: Text("选填 · ws-…"))
                SecureField("API Key", text: $key, prompt: Text(store.configured ? "留空沿用 " + store.config.masked : "请输入百炼 API Key"))
                Picker("语音模型", selection: $draft.model) {
                    ForEach(ASRConfig.models, id: \.0) { model in
                        Text(model.1).tag(model.0)
                    }
                }
                Text(draft.model).font(.caption).textSelection(.enabled)
                Text("使用标准百炼 API Key。暂不支持 Token Plan 和异步文件转写。密钥保存在本机钥匙串。")
                    .foregroundStyle(.secondary).font(.caption)
                Button("保存设置") {
                    do {
                        try store.save(draft, key: key)
                        draft = store.config
                        key = ""
                        message = "已保存，请按需同步到设备。"
                    } catch { message = error.localizedDescription }
                }
                if !message.isEmpty { Text(message).font(.callout) }
            }
            Section("同步到已配对设备") {
                if bridge.devices.isEmpty { Text("请先在设备桥接中配对设备。").foregroundStyle(.secondary) }
                ForEach(bridge.devices, id: \.id) { device in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(device.name)
                            Text(store.model(id: device.id) ?? "未同步").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("同步 ASR") { selected = device.id }.disabled(!store.configured)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .onAppear { draft = store.config }
        .confirmationDialog("允许该设备读取当前已保存的百炼密钥及语音模型？",
                            isPresented: Binding(get: { selected != nil }, set: { if !$0 { selected = nil } }),
                            titleVisibility: .visible, presenting: selected) { id in
            Button("同步") {
                guard bridge.devices.contains(where: { $0.id == id }) else { return }
                do { try store.sync(id: id); message = "已同步设备配置。" }
                catch { message = error.localizedDescription }
            }
            Button("取消", role: .cancel) {}
        }
    }
}
