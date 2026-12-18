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
        print("Native quota checks passed")
    }
}
