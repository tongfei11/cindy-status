import Foundation
import Security

enum DirectKeychain {
    private static func query(_ id: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "app.cindystatus.swift.accounts",
         kSecAttrAccount as String: id]
    }

    static func read(_ id: String) throws -> String {
        var request = query(id)
        request[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &value) == errSecSuccess,
              let data = value as? Data, let text = String(data: data, encoding: .utf8), !text.isEmpty else {
            throw DirectFailure.storage
        }
        return text
    }

    static func set(_ id: String, secret: String) throws {
        let request = query(id)
        if secret.isEmpty {
            let status = SecItemDelete(request as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw DirectFailure.storage }
            return
        }
        let updates = [kSecValueData as String: Data(secret.utf8)]
        var status = SecItemUpdate(request as CFDictionary, updates as CFDictionary)
        if status == errSecItemNotFound {
            var item = request
            item[kSecValueData as String] = Data(secret.utf8)
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw DirectFailure.storage }
    }
}

struct DirectItem: Identifiable, Codable, Equatable {
    var id = UUID().uuidString
    var provider: DirectProvider
    var name: String
    var credentialPath = ""
    var cliPath = ""
    var accountID = ""
    var enabled = true
    var hasSecret = false
    var requiresReentry = false
    var key: String { "direct:" + id }

    static func migrate(_ data: [JSONObject]) -> [Self] {
        var seen = Set<String>()
        return data.compactMap { row in
            let id = row.string("id")
            guard !id.isEmpty, !id.contains("\0"), row["virtual"] as? Bool != true, row["magpieUser"] == nil,
                  let provider = DirectProvider(rawValue: row.string("provider")), seen.insert(id).inserted else { return nil }
            return Self(id: id, provider: provider, name: row.string("name").isEmpty ? provider.name : row.string("name"),
                        credentialPath: row.string("credentialPath"), cliPath: row.string("cliPath"),
                        accountID: row.string("accountId"), enabled: row["enabled"] as? Bool ?? true,
                        requiresReentry: !provider.cliOnly && !row.string("encryptedSecret").isEmpty)
        }
    }
}

private final class DirectNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum DirectReader {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 12
        return URLSession(configuration: config, delegate: DirectNoRedirect(), delegateQueue: nil)
    }()

    static func request(_ item: DirectItem, token: String, account: String, region: String) throws -> URLRequest {
        var headers = ["Accept": "application/json"]
        guard !token.isEmpty, token.rangeOfCharacter(from: .controlCharacters) == nil,
              account.rangeOfCharacter(from: .controlCharacters) == nil else { throw DirectFailure.login }
        let url: String
        switch item.provider {
        case .codex:
            url = "https://chatgpt.com/backend-api/wham/usage"
            if !account.isEmpty { headers["ChatGPT-Account-Id"] = account }
        case .kimi: url = "https://api.kimi.com/coding/v1/usages"
        case .openCode: url = "https://opencode.ai/zen/go/v1/usage"
        case .zai, .zhipu:
            url = item.provider == .zai ? "https://api.z.ai/api/monitor/usage/quota/limit"
                                        : "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
            headers["Content-Type"] = "application/json"
            headers["Accept-Language"] = "en-US,en"
        case .deepseek: url = "https://api.deepseek.com/user/balance"
        case .xai:
            url = "https://cli-chat-proxy.grok.com/v1/billing?format=credits"
            headers["X-XAI-Token-Auth"] = "xai-grok-cli"
            headers["x-grok-client-version"] = "1.0.3"
            headers["x-grok-client-mode"] = "interactive"
        case .cursor:
            url = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage"
            headers["Content-Type"] = "application/json"
        case .kiro:
            guard region.range(of: #"^[a-z]{2}(-[a-z]+)+-[0-9]+$"#, options: .regularExpression) != nil else { throw DirectFailure.login }
            url = "https://q.\(region).amazonaws.com/getUsageLimits?origin=AI_EDITOR&resourceType=AGENTIC_REQUEST"
            headers["Content-Type"] = "application/json"
        default: throw DirectFailure.invalid
        }
        headers["Authorization"] = [.zai, .zhipu].contains(item.provider) ? token : "Bearer " + token
        guard let endpoint = URL(string: url) else { throw DirectFailure.invalid }
        var request = URLRequest(url: endpoint, timeoutInterval: 12)
        request.allHTTPHeaderFields = headers
        if item.provider == .cursor {
            request.httpMethod = "POST"
            request.httpBody = Data("{}".utf8)
        }
        return request
    }

    static func read(_ item: DirectItem) async throws -> DirectQuota {
        try Task.checkCancellation()
        if item.requiresReentry { throw DirectFailure.missing }
        if item.provider.cliOnly { return try DirectLocal.readCLI(item) }
        do {
            var token = "", account = item.accountID, region = "us-east-1"
            if item.hasSecret {
                token = try DirectKeychain.read(item.key)
            } else {
                switch item.provider {
                case .codex:
                    let auth = try DirectLocal.tokens(item.credentialPath)
                    token = auth.string("access_token")
                    account = auth.string("account_id")
                case .cursor: token = try DirectLocal.db(item.credentialPath, provider: .cursor)
                case .kiro:
                    func kiro() throws -> JSONObject {
                        try DirectLocal.json(Data(DirectLocal.db(item.credentialPath, provider: .kiro).utf8))
                    }
                    var local = try kiro()
                    if let expiry = local.date("expires_at"), expiry.timeIntervalSinceNow <= 30,
                       let binary = try? DirectLocal.binary("kiro-cli", path: item.cliPath) {
                        _ = try? DirectLocal.run(binary, ["whoami"])
                        local = try kiro()
                    }
                    token = local.string("access_token")
                    if !local.string("region").isEmpty { region = local.string("region") }
                default: throw DirectFailure.login
                }
            }
            try Task.checkCancellation()
            let request = try request(item, token: token, account: account, region: region)
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw DirectFailure.invalid }
            switch http.statusCode {
            case 200..<300: return try DirectQuota.parse(item.provider, DirectLocal.json(data))
            case 401, 403: throw DirectFailure.login
            case 429:
                let seconds = Double(http.value(forHTTPHeaderField: "Retry-After") ?? "") ?? 60
                throw DirectFailure("请求过于频繁，稍后自动重试", retry: min(3600, max(60, seconds)))
            default: throw DirectFailure("额度服务暂不可用（HTTP \(http.statusCode)）")
            }
        } catch {
            try Task.checkCancellation()
            // app-server resolves CODEX_HOME/auth.json. A custom filename must never silently select another login.
            guard item.provider == .codex, !item.hasSecret, (error as? DirectFailure)?.retry == nil,
                  item.credentialPath.isEmpty || URL(fileURLWithPath: item.credentialPath).lastPathComponent == "auth.json"
            else { throw error }
            if let quota = try? DirectLocal.readCLI(item) { return quota }
            throw error
        }
    }
}
