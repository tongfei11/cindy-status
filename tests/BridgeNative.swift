// Isolated loopback integration tests. Do not link the production Codex or ASR stores.
import SwiftUI
import Foundation
import Security

@MainActor final class ASRStore: ObservableObject {
    static let shared = ASRStore()
    var configured: Bool { false }
    func snapshot(id: String) -> JSONObject? { nil }
    func remove(id: String) {}
    func model(id: String) -> String? { nil }
    func sync(id: String) throws {}
}

@MainActor final class CodexStore {
    static let shared = CodexStore()
    func stop() {}
    func handle(method: String, path: String, query: [String: String], body: JSONObject, deviceID: String) async -> (Int, JSONObject) {
        (200, ["path": path, "id": deviceID])
    }
}

private final class LoopbackTrust: NSObject, URLSessionDelegate {
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.host == "127.0.0.1",
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

@main struct BridgeNativeTests {
    @MainActor static func main() async throws {
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let directory = temporary.appendingPathComponent("new")
        let legacy = temporary.appendingPathComponent("old")
        defer { try? FileManager.default.removeItem(at: temporary) }
        let oldDir = legacy.appendingPathComponent("bridge")
        let (_, fingerprint) = try BridgeCrypto.identity(directory: oldDir, legacy: nil)
        let original = try Data(contentsOf: oldDir.appendingPathComponent("server-key.pem"))
        let existingToken = UUID().uuidString
        let existingDevice = BridgeDevice(id: UUID().uuidString, name: "original",
                                          tokenHash: BridgeCrypto.hash(Data(existingToken.utf8)), createdAt: 1000)
        let port = UInt16.random(in: 49152...65533)
        let config = BridgeSettings(enabled: true, listen: "127.0.0.1", port: port, devices: [existingDevice])
        let saved = try JSONEncoder().encode(["bridge": config])
        try BridgeCrypto.write(saved, to: legacy.appendingPathComponent("settings.json"))
        let store = BridgeStore(directory: directory, legacy: legacy)
        precondition(store.settings.port == port && store.devices.count == 1 && store.settings.listen == "127.0.0.1")
        var refreshCount = 0
        store.usage = { legacy, query in ["legacy": legacy, "accounts": [["id": "test"]], "query": query] }
        store.refreshQuotas = { refreshCount += 1 }
        store.start()
        defer { store.stop() }
        func waitForServer() async throws {
            for _ in 0..<70 {
                if store.running { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            precondition(store.running, "Bridge failed: \(store.issue)")
        }
        try await waitForServer()
        precondition(store.verification == fingerprint)
        let session = URLSession(configuration: .ephemeral, delegate: LoopbackTrust(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        @discardableResult func request(_ path: String, status: Int = 200, token: String? = nil, body: JSONObject? = nil) async throws -> JSONObject {
            let url = URL(string: "https://127.0.0.1:\(store.settings.port)/api/" + path)!
            var request = URLRequest(url: url, timeoutInterval: 5)
            if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
            if let body {
                request.httpMethod = "POST"
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let (data, response) = try await session.data(for: request)
            precondition((response as? HTTPURLResponse)?.statusCode == status, "Unexpected HTTP status \(path)")
            return try JSONSerialization.jsonObject(with: data) as! JSONObject
        }

        let info = try await request("info")
        precondition(info.string("verification_code") == fingerprint)
        try await request("v2/usage", status: 401)
        try await request("config", token: existingToken)
        store.startPairing()
        for _ in 0..<5 { try await request("pair", status: 403, body: ["code": "invalid"]) }
        precondition(store.pairing == nil)
        store.startPairing()
        let code = store.pairing!.formatted
        let pair = try await request("pair", body: ["code": code, "name": "native"])
        let token = pair.string("token")
        let id = pair.string("device_id")
        precondition(!token.isEmpty && !id.isEmpty && store.devices.count == 2)
        try await request("pair", status: 403, body: ["code": code])
        let usage = try await request("usage?refresh=1&provider=codex", token: token)
        precondition(usage["legacy"] as? Bool == true && refreshCount == 1)
        precondition((usage["query"] as? JSONObject)?.string("provider") == "codex")
        try await request("v2/usage", token: token)
        for route in ["projects", "sessions", "history", "tasks", "tasks/\(id)", "tasks/\(id)/stop", "tasks/\(id)/approve"] {
            let result = try await request(route, token: token)
            precondition(result.string("id") == id && result.string("path") == "/api/" + route)
        }
        store.rename(id, to: "renamed")
        let reloaded = BridgeStore(directory: directory, legacy: legacy)
        precondition(reloaded.devices.last?.name == "renamed")
        store.save(enabled: true, localOnly: true, port: String(port + 1))
        try await waitForServer()
        try await request("config", token: token)
        store.revoke(id)
        try await request("usage", status: 401, token: token)
        try await request("usage", token: existingToken)
        let remaining = try Data(contentsOf: oldDir.appendingPathComponent("server-key.pem"))
        let previous = try Data(contentsOf: legacy.appendingPathComponent("settings.json"))
        precondition(remaining == original && previous == saved)
        let stored = try String(contentsOf: directory.appendingPathComponent("settings.json"), encoding: .utf8)
        precondition(!stored.contains(existingToken) && !stored.contains(token))

        let chunked = "POST /api/pair HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n"
        let parsed = try BridgeRequest.parse(Data(chunked.utf8))
        precondition(parsed?.path == "/api/pair")
        do {
            _ = try BridgeRequest.parse(Data("POST /api/pair HTTP/1.1\r\nContent-Length: 65537\r\n\r\n".utf8))
            fatalError("oversized request accepted")
        } catch let issue as BridgeError { precondition(issue.status == 413) }
        print("Native bridge loopback checks passed")
    }
}
