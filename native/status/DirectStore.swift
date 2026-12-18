import SwiftUI

@MainActor
final class DirectStore: ObservableObject {
    @Published private(set) var items: [DirectItem] = []
    @Published private(set) var accounts: [QuotaAccount] = []
    private let defaults: UserDefaults
    private let storageKey = "directAccounts.v1"
    private var readings: [String: DirectQuota] = [:]
    private var errors: [String: String] = [:]
    private var retryAt: [String: Date] = [:]
    private var failures: [String: Int] = [:]
    private var flights: [String: Task<Void, Never>] = [:]
    private var generation: [String: UUID] = [:]

    nonisolated static func legacyHiddenIds(root: JSONObject) -> Set<String> {
        Set(root.directRows("accounts").filter { $0["islandHidden"] as? Bool == true }.map { "direct:" + $0.string("id") })
    }

    init(defaults: UserDefaults = .standard, legacyURL: URL = URL.applicationSupportDirectory.appending(path: "Cindy Status/settings.json")) {
        self.defaults = defaults
        if let data = defaults.data(forKey: storageKey) {
            items = (try? JSONDecoder().decode([DirectItem].self, from: data)) ?? []
        } else if let data = try? Data(contentsOf: legacyURL),
                  let legacy = try? JSONSerialization.jsonObject(with: data) as? JSONObject {
            items = DirectItem.migrate(legacy.directRows("accounts"))
            persist()
        }
        publish()
    }

    private func persist() {
        defaults.set(try? JSONEncoder().encode(items), forKey: storageKey)
    }

    private func publish() {
        var badges: [DirectProvider: Int] = [:]
        let counts = Dictionary(grouping: items.filter(\.enabled), by: \.provider).mapValues(\.count)
        accounts = items.map { item in
            let quota = readings[item.id]
            let error = item.requiresReentry ? DirectFailure.missing.message : errors[item.id]
            var badge: Int?
            if item.enabled, (counts[item.provider] ?? 0) > 1 {
                badges[item.provider, default: 0] += 1
                badge = badges[item.provider]
            }
            var row = QuotaAccount(id: item.id, key: item.key, provider: item.provider.id, name: item.name,
                                   user: item.name, plan: item.provider.name, windows: quota?.windows ?? [],
                                   balance: quota?.balance ?? "", readAt: quota?.readAt, stale: error != nil && quota != nil, badge: badge)
            row.note = quota?.note ?? ""
            row.error = item.enabled ? error : nil
            if !item.enabled { row.status = "paused" }
            else if flights[item.id] != nil { row.status = "refreshing" }
            else if error != nil { row.status = "error" }
            else if quota == nil { row.status = "idle" }
            return row
        }
    }

    private func invalidate(_ id: String) {
        flights.removeValue(forKey: id)?.cancel()
        generation[id] = nil
        readings[id] = nil
        retryAt[id] = nil
        errors[id] = nil
        failures[id] = nil
    }

    func cancelRefresh() {
        for task in flights.values { task.cancel() }
        flights.removeAll()
        generation.removeAll()
        publish()
    }

    func refresh() async {
        for item in items { start(item) }
        let pending = Array(flights.values)
        for task in pending { await task.value }
    }

    private func start(_ item: DirectItem) {
        let id = item.id
        guard item.enabled, !item.requiresReentry, flights[id] == nil,
              (retryAt[id] ?? .distantPast) <= Date() else { return }
        let stamp = UUID()
        generation[id] = stamp
        flights[id] = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let result: Result<DirectQuota, Error>
            do { result = .success(try await DirectReader.read(item)) }
            catch { result = .failure(error) }
            guard let self, !Task.isCancelled, generation[id] == stamp else { return }
            flights[id] = nil
            generation[id] = nil
            switch result {
            case .success(let value):
                readings[id] = value
                errors[id] = nil
                failures[id] = nil
                retryAt[id] = Date().addingTimeInterval(15)
            case .failure(let reason):
                let failure = reason as? DirectFailure
                let count = min(6, failures[id] ?? 0)
                errors[id] = failure?.message ?? "查询失败，请检查网络、登录状态和账号配置"
                failures[id] = count + 1
                retryAt[id] = Date().addingTimeInterval(failure?.retry ?? min(1800, 60 * pow(2, Double(count))))
            }
            publish()
        }
        publish()
    }

    func save(_ input: DirectItem, secret: String = "", clear: Bool = false) throws {
        var item = input
        let previous = items.first { $0.id == item.id }
        if let previous, previous.provider != item.provider { throw DirectFailure("请新建账号来更换供应商") }
        item.name = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if item.name.isEmpty { item.name = item.provider.name }
        item.accountID = item.accountID.trimmingCharacters(in: .whitespacesAndNewlines)
        item.credentialPath = NSString(string: item.credentialPath.trimmingCharacters(in: .whitespacesAndNewlines)).expandingTildeInPath
        item.cliPath = NSString(string: item.cliPath.trimmingCharacters(in: .whitespacesAndNewlines)).expandingTildeInPath
        guard item.name.count <= 128, item.accountID.count <= 256,
              [item.cliPath, item.credentialPath].allSatisfy({ $0.isEmpty || ($0.hasPrefix("/") && $0.count <= 1024) }),
              [item.name, item.accountID, item.cliPath, item.credentialPath].allSatisfy({ $0.rangeOfCharacter(from: .controlCharacters) == nil })
        else { throw DirectFailure("请检查名称、账号 ID 和本机绝对路径") }
        if !item.cliPath.isEmpty, let cli = item.provider.cli { _ = try DirectLocal.binary(cli, path: item.cliPath) }
        let token = secret.trimmingCharacters(in: .whitespacesAndNewlines)
        guard token.utf8.count <= 16384, token.rangeOfCharacter(from: .controlCharacters) == nil else { throw DirectFailure("凭证格式无效") }
        if !token.isEmpty {
            guard !item.provider.cliOnly else { throw DirectFailure("请使用 CLI 登录") }
            try DirectKeychain.set(item.key, secret: token)
            item.hasSecret = true
            item.requiresReentry = false
        } else if clear && item.provider.local {
            if item.hasSecret { try DirectKeychain.set(item.key, secret: "") }
            item.hasSecret = false
            item.requiresReentry = false
        } else if item.requiresReentry || (!item.provider.local && !item.hasSecret) {
            throw DirectFailure("请填写访问令牌或 API Key")
        }
        invalidate(item.id)
        if let index = items.firstIndex(where: { $0.id == item.id }) { items[index] = item }
        else { items.append(item) }
        persist()
        publish()
        start(item)
    }

    func setEnabled(_ item: DirectItem, enabled: Bool) {
        guard let i = items.firstIndex(where: { $0.id == item.id }) else { return }
        items[i].enabled = enabled
        if !enabled {
            flights.removeValue(forKey: item.id)?.cancel()
            generation[item.id] = nil
        } else { start(items[i]) }
        persist()
        publish()
    }

    func remove(_ item: DirectItem) throws {
        if item.hasSecret { try DirectKeychain.set(item.key, secret: "") }
        invalidate(item.id)
        items.removeAll { $0.id == item.id }
        persist()
        publish()
    }

    func contains(_ login: DirectLogin) -> Bool {
        items.contains { $0.provider == login.item.provider && $0.credentialPath == login.item.credentialPath && !$0.hasSecret && !$0.requiresReentry }
    }
}
