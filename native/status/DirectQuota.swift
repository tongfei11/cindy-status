import Foundation

enum DirectProvider: String, Codable, CaseIterable, Identifiable {
    case claude, codex, antigravity, cursor, xai, kimi, openCode = "opencode-go", zhipu, zai, deepseek, kiro
    var id: String { rawValue }
    var name: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        case .cursor: return "Cursor"
        case .xai: return "SuperGrok"
        case .kimi: return "Kimi Code"
        case .openCode: return "OpenCode Go"
        case .zhipu: return "智谱 Coding Plan"
        case .zai: return "Z.ai Coding Plan"
        case .deepseek: return "DeepSeek"
        case .kiro: return "Kiro"
        }
    }
    var cli: String? {
        switch self {
        case .claude: return "claude"
        case .antigravity: return "agy"
        case .codex: return "codex"
        case .kiro: return "kiro-cli"
        default: return nil
        }
    }
    var cliOnly: Bool { self == .claude || self == .antigravity }
    var local: Bool { cli != nil || self == .cursor }
    var pathLabel: String {
        switch self {
        case .claude: return "Claude 配置目录"
        case .antigravity: return "已验证的隔离账号目录"
        case .codex: return "auth.json 文件路径"
        case .cursor: return "state.vscdb 文件路径"
        default: return "data.sqlite3 文件路径"
        }
    }
}

struct DirectFailure: LocalizedError {
    let message: String
    let retry: TimeInterval?
    var errorDescription: String? { message }
    init(_ message: String, retry: TimeInterval? = nil) { self.message = message; self.retry = retry }
    static let invalid = DirectFailure("服务未返回可识别的额度，请检查登录状态或服务版本")
    static let login = DirectFailure("登录不可用，请重新登录或更新凭证")
    static let missing = DirectFailure("旧版手填密钥需要重新输入，请编辑账号并保存")
    static let storage = DirectFailure("无法访问系统钥匙串，请检查访问权限")
}

extension Dictionary where Key == String, Value == Any {
    func directObject(_ key: String) -> JSONObject { self[key] as? JSONObject ?? [:] }
    func directRows(_ key: String) -> [JSONObject] { self[key] as? [JSONObject] ?? [] }
}

struct DirectQuota {
    var windows: [Meter] = []
    var balance = ""
    var note = ""
    var readAt = Date()

    // Project the same subscription windows as the Cindy-derived parsers in src/vendor.
    static func parse(_ provider: DirectProvider, _ payload: JSONObject) throws -> DirectQuota {
        var result = DirectQuota()
        func add(_ label: String, _ used: Double?, _ reset: Date?) {
            guard let used, used.isFinite else { return }
            var raw: JSONObject = ["name": label, "used": used]
            if let reset, reset.timeIntervalSince1970 > 0 { raw["resetsAt"] = reset.timeIntervalSince1970 }
            if let meter = Meter(raw) { result.windows.append(meter) }
        }
        switch provider {
        case .codex:
            let web = payload.directObject("rate_limit")
            let cli = payload.directObject("rateLimits")
            for (key, label) in [("primary", "主窗口"), ("secondary", "周窗口")] {
                let item = web.isEmpty ? cli.directObject(key) : web.directObject(key + "_window")
                add(label, item.number("used_percent") ?? item.number("usedPercent"), item.date("reset_at") ?? item.date("resetsAt"))
            }
            let credits = (payload["credits"] as? JSONObject) ?? cli.directObject("credits")
            if let value = credits["balance"], value is String || value is NSNumber, !String(describing: value).isEmpty {
                result.balance = "\(value) credits"
            }
        case .claude:
            if payload["rate_limits_available"] as? Bool == false {
                result.note = "当前登录没有可查询的订阅额度"
                break
            }
            let limits = payload.directObject("rate_limits")
            for row in limits.directRows("limits") {
                let label: String
                switch row.string("kind") {
                case "session": label = "5 小时"
                case "weekly_all": label = "每周"
                case "weekly_scoped": label = row.directObject("scope").directObject("model").string("display_name")
                default: continue
                }
                if !label.isEmpty { add(label, row.number("percent"), row.date("resets_at")) }
            }
            for (key, label) in [("five_hour", "5 小时"), ("seven_day", "每周"), ("seven_day_opus", "Opus"),
                                 ("seven_day_sonnet", "Sonnet"), ("seven_day_fable", "Fable")] {
                guard !result.windows.contains(where: { $0.label.localizedCaseInsensitiveContains(label) }) else { continue }
                let row = limits.directObject(key)
                add(label, row.number("utilization"), row.date("resets_at"))
            }
        case .antigravity:
            let command = payload.directObject("command")
            guard payload.string("status") == "SUCCESS", command.string("name") == "usage", payload.number("num_turns") == 0 else {
                throw DirectFailure.invalid
            }
            for group in command.directObject("data").directRows("groups") {
                for row in group.directRows("buckets") where result.windows.count < 24 {
                    let period = row.string("window").isEmpty ? row.string("name") : row.string("window")
                    let label = group.string("name") + " · " + period
                    guard !period.isEmpty, !group.string("name").isEmpty, label.count <= 120,
                          label.rangeOfCharacter(from: .controlCharacters) == nil,
                          row["disabled"] as? Bool != true, let fraction = row.number("remaining_fraction"),
                          (0...1).contains(fraction) else { continue }
                    add(label, 100 - (fraction * 10000).rounded() / 100, row.date("reset_time"))
                }
            }
        case .kimi:
            let usage = payload.directObject("usages")
            for (key, label) in [("limit_5h", "5 小时"), ("limit_7d", "每周"), ("limit_month_total", "每月总量"), ("limit_month_code", "每月代码")] {
                let item = usage.directObject(key)
                if let ratio = item.number("used_ratio"), ratio >= 0 { add(label, ratio * 100, item.date("reset_time")) }
            }
        case .openCode:
            for (key, label) in [("rolling", "滚动窗口"), ("weekly", "每周"), ("monthly", "每月")] {
                let item = payload.directObject("usage").directObject(key)
                guard ["ok", "rate-limited"].contains(item.string("status")), let used = item.number("percent"), (0...100).contains(used) else { continue }
                add(label, used, item.date("resetsAt"))
            }
        case .zhipu, .zai:
            if payload["success"] as? Bool == false {
                let msg = payload.string("msg").lowercased()
                if msg.range(of: "coding[ _-]*plan", options: .regularExpression) != nil,
                   msg.range(of: "不存在|没有|未开通|not exist|not found|not have|doesn't have|no coding plan|not subscribed", options: .regularExpression) != nil {
                    result.note = "当前账号未开通 Coding Plan"
                    break
                }
                throw DirectFailure.invalid
            }
            let rows = payload.directObject("data").directRows("limits").filter {
                ["TOKENS_LIMIT", "CREDIT_LIMIT"].contains($0.string("type").uppercased()) && $0.number("percentage") != nil
            }
            var spare = rows.filter { $0.number("unit") == nil }.sorted {
                ($0.number("nextResetTime") ?? 0) < ($1.number("nextResetTime") ?? 0)
            }
            for (unit, label) in [(3.0, "5 小时"), (6.0, "每周")] {
                let row = rows.first { $0.number("unit") == unit } ?? (spare.isEmpty ? nil : spare.removeFirst())
                add(label, row?.number("percentage"), row?.date("nextResetTime"))
            }
        case .deepseek:
            guard let available = payload["is_available"] as? Bool else { throw DirectFailure.invalid }
            result.balance = try payload.directRows("balance_infos").map { row in
                let total = row.string("total_balance"), currency = row.string("currency")
                guard let amount = Double(total), amount.isFinite, !currency.isEmpty, currency.count <= 16 else { throw DirectFailure.invalid }
                return total + " " + currency
            }.joined(separator: " · ")
            guard !result.balance.isEmpty else { throw DirectFailure.invalid }
            result.note = available ? "余额可用" : "余额不可用"
        case .xai:
            let config = payload["config"] as? JSONObject ?? payload
            let period = config.directObject("currentPeriod")
            let end = period.date("end")
            var percent = config.number("creditUsagePercent")
            if config["creditUsagePercent"] == nil, period.string("type") == "USAGE_PERIOD_TYPE_WEEKLY", let end, end > Date() {
                percent = 0
            }
            add("每周", percent, end ?? config.date("billingPeriodEnd"))
        case .cursor:
            add("本月额度", payload.directObject("planUsage").number("totalPercentUsed"), payload.date("billingCycleEnd"))
            result.note = payload.string("displayMessage")
            guard !result.windows.isEmpty else { throw DirectFailure.invalid }
        case .kiro:
            let rows = payload.directRows("usageBreakdownList")
            guard let row = rows.first(where: { $0.string("resourceType") == "CREDIT" }) ?? rows.first,
                  let limit = row.number("usageLimitWithPrecision") ?? row.number("usageLimit"), limit > 0 else { throw DirectFailure.invalid }
            let used = row.number("currentUsageWithPrecision") ?? row.number("currentUsage") ?? 0
            var raw: JSONObject = ["name": "本月积分", "unit": "credits", "limit": limit, "amount": used]
            raw["resetsAt"] = row["nextDateReset"] ?? payload["nextDateReset"]
            guard let meter = Meter(raw) else { throw DirectFailure.invalid }
            result.windows = [meter]
            result.note = payload.directObject("subscriptionInfo").string("subscriptionTitle")
        }
        guard !result.windows.isEmpty || !result.balance.isEmpty || !result.note.isEmpty else { throw DirectFailure.invalid }
        return result
    }
}
