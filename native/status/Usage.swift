import Foundation

enum Services {
    static let metadata: [String: [String: String]] = {
        guard let url = Bundle.main.url(forResource: "services", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: [String: String]].self, from: data)) ?? [:]
    }()

    static func name(_ id: String) -> String { metadata[id]?["name"] ?? id }
    static func dashboard(_ id: String) -> URL? {
        guard let address = metadata[id]?["dashboard"], let url = URL(string: address),
              url.scheme == "https" else { return nil }
        return url
    }
}

enum Usage {
    static let shortLabels = ["主窗口": "5小时", "5 小时": "5小时", "周窗口": "7天", "每周": "7天",
                              "滚动窗口": "滚动", "每月总量": "月总量", "每月代码": "月代码"]

    static func payload(_ rows: [QuotaAccount], legacy: Bool, query: [String: String],
                        failed: Bool = false, lastSync: Date? = nil, now: Date = Date()) -> JSONObject {
        let active = rows.filter(\.active)
        func seconds(_ date: Date?) -> Any {
            guard let t = date?.timeIntervalSince1970, t > 0 && t < Double(Int.max) else { return NSNull() }
            return Int(t)
        }
        func window(_ meter: Meter, prefix: String = "") -> JSONObject {
            ["label": prefix + (shortLabels[meter.label] ?? meter.label),
             "remaining": (meter.percent * 10).rounded() / 10,
             "resets_at": seconds(meter.reset)]
        }
        func updated(_ account: QuotaAccount) -> Date? {
            account.readAt ?? (account.stale || !account.hasReading ? nil : lastSync)
        }
        let accounts: [JSONObject] = active.map { row in
            let stale = failed || row.stale || row.status == "error"
            let status = stale ? "error" : (row.status == "ok" ? "ready" : row.status)
            let error: Any = stale ? (row.error ?? "查询失败") as Any : NSNull()
            return ["id": row.id, "provider": row.provider, "provider_name": Services.name(row.provider),
                    "name": row.name, "status": status, "stale": stale,
                    "updated_at": seconds(updated(row)), "error": error,
                    "balance": row.balance.isEmpty ? NSNull() as Any : row.balance,
                    "note": row.note.isEmpty ? NSNull() as Any : row.note,
                    "windows": row.windows.map { meter -> JSONObject in
                        var result = window(meter)
                        result["raw_label"] = meter.label
                        return result
                    }]
        }
        if !legacy { return ["schema_version": 2, "fetched_at": seconds(now), "accounts": accounts] }
        let matched: [QuotaAccount]
        var fallback = false
        if let id = query["account"], !id.isEmpty { matched = active.filter { $0.id == id } }
        else if let provider = query["provider"], !provider.isEmpty { matched = active.filter { $0.provider == provider } }
        else if query["scope"] == "all" { matched = active }
        else {
            let codex = active.filter { $0.provider == "codex" }
            fallback = codex.isEmpty
            matched = fallback ? active : codex
        }
        let windows = matched.flatMap { row in
            row.windows.map { window($0, prefix: fallback || matched.count > 1 ? row.name + " · " : "") }
        }
        return ["windows": windows, "accounts": accounts,
                "fetched_at": seconds(matched.compactMap(updated).max() ?? now)]
    }
}
