import Foundation

@main
struct MagpieNativeTests {
    static func main() throws {
        let data: [JSONObject] = [
            ["provider": "codex", "user": "Zulu", "windows": [["name": "7 days", "used": 12]]],
            ["provider": "empty", "windows": [["text": true]]],
            ["provider": "codex", "user": "alpha", "readAt": 1700000000000, "windows": [
                ["name": "5 hours", "remaining": 0], ["name": "7 days", "remaining": 41]]],
            ["provider": "codex", "error": "unavailable"],
            ["provider": "agy-cli", "windows": [["aside": true, "used": 30], ["text": true, "used": 100]]],
            ["provider": "kiro", "windows": [["unit": "credits", "amount": 12, "limit": 100]]],
            ["provider": "balance", "balance": "$5"]
        ]
        let rows = QuotaAccount.parse(data)
        precondition(rows.map(\.compact) == ["0%/41%", "--/88%", "70%", "88", "$5"])
        precondition(rows[0].badge == 1 && rows[1].badge == 2 && rows[2].badge == nil)
        precondition(rows[0].stale && rows[0].readAt?.timeIntervalSince1970 == 1700000000)
        precondition(rows[2].windows.first?.label == "额度")
        precondition(Meter(["unit": "credits", "limit": 1200, "remaining": 100])?.credits == 1200)
        var prefs = Preferences()
        precondition(!prefs.magpieEnabled && prefs.enabled && prefs.hideOnNotch)
        prefs.magpieEnabled = true
        prefs.hidden = ["codex:alpha", "direct:one"]
        prefs.displayID = 2
        let restored = try JSONDecoder().decode(Preferences.self, from: JSONEncoder().encode(prefs))
        precondition(restored.magpieEnabled && restored.hidden == prefs.hidden)
        struct Screen: IslandScreen { let displayId: Int, isMain: Bool, hasNotch: Bool }
        let laptop = Screen(displayId: 1, isMain: true, hasNotch: true)
        let external = Screen(displayId: 2, isMain: false, hasNotch: false)
        precondition(restored.target([laptop]) == nil)
        precondition(restored.target([laptop, external])?.displayId == 2)
        var paused = rows[0]
        paused.status = "paused"
        precondition(restored.visibleRows([paused] + rows + rows).count == 5)
        precondition(restored.visibleRows(rows).first?.name == "Zulu")
        let usage = Usage.payload([paused] + rows, legacy: false, query: [:])
        precondition(JSONSerialization.isValidJSONObject(usage))
        let all = usage["accounts"] as! [JSONObject]
        precondition(all.count == 5 && all[0].string("status") == "error" && all[0].number("updated_at") == 1700000000)
        let single = Usage.payload(rows, legacy: true, query: ["account": rows[0].id])
        let singleWindows = single["windows"] as! [JSONObject]
        precondition(singleWindows.map { $0.string("label") } == ["5小时", "7天"])
        let defaultWindows = Usage.payload(rows, legacy: true, query: [:])["windows"] as! [JSONObject]
        precondition(defaultWindows.count == 3 && defaultWindows.first?.string("label") == "alpha · 5小时")
        let allWindows = Usage.payload(rows, legacy: true, query: ["scope": "all"])["windows"] as! [JSONObject]
        precondition(allWindows.count == 5)
        print("Native quota checks passed")
    }
}
