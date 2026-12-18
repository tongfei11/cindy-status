import Foundation

@main
struct DirectNativeTests {
    @MainActor static func main() async throws {
        // Launch this fixture as a CLI to verify both pipe protocols without contacting any provider.
        if CommandLine.arguments.dropFirst().first == "app-server" {
            guard readLine()?.contains("initialize") == true else { exit(2) }
            print(#"{"id":1,"result":{}}"#); fflush(stdout)
            guard readLine()?.contains("initialized") == true,
                  readLine()?.contains("rateLimits") == true else { exit(3) }
            print(#"{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":18}}}}"#)
            return
        }
        if CommandLine.arguments.dropFirst().first == "-p" {
            guard readLine()?.contains("status-init") == true, readLine()?.contains("get_usage") == true else { exit(4) }
            print(#"{"type":"control_response","response":{"request_id":"status-usage","subtype":"success","response":{"rate_limits":{"five_hour":{"utilization":33}}}}}"#)
            return
        }
        let binary = URL(fileURLWithPath: CommandLine.arguments[0]).path
        let codexReply = try DirectLocal.readCLI(DirectItem(provider: .codex, name: "local", cliPath: binary))
        precondition(codexReply.windows.first?.percent == 82)
        let claudeReply = try DirectLocal.readCLI(DirectItem(provider: .claude, name: "local", cliPath: binary))
        precondition(claudeReply.windows.first?.percent == 67)
        let fixtures: [(DirectProvider, String, [Double])] = [
            (.codex, #"{"rate_limit":{"primary_window":{"used_percent":30},"secondary_window":{"used_percent":"25"}}}"#, [70,75]),
            (.codex, #"{"rateLimits":{"primary":{"usedPercent":27,"resetsAt":1777000000}}}"#, [73]),
            (.claude, #"{"rate_limits":{"limits":[{"kind":"session","percent":10}],"seven_day":{"utilization":50}}}"#, [90,50]),
            (.antigravity, #"{"status":"SUCCESS","num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"window":"5 hours","remaining_fraction":0.5}]}]}}}"#, [50]),
            (.xai, #"{"config":{"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","end":4102444800}}}"#, [100]),
            (.kimi, #"{"usages":{"limit_5h":{"used_ratio":"0.2"},"limit_7d":{"used_ratio":1}}}"#, [80,0]),
            (.openCode, #"{"usage":{"rolling":{"status":"ok","percent":23},"weekly":{"status":"rate-limited","percent":100}}}"#, [77,0]),
            (.zhipu, #"{"data":{"limits":[{"type":"TOKENS_LIMIT","unit":6,"percentage":33},{"type":"CREDIT_LIMIT","unit":3,"percentage":25}]}}"#, [75,67]),
            (.zai, #"{"data":{"limits":[{"type":"CREDIT_LIMIT","nextResetTime":1888000000000,"percentage":7},{"type":"TOKENS_LIMIT","percentage":32}]}}"#, [68,93]),
            (.cursor, #"{"planUsage":{"totalPercentUsed":40},"billingCycleEnd":1700000000000}"#, [60]),
            (.kiro, #"{"usageBreakdownList":[{"resourceType":"CREDIT","usageLimit":200,"currentUsage":10}]}"#, [95]),
            (.deepseek, #"{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"12.34"}]}"#, [])
        ]
        precondition(Set(fixtures.map { $0.0 }).count == DirectProvider.allCases.count)
        for (provider, fixture, percentages) in fixtures {
            let quota = try DirectQuota.parse(provider, DirectLocal.json(Data(fixture.utf8)))
            precondition(quota.windows.map(\.percent) == percentages)
            if provider == .kiro { precondition(quota.windows.first?.credits == 190) }
            if provider == .deepseek { precondition(quota.balance == "12.34 CNY") }
            precondition((try? DirectQuota.parse(provider, [:])) == nil)
        }
        let invalid = try DirectLocal.json(Data(#"{"config":{"currentPeriod":{"type":"MONTHLY","end":4102444800}}}"#.utf8))
        precondition((try? DirectQuota.parse(.xai, invalid)) == nil)
        let kiro = DirectItem(provider: .kiro, name: "Kiro")
        precondition((try? DirectReader.request(kiro, token: "fake", account: "", region: "us-east-1.example.test/")) == nil)
        let cursor = try DirectReader.request(DirectItem(provider: .cursor, name: "Cursor"), token: "fake", account: "", region: "")
        precondition(cursor.httpMethod == "POST" && cursor.url?.host == "api2.cursor.sh")
        let suite = "test.direct." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        let temp = FileManager.default.temporaryDirectory.appending(path: suite)
        defer { defaults.removePersistentDomain(forName: suite); try? FileManager.default.removeItem(at: temp) }
        let legacy: JSONObject = ["accounts": [
            ["id": "a", "name": "A", "provider": "codex", "encryptedSecret": "opaque-value", "islandHidden": true],
            ["id": "b", "name": "B", "provider": "kimi", "enabled": false],
            ["id": "c", "name": "C", "provider": "kimi", "virtual": true]
        ] as [JSONObject]]
        try JSONSerialization.data(withJSONObject: legacy).write(to: temp)
        let store = DirectStore(defaults: defaults, legacyURL: temp)
        await store.refresh()
        precondition(DirectStore.legacyHiddenIds(root: legacy) == ["direct:a"])
        precondition(store.accounts.map(\.id) == ["a","b"])
        precondition(store.accounts.map(\.key) == ["direct:a","direct:b"])
        precondition(store.accounts.map(\.status) == ["error","paused"])
        let saved = defaults.data(forKey: "directAccounts.v1")!
        precondition(!String(decoding: saved, as: UTF8.self).contains("opaque-value"))
        try store.remove(store.items[0])
        let restored = DirectStore(defaults: defaults, legacyURL: temp)
        precondition(restored.accounts.map(\.id) == ["b"])
        print("All 11 direct providers and account migration checks passed")
    }
}
