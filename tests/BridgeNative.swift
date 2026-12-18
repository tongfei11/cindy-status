// Isolated loopback integration tests. Do not link the production Codex or ASR stores.
import SwiftUI
import Foundation
import Security
import Darwin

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
    // Let the kernel choose a free loopback port for each listener, including restarts.
    private static func availablePort() throws -> UInt16 {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.EMFILE) }
        defer { close(fd) }
        var address = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        address.sin_len = UInt8(length)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        try withUnsafeMutablePointer(to: &address) { pointer in
            try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { raw in
                guard bind(fd, raw, length) == 0, getsockname(fd, raw, &length) == 0 else {
                    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EADDRNOTAVAIL)
                }
            }
        }
        return UInt16(bigEndian: address.sin_port)
    }

    @MainActor static func main() async throws {
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let directory = temporary.appendingPathComponent("new")
        defer { try? FileManager.default.removeItem(at: temporary) }
        let (_, fingerprint) = try BridgeCrypto.identity(directory: directory)
        let original = try Data(contentsOf: directory.appendingPathComponent("server-key.pem"))
        let existingToken = UUID().uuidString
        let existingDevice = BridgeDevice(id: UUID().uuidString, name: "original",
                                          tokenHash: BridgeCrypto.hash(Data(existingToken.utf8)), createdAt: 1000)
        let port = try availablePort()
        let config = BridgeSettings(enabled: true, listen: "127.0.0.1", port: port, devices: [existingDevice])
        let saved = try JSONEncoder().encode(config)
        try BridgeCrypto.write(saved, to: directory.appendingPathComponent("settings.json"))
        let store = BridgeStore(directory: directory)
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
        let reloaded = BridgeStore(directory: directory)
        precondition(reloaded.devices.last?.name == "renamed")
        store.save(enabled: true, localOnly: true, port: String(try availablePort()))
        try await waitForServer()
        try await request("config", token: token)
        store.revoke(id)
        try await request("usage", status: 401, token: token)
        try await request("usage", token: existingToken)
        let remaining = try Data(contentsOf: directory.appendingPathComponent("server-key.pem"))
        precondition(remaining == original)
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
