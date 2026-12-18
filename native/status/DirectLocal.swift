import Foundation
import CryptoKit
import SQLite3

struct DirectLogin: Identifiable {
    let item: DirectItem
    let fingerprint: Data
    var id: String { item.provider.id + ":" + item.credentialPath }
}

enum DirectLocal {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let environment = ProcessInfo.processInfo.environment
    static let cursorDB = "Library/Application Support/Cursor/User/globalStorage/state.vscdb"
    static let kiroDB = "Library/Application Support/kiro-cli/data.sqlite3"
    static let dirs = (environment["PATH"] ?? "").split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
        + [home.path + "/.local/bin", home.path + "/.agy/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]

    static func binary(_ name: String, path: String = "") throws -> String {
        let paths = path.isEmpty ? dirs.map { $0 + "/" + name } : [path]
        guard let result = paths.first(where: { $0.hasPrefix("/") && FileManager.default.isExecutableFile(atPath: $0) }) else {
            throw DirectFailure("找不到 \(name)，请指定 CLI 路径")
        }
        return result
    }

    static func json(_ data: Data) throws -> JSONObject {
        guard data.count <= 1048576, let raw = try? JSONSerialization.jsonObject(with: data) as? JSONObject else {
            throw DirectFailure.invalid
        }
        return raw
    }

    static func tokens(_ path: String) throws -> JSONObject {
        let url = path.isEmpty ? home.appending(path: ".codex/auth.json") : URL(fileURLWithPath: path)
        return try json(Data(contentsOf: url)).directObject("tokens")
    }

    static func db(_ path: String, provider: DirectProvider) throws -> String {
        let cursor = provider == .cursor
        let file = path.isEmpty ? home.appending(path: cursor ? cursorDB : kiroDB).path : path
        var connection: OpaquePointer?
        defer { sqlite3_close(connection) }
        guard sqlite3_open_v2(file, &connection, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw DirectFailure.login }
        let sql = cursor ? "SELECT value FROM ItemTable WHERE key='cursorAuth/accessToken';"
                         : "SELECT value FROM auth_kv WHERE key='kirocli:odic:token';"
        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        guard sqlite3_prepare_v2(connection, sql, -1, &query, nil) == SQLITE_OK,
              sqlite3_step(query) == SQLITE_ROW, let value = sqlite3_column_text(query, 0) else { throw DirectFailure.login }
        return String(cString: value)
    }

    // Fixed arguments only. Keep stdin open for the CLI's JSON-RPC exchange; never log raw output.
    static func run(_ file: String, _ arguments: [String], environment overrides: [String: String] = [:],
                    timeout: TimeInterval = 5, messages: [JSONObject] = [], reply: ((JSONObject) -> JSONObject?)? = nil) throws -> Data {
        try Task.checkCancellation()
        let process = Process()
        var env = environment
        for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE"] {
            env.removeValue(forKey: key)
        }
        env["PATH"] = dirs.joined(separator: ":")
        process.environment = env.merging(overrides) { _, new in new }
        process.currentDirectoryURL = home
        process.executableURL = URL(fileURLWithPath: file)
        process.arguments = arguments
        let input = Pipe(), output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        try process.run()
        defer {
            try? input.fileHandleForWriting.close()
            try? output.fileHandleForReading.close()
            if process.isRunning {
                process.terminate()
                DispatchQueue.global().asyncAfter(deadline: .now() + 1) {
                    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                }
            }
        }
        func send(_ message: JSONObject) throws {
            try input.fileHandleForWriting.write(contentsOf: JSONSerialization.data(withJSONObject: message) + Data([10]))
        }
        if let first = messages.first { try send(first) }
        var waitingForInit = messages.count > 1 && messages.first?["jsonrpc"] != nil
        if !waitingForInit { for message in messages.dropFirst() { try send(message) } }
        if messages.isEmpty { try input.fileHandleForWriting.close() }
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        let handle = output.fileHandleForReading
        var descriptor = pollfd(fd: handle.fileDescriptor, events: Int16(POLLIN), revents: 0)
        var data = Data(), received = 0
        while ProcessInfo.processInfo.systemUptime < deadline {
            try Task.checkCancellation()
            guard poll(&descriptor, 1, 150) > 0 else { continue }
            let bytes = handle.availableData
            if bytes.isEmpty {
                guard reply == nil, !data.isEmpty else { throw DirectFailure.invalid }
                return data
            }
            received += bytes.count
            guard received <= 1048576 else { throw DirectFailure.invalid }
            data.append(bytes)
            if let reply {
                while let line = data.firstIndex(of: 10) {
                    defer { data.removeSubrange(...line) }
                    guard let raw = try? json(Data(data[..<line])) else { continue }
                    if waitingForInit, raw.number("id") == 1 {
                        guard raw["result"] != nil else { throw DirectFailure.invalid }
                        waitingForInit = false
                        for message in messages.dropFirst() { try send(message) }
                    } else if let result = reply(raw) {
                        return try JSONSerialization.data(withJSONObject: result)
                    }
                }
            }
        }
        throw DirectFailure("本机 CLI 查询超时，请检查登录状态")
    }

    static func readCLI(_ item: DirectItem) throws -> DirectQuota {
        guard let cli = item.provider.cli else { throw DirectFailure.invalid }
        let file = try binary(cli, path: item.cliPath)
        let path = item.credentialPath
        let response: Data
        switch item.provider {
        case .codex:
            let env = path.isEmpty ? [:] : ["CODEX_HOME": URL(fileURLWithPath: path).deletingLastPathComponent().path]
            let messages: [JSONObject] = [
                ["jsonrpc": "2.0", "id": 1, "method": "initialize", "params": ["clientInfo": ["name": "cindy-status", "version": "0.2.0"]]],
                ["jsonrpc": "2.0", "method": "initialized"],
                ["jsonrpc": "2.0", "id": 2, "method": "account/rateLimits/read", "params": JSONObject()]
            ]
            response = try run(file, ["app-server"], environment: env, timeout: 8, messages: messages) {
                $0.number("id") == 2 ? $0.directObject("result") : nil
            }
        case .claude:
            let args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                        "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""]
            let env = path.isEmpty ? [:] : ["CLAUDE_CONFIG_DIR": path]
            let messages: [JSONObject] = [
                ["type": "control_request", "request_id": "status-init", "request": ["subtype": "initialize"]],
                ["type": "control_request", "request_id": "status-usage", "request": ["subtype": "get_usage", "skip_behaviors": true] as JSONObject]
            ]
            response = try run(file, args, environment: env, timeout: 20, messages: messages) { raw in
                let reply = raw.directObject("response")
                guard raw.string("type") == "control_response", reply.string("request_id") == "status-usage" else { return nil }
                return reply.string("subtype") == "success" ? reply.directObject("response") : [:]
            }
        case .antigravity:
            var env: [String: String] = [:]
            if !path.isEmpty {
                guard verified(path) else { throw DirectFailure("隔离账号尚未验证，请检查账号目录及登录状态") }
                env = ["HOME": path, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"]
            }
            response = try run(file, ["--settings", #"{"useG1Credits":false}"#, "--output-format", "json", "--print", "/usage"],
                               environment: env, timeout: 12)
        default: throw DirectFailure.invalid
        }
        return try DirectQuota.parse(item.provider, json(response))
    }

    // Only inspect metadata in a previously verified Cindy isolated profile.
    static func verified(_ path: String) -> Bool {
        let fm = FileManager.default
        guard path.hasPrefix("/"), fm.isWritableFile(atPath: path), fm.isReadableFile(atPath: path),
              !fm.fileExists(atPath: path + "/cindy-isolation-unverified") else { return false }
        let dir = path + "/.gemini/antigravity-cli"
        let ignore = ["installation_id", "jetski_state.pbtxt", "last_check.timestamp", ".ds_store", "thumbs.db", "desktop.ini"]
        return ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).contains { name in
            let lower = name.lowercased()
            guard !lower.hasPrefix("cindy-"), !lower.hasSuffix(".log"), !lower.hasPrefix("conversation_summaries.db"),
                  !ignore.contains(lower), let attrs = try? fm.attributesOfItem(atPath: dir + "/" + name) else { return false }
            return attrs[.type] as? FileAttributeType == .typeRegular && (attrs[.size] as? Int ?? 0) > 0
        }
    }

    static func identify(_ item: DirectItem) throws -> DirectLogin {
        var item = item
        let path = item.credentialPath
        let identity: String
        switch item.provider {
        case .codex: identity = try tokens(path).string("access_token")
        case .cursor: identity = try db(path, provider: .cursor)
        case .kiro: identity = try json(Data(db(path, provider: .kiro).utf8)).string("access_token")
        case .antigravity: identity = try binary("agy", path: item.cliPath)
        case .claude:
            let data = try run(binary("claude", path: item.cliPath), ["auth", "status", "--json"], environment: ["CLAUDE_CONFIG_DIR": path])
            let info = try json(data)
            guard info["loggedIn"] as? Bool == true else { throw DirectFailure.login }
            let email = info.string("email")
            if !email.isEmpty { item.name = "Claude · " + email }
            identity = email + ":" + info.string("accountUuid") + ":" + info.string("authMethod")
        default: throw DirectFailure.invalid
        }
        guard !identity.isEmpty else { throw DirectFailure.login }
        return DirectLogin(item: item, fingerprint: Data(SHA256.hash(data: Data(identity.utf8))))
    }

    static func scan() -> [DirectLogin] {
        let fm = FileManager.default
        var result: [DirectLogin] = []
        var seen = Set<String>()
        let names = ((try? fm.contentsOfDirectory(atPath: home.path)) ?? []).sorted().filter {
            ($0.hasPrefix(".codex-") || $0.hasPrefix(".claude-")) && !$0.lowercased().contains("-cindy-")
        }.prefix(24)
        func add(_ provider: DirectProvider, _ url: URL?, _ label: String, cli: String = "") {
            guard !Task.isCancelled else { return }
            let path = url?.resolvingSymlinksInPath().path ?? ""
            guard seen.insert(provider.id + path).inserted else { return }
            let item = DirectItem(provider: provider, name: label, credentialPath: path, cliPath: cli)
            if let login = try? identify(item) { result.append(login) }
        }
        let extra = names.map { home.appending(path: $0) }
        for dir in [environment["CODEX_HOME"].map { URL(fileURLWithPath: $0) }, home.appending(path: ".codex")].compactMap({ $0 })
            + extra.filter({ $0.lastPathComponent.hasPrefix(".codex-") }) {
            add(.codex, dir.appending(path: "auth.json"), "Codex · " + dir.lastPathComponent)
        }
        add(.cursor, home.appending(path: cursorDB), "Cursor · 本机账号")
        add(.kiro, home.appending(path: kiroDB), "Kiro · 本机账号")
        if let agy = try? binary("agy"), fm.fileExists(atPath: home.appending(path: ".gemini").path) {
            add(.antigravity, nil, "Antigravity · 本机账号", cli: agy)
        }
        if let claude = try? binary("claude") {
            let defaults = [environment["CLAUDE_CONFIG_DIR"].map { URL(fileURLWithPath: $0) }, home.appending(path: ".claude")].compactMap { $0 }
            let dirs = defaults + extra.filter { $0.lastPathComponent.hasPrefix(".claude-") }
            for dir in dirs.prefix(12) where fm.fileExists(atPath: dir.path) {
                add(.claude, dir, "Claude · " + dir.lastPathComponent, cli: claude)
            }
        }
        return result
    }
}
