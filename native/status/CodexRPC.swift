import Foundation

struct CodexFailure: LocalizedError {
    var status: Int
    var message: String
    var errorDescription: String? { message }
    init(_ message: String, _ status: Int = 503) { self.status = status; self.message = message }
}

/// One persistent app-server connection multiplexes the console and authenticated devices.
@MainActor final class CodexRPC {
    private var process: Process?
    private var input: FileHandle?
    private var output: FileHandle?
    private var pending: [Int: CheckedContinuation<JSONObject, Error>] = [:]
    private var sequence = 0
    private var setup: Task<Void, Error>?
    private var buffer = Data()
    var onEvent: ((JSONObject) -> Void)?
    var onDisconnect: (() -> Void)?
    var executable = ""

    private func launch() async throws {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let paths = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
            + [home + "/.local/bin", home + "/.npm-global/bin", "/opt/homebrew/bin", "/usr/local/bin", "/Applications/Codex.app/Contents/Resources"]
        let options = executable.isEmpty ? paths.map { $0 + "/codex" } : [executable]
        guard let command = options.first(where: { $0.hasPrefix("/") && FileManager.default.isExecutableFile(atPath: $0) }) else {
            throw CodexFailure("未找到 Codex CLI，请先安装 Codex")
        }
        let child = Process()
        let stdin = Pipe(), stdout = Pipe()
        child.executableURL = URL(fileURLWithPath: command)
        child.arguments = ["app-server"]
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = paths.joined(separator: ":")
        child.environment = env
        child.standardInput = stdin
        child.standardOutput = stdout
        child.standardError = FileHandle.nullDevice
        child.terminationHandler = { [weak self] child in
            DispatchQueue.main.async { if self?.process === child { self?.close() } }
        }
        try child.run()
        process = child
        input = stdin.fileHandleForWriting
        output = stdout.fileHandleForReading
        output?.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            if chunk.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async {
                guard let self, self.output === handle else { return }
                if chunk.isEmpty { self.close() } else { self.receive(chunk) }
            }
        }
        _ = try await request("initialize", [
            "clientInfo": ["name": "cindy-status", "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.2.0"],
            "capabilities": ["experimentalApi": true]
        ])
        try send(["method": "initialized"])
    }

    func close() {
        setup?.cancel()
        setup = nil
        output?.readabilityHandler = nil
        output = nil
        try? input?.close()
        input = nil
        if let child = process, child.isRunning { child.terminate() }
        process = nil
        buffer.removeAll()
        for waiter in pending.values { waiter.resume(throwing: CodexFailure("Codex 已断开连接")) }
        pending.removeAll()
        onDisconnect?()
    }

    func send(_ record: JSONObject) throws {
        guard let input else { throw CodexFailure("Codex 未连接") }
        var data = try JSONSerialization.data(withJSONObject: record)
        data.append(10)
        try input.write(contentsOf: data)
    }

    func call(_ method: String, _ params: JSONObject = [:]) async throws -> JSONObject {
        if setup == nil {
            setup = Task {
                do { try await self.launch() }
                catch {
                    if !Task.isCancelled { self.close() }
                    throw error
                }
            }
        }
        try await setup?.value
        return try await request(method, params)
    }

    private func request(_ method: String, _ params: JSONObject) async throws -> JSONObject {
        sequence += 1
        let id = sequence
        return try await withCheckedThrowingContinuation { continuation in
            do {
                try send(["id": id, "method": method, "params": params])
                pending[id] = continuation
                DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
                    self?.pending.removeValue(forKey: id)?.resume(throwing: CodexFailure("Codex 请求超时", 504))
                }
            } catch { continuation.resume(throwing: error) }
        }
    }

    private func receive(_ data: Data) {
        buffer.append(data)
        while let end = buffer.firstIndex(of: 10) {
            let line = buffer.prefix(upTo: end)
            buffer.removeSubrange(...end)
            guard let record = try? JSONSerialization.jsonObject(with: line) as? JSONObject else { continue }
            if record["method"] != nil { onEvent?(record); continue }
            guard let id = record["id"] as? Int, let waiter = pending.removeValue(forKey: id) else { continue }
            if let error = record["error"] as? JSONObject {
                waiter.resume(throwing: CodexFailure(error.string("message")))
            } else { waiter.resume(returning: record["result"] as? JSONObject ?? [:]) }
        }
        if buffer.count > 32 * 1024 * 1024 { close() }
    }

    func pages(_ method: String, _ parameters: JSONObject = [:]) async throws -> [JSONObject] {
        var params = parameters
        var rows: [JSONObject] = []
        var cursors = Set<String>()
        params["limit"] = 100
        repeat {
            let result = try await call(method, params)
            rows += result["data"] as? [JSONObject] ?? []
            let cursor = result.string("nextCursor")
            guard !cursor.isEmpty, cursors.insert(cursor).inserted else { return rows }
            params["cursor"] = cursor
        } while true
    }
}
