import Foundation
import Darwin

/// The desktop owns some threads. Only fall back to queuing before delivery or on explicit refusal.
enum CodexDesktop {
    static func start(thread: String, text: String, id: String) async throws -> String? {
        try await Task.detached {
            let socket = try? DesktopConnection()
            guard var client = socket else { return nil }
            defer { Darwin.close(client.fd) }
            let owner: String
            do {
                let hello = try client.call("initialize", 0, ["clientType": "cindy-status"])
                guard let clientID = (hello["result"] as? JSONObject)?["clientId"] as? String, !clientID.isEmpty else { return nil }
                client.clientID = clientID
                let result = try client.call("thread-owner-discovery", 1, ["hostId": "local", "conversationId": thread])
                owner = result.string("handledByClientId")
                if owner.isEmpty { return nil }
            } catch { return nil }
            let input: JSONObject = ["type": "text", "text": text, "text_elements": []]
            let request: JSONObject = ["threadId": thread, "input": [input], "clientUserMessageId": id]
            let context: JSONObject = ["inheritThreadSettings": true, "attachments": [], "commentAttachments": []]
            let turn: JSONObject = ["request": request, "context": context]
            let result = try client.call("thread-follower-start-turn", 2, ["conversationId": thread, "turnStart": turn], owner: owner)
            let code = result.string("error").split(separator: ":").first
            if code == "no-client-found" || code == "no-handler-for-request" { return nil }
            guard let outer = result["result"] as? JSONObject, let value = outer["result"] as? JSONObject,
                  let reply = value["turn"] as? JSONObject, !reply.string("id").isEmpty else { throw DesktopConnection.uncertain }
            return reply.string("id")
        }.value
    }
}

private struct DesktopConnection {
    static let uncertain = CodexFailure("直送状态待核对，请在电脑端确认", 504)
    let fd: Int32
    var clientID = "initializing-client"

    init() throws {
        let home = ProcessInfo.processInfo.environment["CODEX_HOME"] ?? NSHomeDirectory() + "/.codex"
        let path = home + "/ipc/ipc.sock"
        var info = stat()
        for folder in [home, home + "/ipc"] {
            guard lstat(folder, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFDIR,
                  info.st_mode & 0o022 == 0 else { throw Self.uncertain }
        }
        guard lstat(path, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFSOCK else { throw Self.uncertain }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let size = MemoryLayout<sockaddr_un>.size
        address.sun_len = UInt8(size)
        let chars = path.utf8CString
        guard chars.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw Self.uncertain }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: chars.map { UInt8(bitPattern: $0) }) }
        let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw Self.uncertain }
        var yes: Int32 = 1
        var timeout = timeval(tv_sec: 0, tv_usec: 800000)
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &yes, 4)
        setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        let status = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(descriptor, $0, socklen_t(size)) }
        }
        guard status == 0 else { Darwin.close(descriptor); throw Self.uncertain }
        fd = descriptor
    }

    private func send(_ frame: JSONObject) throws {
        let payload = try JSONSerialization.data(withJSONObject: frame)
        var size = UInt32(payload.count).littleEndian
        var data = Data(bytes: &size, count: 4)
        data.append(payload)
        try data.withUnsafeBytes { bytes in
            var cursor = 0
            while cursor < bytes.count {
                let n = Darwin.write(fd, bytes.baseAddress!.advanced(by: cursor), bytes.count - cursor)
                guard n > 0 else { throw Self.uncertain }
                cursor += n
            }
        }
    }

    private func read(_ count: Int, until deadline: Date) throws -> Data {
        var data = Data(count: count)
        try data.withUnsafeMutableBytes { bytes in
            var cursor = 0
            while cursor < count {
                var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                let millis = deadline.timeIntervalSinceNow * 1000
                guard millis > 0, poll(&descriptor, 1, Int32(min(8000, millis))) > 0 else { throw Self.uncertain }
                let n = Darwin.read(fd, bytes.baseAddress!.advanced(by: cursor), count - cursor)
                guard n > 0 else { throw Self.uncertain }
                cursor += n
            }
        }
        return data
    }

    func call(_ method: String, _ version: Int, _ params: JSONObject, owner: String? = nil) throws -> JSONObject {
        let id = UUID().uuidString.lowercased()
        let timeout = owner == nil ? 800 : 8000
        var request: JSONObject = ["type": "request", "requestId": id, "sourceClientId": clientID, "method": method,
                                   "version": version, "params": params, "timeoutMs": timeout]
        if let owner { request["targetClientId"] = owner }
        try send(request)
        let deadline = Date().addingTimeInterval(Double(timeout) / 1000)
        while true {
            let size = try read(4, until: deadline).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self).littleEndian }
            guard size > 0, size <= 16 * 1024 * 1024 else { throw Self.uncertain }
            let payload = try read(Int(size), until: deadline)
            guard let frame = try? JSONSerialization.jsonObject(with: payload) as? JSONObject else { throw Self.uncertain }
            if frame.string("type") == "client-discovery-request" {
                try send(["type": "client-discovery-response", "requestId": frame.string("requestId"), "response": ["canHandle": false]])
            }
            if frame.string("type") == "response", frame.string("requestId") == id { return frame }
        }
    }
}
