import Foundation

typealias JSONObject = [String: Any]

extension Dictionary where Key == String, Value == Any {
    func string(_ key: String) -> String {
        (self[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func number(_ key: String) -> Double? {
        guard let n = (self[key] as? NSNumber)?.doubleValue ?? Double(string(key)), n.isFinite else { return nil }
        return n
    }

    func date(_ key: String) -> Date? {
        if let n = number(key) { return Date(timeIntervalSince1970: n >= 1e12 ? n / 1000 : n) }
        let format = ISO8601DateFormatter()
        if let date = format.date(from: string(key)) { return date }
        format.formatOptions.insert(.withFractionalSeconds)
        return format.date(from: string(key))
    }
}

struct Meter {
    let label: String
    let percent: Double
    let credits: Double?
    let reset: Date?
    let detail: String

    init?(_ raw: JSONObject) {
        guard raw["text"] as? Bool != true else { return nil }
        let name = raw.string("name")
        label = name.isEmpty ? "额度" : name.replacingOccurrences(of: "5 hours", with: "5 小时")
            .replacingOccurrences(of: "7 days", with: "每周")
        reset = raw.date("resetsAt")
        detail = raw.string("display")
        if raw.string("unit").lowercased().contains("credit"), let limit = raw.number("limit"), limit > 0,
           let amount = raw.number("amount") ?? raw.number("remaining").map({ limit * (1 - $0 / 100) }) {
            credits = max(0, limit - amount)
        } else { credits = nil }
        guard let value = raw.number("remaining") ?? raw.number("used").map({ 100 - $0 })
            ?? credits.map({ $0 / (raw.number("limit") ?? 1) * 100 }) else { return nil }
        percent = max(0, min(100, value))
    }
}

struct QuotaAccount: Identifiable {
    let id: String
    let key: String
    let provider: String
    let name: String
    let user: String
    let plan: String
    let windows: [Meter]
    let balance: String
    let readAt: Date?
    let stale: Bool
    var badge: Int?
    var note = ""
    var error: String? = nil
    var status = "ready"

    var hasReading: Bool { !windows.isEmpty || !balance.isEmpty }
    var active: Bool { status != "paused" }

    var compact: String {
        if let left = windows.compactMap(\.credits).first {
            return left.formatted(.number.grouping(.never).precision(.fractionLength(0...(left >= 100 ? 0 : 1))))
        }
        if windows.isEmpty { return balance }
        func minimum(_ pattern: String) -> String {
            let matches = windows.filter { $0.label.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil }
            return matches.map(\.percent).min().map { "\(Int($0.rounded()))%" } ?? "--"
        }
        let short = minimum(#"5\s*(小时|h)|主窗口|滚动窗口"#)
        let week = minimum(#"周|weekly|7\s*d"#)
        if provider != "xai" && (short != "--" || week != "--") { return short + "/" + week }
        return minimum(".*")
    }

    static func parse(_ data: [JSONObject]) -> [Self] {
        var groups: [String: [Self]] = [:]
        var order: [String] = []
        let failures = Set(data.filter { !$0.string("error").isEmpty && $0.string("user").isEmpty &&
            $0.string("alias").isEmpty }.map { $0.string("provider") })
        var indices: [String: Int] = [:]
        for item in data {
            let provider = item.string("provider")
            let index = indices[provider, default: 0]
            indices[provider] = index + 1
            let raw = item["windows"] as? [JSONObject] ?? []
            let primary = raw.filter { $0["aside"] as? Bool != true }.compactMap(Meter.init)
            let windows = primary.isEmpty ? raw.compactMap(Meter.init) : primary
            let balance = item.string("balance")
            guard !provider.isEmpty, !windows.isEmpty || !balance.isEmpty else { continue }
            let user = ["user", "alias", "name"].map { item.string($0) }.first { !$0.isEmpty } ?? provider
            let alias = item.string("alias")
            let key = provider + ":" + user
            if groups[provider] == nil { order.append(provider) }
            groups[provider, default: []].append(Self(id: "magpie:\(provider):\(index):\(user)", key: key, provider: provider,
                name: alias.isEmpty ? user : alias, user: user, plan: item.string("plan"), windows: windows,
                balance: balance, readAt: item.date("readAt") ?? item.date("asOf"),
                stale: failures.contains(provider) || !item.string("error").isEmpty,
                error: item.string("error").isEmpty ? nil : item.string("error")))
        }
        return order.flatMap { provider -> [Self] in
            var rows = (groups[provider] ?? []).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            if rows.count > 1 { for i in rows.indices { rows[i].badge = i + 1 } }
            return rows
        }
    }
}

actor Magpie {
    private var attempts: [String: Date] = [:]
    private let session = URLSession(configuration: .ephemeral)
    private let base = URL(string: "http://127.0.0.1:3425/v1/magpie/quotas")!

    private func request(_ provider: String? = nil) async throws -> [JSONObject] {
        var url = base
        if let provider {
            url.append(path: "refresh")
            url.append(queryItems: [URLQueryItem(name: "provider", value: provider)])
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: provider == nil ? 5 : 30)
        request.httpMethod = provider == nil ? "GET" : "POST"
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let root = try JSONSerialization.jsonObject(with: data) as? JSONObject,
              let entries = root["data"] as? [JSONObject] else { throw URLError(.badServerResponse) }
        return entries
    }

    func load(refreshDeferred: Bool = true) async throws -> [QuotaAccount] {
        let data = try await request()
        var refreshed = false
        for entry in data where refreshDeferred {
            try Task.checkCancellation()
            let provider = entry.string("provider")
            let retry = !entry.string("error").isEmpty && entry.string("user").isEmpty && entry.string("alias").isEmpty
            guard !provider.isEmpty, retry || entry["readWhenAsked"] as? Bool == true || entry["readDeferred"] as? Bool == true,
                  Date().timeIntervalSince(attempts[provider] ?? .distantPast) >= 300 else { continue }
            attempts[provider] = Date()
            if (try? await request(provider)) != nil { refreshed = true }
        }
        if refreshed, let updated = try? await request() { return QuotaAccount.parse(updated) }
        return QuotaAccount.parse(data)
    }
}
