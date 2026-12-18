import SwiftUI

struct CodexProject: Codable, Identifiable {
    var id: String
    var name: String
    var roots: [String]
    var manual: Bool
    var path: String { roots.first ?? "" }

    func owns(_ thread: JSONObject) -> Bool {
        let membership = thread.string("projectId")
        if !manual && !membership.isEmpty { return membership == id }
        let cwd = thread.string("cwd")
        return !cwd.isEmpty && roots.contains { Self.canonical($0) == Self.canonical(cwd) }
    }

    static func canonical(_ path: String) -> String {
        URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
    }

    static func exists(_ path: String) -> Bool {
        var directory: ObjCBool = false
        return path.hasPrefix("/") && FileManager.default.fileExists(atPath: path, isDirectory: &directory) && directory.boolValue
    }
}

@MainActor final class CodexStore: ObservableObject {
    static let shared = CodexStore()
    static var legacy: JSONObject {
        let url = URL.applicationSupportDirectory.appending(path: "Cindy Status/settings.json")
        guard let data = try? Data(contentsOf: url),
              let obj = try? JSONSerialization.jsonObject(with: data) as? JSONObject else { return [:] }
        return obj["bridge"] as? JSONObject ?? [:]
    }
    let rpc = CodexRPC()
    @Published private(set) var projects: [CodexProject] = []
    @Published private(set) var warning = ""
    private var manual: [CodexProject] = []
    let directory: URL
    private var standalone: URL { directory.appending(path: "standalone") }
    var tasks: [String: CodexJob] = [:]
    var owners: [CodexOwner] = []
    var active: [String: String] = [:]
    private var discovery: Task<Void, Never>?

    init(directory: URL = URL.applicationSupportDirectory.appending(path: "Cindy Status Swift/bridge")) {
        self.directory = directory
        let legacy = Self.legacy
        rpc.executable = legacy.string("codexPath")
        let defaults = UserDefaults.standard
        if let data = defaults.data(forKey: "codex.projects"),
           let saved = try? JSONDecoder().decode([CodexProject].self, from: data) {
            manual = saved
        } else {
            manual = (legacy["projects"] as? [JSONObject] ?? []).compactMap { row in
                guard !row.string("id").isEmpty, row.string("path").hasPrefix("/") else { return nil }
                return CodexProject(id: row.string("id"), name: row.string("name"), roots: [row.string("path")], manual: true)
            }
        }
        loadOwners()
        rpc.onEvent = { [weak self] message in self?.receive(message) }
        rpc.onDisconnect = { [weak self] in self?.disconnected() }
    }

    func stop() { discovery?.cancel(); rpc.close() }

    func reload() async {
        if let discovery { await discovery.value; return }
        let query = Task {
            var found: [CodexProject] = []
            do {
                let data = try await rpc.pages("project/list")
                for item in data {
                    let roots = (item["roots"] as? [JSONObject] ?? []).map { $0.string("path") }.filter(CodexProject.exists)
                    guard !roots.isEmpty, !item.string("id").isEmpty else { continue }
                    found.append(CodexProject(id: item.string("id"), name: item.string("name"), roots: roots, manual: false))
                }
                warning = ""
            } catch { warning = "Codex 项目暂不可读，当前仅显示手动目录。请检查 Codex CLI。" }
            let covered = Set(found.flatMap(\.roots).map(CodexProject.canonical))
            projects = found + manual.filter { !covered.contains(CodexProject.canonical($0.path)) }
        }
        discovery = query
        await query.value
        discovery = nil
    }

    func add(name: String, path: String) async throws {
        let expanded = (path.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).expandingTildeInPath
        guard CodexProject.exists(expanded) else { throw CodexFailure("请选择电脑上的现有绝对目录", 400) }
        let root = CodexProject.canonical(expanded)
        guard !(projects + manual).flatMap(\.roots).map(CodexProject.canonical).contains(root) else {
            throw CodexFailure("此目录已在项目列表中", 400)
        }
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        manual.append(CodexProject(id: UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: ""),
            name: title.isEmpty ? URL(fileURLWithPath: root).lastPathComponent : String(title.prefix(64)),
            roots: [root], manual: true))
        try await persist()
    }

    func remove(_ id: String) async throws {
        manual.removeAll { $0.id == id }
        try await persist()
    }

    private func persist() async throws {
        UserDefaults.standard.set(try JSONEncoder().encode(manual), forKey: "codex.projects")
        await reload()
    }

    private func resolve(_ id: String) async throws -> CodexProject {
        if id == "standalone" {
            try FileManager.default.createDirectory(at: standalone, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            var roots = [standalone.path]
            let oldRoot = URL.applicationSupportDirectory.appending(path: "Cindy Status/bridge/standalone")
            if directory == URL.applicationSupportDirectory.appending(path: "Cindy Status Swift/bridge"),
               CodexProject.exists(oldRoot.path) {
                roots.append(oldRoot.path)
            }
            return CodexProject(id: id, name: "无项目会话", roots: roots, manual: true)
        }
        await reload()
        guard let project = (projects + manual).first(where: { $0.id == id && CodexProject.exists($0.path) }) else {
            throw CodexFailure("项目不存在", 404)
        }
        return project
    }

    func sessions(_ project: CodexProject) async throws -> [JSONObject] {
        var filters: JSONObject = ["modelProviders": [], "sourceKinds": ["cli", "vscode", "exec", "appServer", "unknown"], "sortKey": "updated_at"]
        var rows: [JSONObject] = []
        if !project.manual {
            filters["projectId"] = project.id
            rows = try await rpc.pages("thread/list", filters)
            filters.removeValue(forKey: "projectId")
        }
        filters["cwd"] = project.manual && project.roots.count == 1 ? project.path as Any : project.roots as Any
        rows += try await rpc.pages("thread/list", filters)
        var seen = Set<String>()
        return rows.filter { project.owns($0) && !$0.string("id").isEmpty && seen.insert($0.string("id")).inserted }
            .sorted { ($0.number("updatedAt") ?? 0) > ($1.number("updatedAt") ?? 0) }
            .map { row -> JSONObject in
                ["id": row.string("id"), "title": row.string("name").isEmpty ? row.string("preview") : row.string("name"),
                 "updated_at": row["updatedAt"] ?? NSNull(), "status": row["status"] ?? NSNull()]
            }
    }

    func validate(thread: String, project: CodexProject) async throws {
        guard !thread.isEmpty else { throw CodexFailure("请选择已有会话", 400) }
        let response = try await rpc.call("thread/read", ["threadId": thread, "includeTurns": false])
        guard let existing = response["thread"] as? JSONObject, !existing.string("cwd").isEmpty else {
            throw CodexFailure("会话不存在", 404)
        }
        guard project.owns(existing) else { throw CodexFailure("会话不属于所选项目", 400) }
    }

    static func historyItems(_ items: [JSONObject]) -> [JSONObject] {
        items.compactMap { item -> JSONObject? in
            let text: String
            let role: String
            switch item.string("type") {
            case "userMessage":
                role = "user"
                text = (item["content"] as? [JSONObject] ?? []).compactMap { part -> String? in
                    switch part.string("type") {
                    case "text": return part["text"] as? String
                    case "image", "localImage": return "[图片]"
                    default: return nil
                    }
                }.joined(separator: "\n")
            case "agentMessage" where item.string("phase") != "commentary":
                role = "assistant"
                text = item["text"] as? String ?? ""
            default: return nil
            }
            return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : ["role": role, "text": text]
        }
    }

    func history(_ thread: String, project: CodexProject) async throws -> [JSONObject] {
        try await validate(thread: thread, project: project)
        var params: JSONObject = ["threadId": thread, "itemsView": "full", "limit": 10]
        var messages: [JSONObject] = []
        var seen = Set<String>()
        while messages.count < 10 {
            let page = try await rpc.call("thread/turns/list", params)
            for turn in page["data"] as? [JSONObject] ?? [] {
                messages += Self.historyItems(turn["items"] as? [JSONObject] ?? []).reversed()
                if messages.count >= 10 { break }
            }
            let cursor = page.string("nextCursor")
            guard !cursor.isEmpty, seen.insert(cursor).inserted else { break }
            params["cursor"] = cursor
        }
        return Array(messages.prefix(10).reversed())
    }

    func handle(method: String, path: String, query: [String: String], body: JSONObject, deviceID: String) async -> (Int, JSONObject) {
        do {
            guard !deviceID.isEmpty else { throw CodexFailure("设备未认证", 401) }
            switch (method, path) {
            case ("GET", "/api/projects"):
                await reload()
                return (200, ["projects": projects.map { ["id": $0.id, "name": $0.name] }, "standalone": "standalone",
                              "warning": warning.isEmpty ? NSNull() as Any : warning])
            case ("GET", "/api/sessions"):
                let project = try await resolve(query["project"] ?? "")
                return (200, ["sessions": try await sessions(project)])
            case ("GET", "/api/history"):
                let project = try await resolve(query["project"] ?? "")
                return (200, ["messages": try await history(query["thread_id"] ?? "", project: project)])
            case ("POST", "/api/tasks"):
                let project = try await resolve(body.string("project"))
                return (200, try await submit(body, device: deviceID, project: project))
            default:
                return (200, try await taskAction(method, path: path, body: body, device: deviceID))
            }
        } catch let error as CodexFailure {
            return (error.status, ["error": error.message])
        } catch { return (503, ["error": "Codex 暂不可用"]) }
    }
}

struct CodexView: View {
    @ObservedObject private var store = CodexStore.shared
    @State private var name = ""
    @State private var path = ""
    @State private var message = ""
    @State private var loading = false
    @State private var selected: CodexProject?
    @State private var rows: [JSONObject] = []
    @State private var reading = false

    var body: some View {
        Form {
            Section {
                HStack {
                    Text("已接入 \(store.projects.count) 个项目")
                    Spacer()
                    if loading { ProgressView().controlSize(.small) }
                    Button("刷新项目") { Task { await refresh() } }.disabled(loading)
                }
                Text("已配对设备可以查看项目会话、读取最近消息并提交任务。移除手动目录不会删除本机文件。")
                    .font(.caption).foregroundStyle(.secondary)
                if !store.warning.isEmpty { Text(store.warning).foregroundStyle(.orange) }
                if !message.isEmpty { Text(message).foregroundStyle(.orange) }
            }
            Section("添加本地项目") {
                TextField("项目名称", text: $name, prompt: Text("选填"))
                HStack {
                    TextField("项目目录", text: $path)
                    Button("选择…") {
                        let panel = NSOpenPanel()
                        panel.canChooseFiles = false
                        panel.canChooseDirectories = true
                        if panel.runModal() == .OK, let url = panel.url { path = url.path }
                    }
                    Button("添加") {
                        Task {
                            do { try await store.add(name: name, path: path); name = ""; path = ""; message = "" }
                            catch { message = error.localizedDescription }
                        }
                    }.disabled(path.isEmpty)
                }
            }
            Section("项目列表") {
                ForEach(store.projects) { project in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(project.name).fontWeight(.medium)
                            Text((project.manual ? "手动" : "Codex") + " · " + project.roots.joined(separator: " · "))
                                .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                        }
                        Spacer()
                        Button("查看会话") {
                            selected = project
                            rows = []
                            reading = true
                            Task {
                                do { rows = try await store.sessions(project) }
                                catch { message = error.localizedDescription; selected = nil }
                                reading = false
                            }
                        }.disabled(reading)
                        if project.manual {
                            Button("移除", role: .destructive) {
                                Task {
                                    do { try await store.remove(project.id) }
                                    catch { message = error.localizedDescription }
                                }
                            }
                        }
                    }
                }
            }
        }
        .formStyle(.grouped).task { await refresh() }
        .sheet(item: $selected) { project in
            VStack(alignment: .leading) {
                HStack {
                    Text(project.name + " · \(rows.count) 条会话").font(.headline)
                    Spacer()
                    Button("关闭") { selected = nil }.keyboardShortcut(.cancelAction)
                }
                if reading { ProgressView() }
                else if rows.isEmpty { Text("暂无会话").foregroundStyle(.secondary) }
                List(rows.indices, id: \.self) { index in
                    let row = rows[index]
                    VStack(alignment: .leading) {
                        Text(row.string("title").isEmpty ? "未命名会话" : row.string("title")).lineLimit(3)
                        if let time = row.date("updated_at") { Text(time.formatted()).font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }.padding().frame(width: 550, height: 410)
        }
    }

    private func refresh() async {
        loading = true
        message = ""
        await store.reload()
        loading = false
    }
}
