import Foundation

@main
struct MagpieNativeTests {
    static func main() throws {
        if CommandLine.arguments.contains("--compare") {
            let raw = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [JSONObject]
            let result = QuotaAccount.parse(raw).map { [$0.provider, $0.name, $0.compact] }
            FileHandle.standardOutput.write(try JSONEncoder().encode(result))
            return
        }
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
        let fresh = Preferences.migrate(nil, legacy: [:], directHidden: [])
        precondition(!fresh.magpie && fresh.enabled && fresh.hideOnNotch)
        let legacy: JSONObject = [
            "magpie": ["enabled": true, "hidden": ["codex:alpha"]] as JSONObject,
            "refreshSeconds": 180, "island": ["displayId": 2]
        ]
        let imported = Preferences.migrate(nil, legacy: legacy, directHidden: ["direct:one"])
        precondition(imported.magpie && imported.interval == 180 && imported.displayID == 2)
        precondition(imported.hidden == ["direct:one", "codex:alpha"])
        let old = Data(#"{"enabled":true,"hideOnNotch":true,"center":0.4,"hidden":["codex:Zulu"],"interval":120}"#.utf8)
        let fromPreview = try JSONDecoder().decode(Preferences.self, from: old)
        var preview = Preferences.migrate(fromPreview, legacy: legacy, directHidden: ["direct:one"])
        precondition(preview.magpie && preview.center == 0.4 && preview.hidden == ["direct:one", "codex:Zulu"])
        preview.magpie = false
        let restored = try JSONDecoder().decode(Preferences.self, from: JSONEncoder().encode(preview))
        precondition(!Preferences.migrate(restored, legacy: legacy, directHidden: []).magpie)
        struct Screen: IslandScreen { let displayId: Int, isMain: Bool, hasNotch: Bool }
        let laptop = Screen(displayId: 1, isMain: true, hasNotch: true)
        let external = Screen(displayId: 2, isMain: false, hasNotch: false)
        precondition(imported.target([laptop]) == nil)
        precondition(imported.target([laptop, external])?.displayId == 2)
        var paused = rows[0]
        paused.status = "paused"
        precondition(imported.visibleRows([paused] + rows + rows).count == 5)
        precondition(imported.visibleRows(rows).first?.name == "Zulu")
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
