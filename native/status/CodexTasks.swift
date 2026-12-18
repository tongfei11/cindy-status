import Foundation

struct CodexOwner: Codable {
    var id: String
    var device: String
    var thread: String?
}

final class CodexJob {
    let id: String
    var thread: String?
    var status = "starting"
    var text = ""
    var error: Any = NSNull()
    var approvals: [JSONObject] = []
    var turn: String?
    var submission: String?
    var item: String?
    var desktop = false
    var deadline: Task<Void, Never>?
    init(_ owner: CodexOwner) { id = owner.id; thread = owner.thread }
    var snapshot: JSONObject {
        var response: JSONObject = ["id": id, "thread_id": thread as Any? ?? NSNull(), "status": status,
            "text": text, "error": error, "approval": approvals.first as Any? ?? NSNull()]
        if desktop { response["execution"] = "desktop" }
        return response
    }
}

@MainActor extension CodexStore {
    private var ledger: URL {
        directory.appending(path: "tasks.json")
    }

    func loadOwners() {
        if let data = try? Data(contentsOf: ledger), let rows = try? JSONDecoder().decode([CodexOwner].self, from: data) {
            owners = Array(rows.suffix(200))
        } else if !FileManager.default.fileExists(atPath: ledger.path),
                  directory == URL.applicationSupportDirectory.appending(path: "Cindy Status Swift/bridge"),
                  let data = try? Data(contentsOf: URL.applicationSupportDirectory.appending(path: "Cindy Status/bridge/tasks.json")),
                  let legacy = try? JSONSerialization.jsonObject(with: data) as? [String: JSONObject] {
            owners = legacy.suffix(200).compactMap { id, record in
                guard !record.string("deviceId").isEmpty, UUID(uuidString: id) != nil else { return nil }
                return CodexOwner(id: id, device: record.string("deviceId"), thread: record["threadId"] as? String)
            }
        }
    }

    private func saveOwners() throws {
        while owners.count > 200 {
            guard let index = owners.firstIndex(where: { owner in !active.values.contains(owner.id) && tasks[owner.id]?.status != "starting" })
            else { throw CodexFailure("同时运行的任务过多", 429) }
            tasks.removeValue(forKey: owners.remove(at: index).id)
        }
        try FileManager.default.createDirectory(at: ledger.deletingLastPathComponent(), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(owners).write(to: ledger, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: ledger.path)
    }

    private func finish(_ job: CodexJob) {
        job.deadline?.cancel()
        job.approvals.removeAll()
        if let thread = job.thread, active[thread] == job.id { active.removeValue(forKey: thread) }
    }

    func disconnected() {
        for id in Array(active.values) {
            guard let job = tasks[id], !job.desktop else { continue }
            job.status = "uncertain"
            job.error = "Codex 已断开，请在电脑端核对任务状态"
            finish(job)
        }
    }

    func receive(_ message: JSONObject) {
        let params = message["params"] as? JSONObject ?? [:]
        let method = message.string("method")
        let job = active[params.string("threadId")].flatMap { tasks[$0] }
        if let request = message["id"] {
            if let job, !job.desktop, ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].contains(method) {
                job.approvals.append(["id": request, "method": method, "params": params])
                job.status = "approval"
            } else {
                try? rpc.send(["id": request, "error": ["code": -32601, "message": "Unsupported request"]])
            }
            return
        }
        guard let job, !job.desktop else { return }
        let turn = params["turn"] as? JSONObject ?? [:]
        if let expected = job.turn, let actual = (turn["id"] ?? params["turnId"]) as? String, actual != expected { return }
        switch method {
        case "turn/started": job.turn = turn["id"] as? String
        case "item/agentMessage/delta":
            let item = params["itemId"] as? String
            if !job.text.isEmpty, item != nil, item != job.item { job.text += "\n\n" }
            job.text = String((job.text + (params["delta"] as? String ?? "")).suffix(18_000))
            job.item = item
        case "turn/completed":
            job.status = turn["status"] as? String ?? "completed"
            job.error = turn["error"] ?? NSNull()
            finish(job)
        default: break
        }
    }

    private func lookup(_ owner: CodexOwner, device: String) async throws -> JSONObject {
        guard owner.device == device else { throw CodexFailure("任务不存在", 404) }
        guard let job = tasks[owner.id] else {
            let unknown = CodexJob(owner)
            unknown.status = "unknown"
            unknown.error = "提交状态待核对"
            return unknown.snapshot
        }
        if job.desktop, ["queued", "running", "inProgress"].contains(job.status) { try await pollDesktop(job) }
        return job.snapshot
    }

    func submit(_ body: JSONObject, device: String, project: CodexProject) async throws -> JSONObject {
        let id = body.string("request_id")
        guard UUID(uuidString: id)?.uuidString.lowercased() == id else { throw CodexFailure("请求 ID 无效", 400) }
        guard let text = body["text"] as? String, !body.string("text").isEmpty, text.utf16.count <= 12000 else {
            throw CodexFailure("任务文字为空或超出长度限制", 400)
        }
        let target = body["thread_id"] as? String
        guard body["thread_id"] is NSNull || !body.string("thread_id").isEmpty else {
            throw CodexFailure("请选择已有会话或显式新建", 400)
        }
        if let owner = owners.first(where: { $0.id == id }) { return try await lookup(owner, device: device) }
        let owner = CodexOwner(id: id, device: device, thread: target)
        let job = CodexJob(owner)
        tasks[id] = job
        owners.append(owner)
        do { try saveOwners() }
        catch { tasks.removeValue(forKey: id); owners.removeAll { $0.id == id }; throw error }
        if let target, active[target] != nil {
            job.status = "blocked"
            job.error = "该会话已有运行中的任务"
            return job.snapshot
        }
        do {
            var params: JSONObject = ["approvalPolicy": "on-request", "sandbox": "workspace-write"]
            if let target {
                active[target] = id
                try await validate(thread: target, project: project)
                params["threadId"] = target
                params["excludeTurns"] = true
                do { _ = try await rpc.call("thread/resume", params) }
                catch let failure as CodexFailure where failure.message.lowercased().contains("already has an active writer") {
                    try await deliverDesktop(job, thread: target, text: text)
                    return job.snapshot
                }
            } else {
                params["cwd"] = project.path
                if !project.manual { params["projectId"] = project.id }
                let result = try await rpc.call("thread/start", params)
                guard let thread = (result["thread"] as? JSONObject)?["id"] as? String, !thread.isEmpty else {
                    throw CodexFailure("Codex 未返回有效会话 ID")
                }
                job.thread = thread
                active[thread] = id
                if let index = owners.firstIndex(where: { $0.id == id }) { owners[index].thread = thread; try saveOwners() }
            }
            guard let thread = job.thread else { throw CodexFailure("会话不存在", 404) }
            job.status = "running"
            let result = try await rpc.call("turn/start", ["threadId": thread, "input": [["type": "text", "text": text]]])
            job.turn = (result["turn"] as? JSONObject)?["id"] as? String ?? job.turn
            if active[thread] == id {
                job.deadline = Task { [weak self, weak job] in
                    do { try await Task.sleep(for: .seconds(1800)) } catch { return }
                    guard let job, let self, self.active[thread] == id else { return }
                    do { try await self.interrupt(job) }
                    catch { job.status = "uncertain"; job.error = error.localizedDescription }
                }
            }
        } catch {
            let status = (error as? CodexFailure)?.status
            if status == 400 {
                finish(job)
                tasks.removeValue(forKey: id)
                owners.removeAll { $0.id == id }
                try saveOwners()
                throw error
            }
            job.status = status == 504 || job.status == "uncertain" ? "uncertain" : "failed"
            job.error = error.localizedDescription
            if job.status != "uncertain" { finish(job) }
        }
        return job.snapshot
    }

    private func deliverDesktop(_ job: CodexJob, thread: String, text: String) async throws {
        let latest = try? await rpc.call("thread/turns/list", ["threadId": thread, "itemsView": "notLoaded", "limit": 1])
        let queue = try? await rpc.call("thread/queue/list", ["threadId": thread, "limit": 1])
        if let last = (latest?["data"] as? [JSONObject])?.first, last.number("completedAt") != nil,
           ["completed", "failed", "interrupted"].contains(last.string("status")),
           (queue?["data"] as? [JSONObject])?.isEmpty == true,
           let turn = try await CodexDesktop.start(thread: thread, text: text, id: job.id) {
            job.desktop = true
            job.turn = turn
            job.status = "running"
            return
        }
        let reply = try await rpc.call("thread/queue/add", ["threadId": thread,
            "input": [["type": "text", "text": text]], "clientUserMessageId": job.id])
        job.desktop = true
        job.submission = (reply["queuedSubmission"] as? JSONObject)?["id"] as? String
        job.status = "queued"
    }

    private func pollDesktop(_ job: CodexJob) async throws {
        guard let thread = job.thread else { return }
        let page = try await rpc.call("thread/turns/list", ["threadId": thread, "itemsView": "full", "limit": 12])
        for turn in page["data"] as? [JSONObject] ?? [] {
            let items = turn["items"] as? [JSONObject] ?? []
            guard (job.turn != nil && turn.string("id") == job.turn)
                || items.contains(where: { $0.string("type") == "userMessage" && $0.string("clientId") == job.id }) else { continue }
            job.turn = turn["id"] as? String
            job.text = String(items.filter { $0.string("type") == "agentMessage" }.map { $0.string("text") }
                .joined(separator: "\n\n").suffix(18_000))
            job.status = turn["status"] as? String ?? "running"
            if ["failed", "interrupted"].contains(job.status), turn.number("completedAt") == nil { job.status = "running" }
            if ["failed", "interrupted", "completed"].contains(job.status) { finish(job) }
            break
        }
    }

    private func interrupt(_ job: CodexJob) async throws {
        guard let thread = job.thread else { throw CodexFailure("会话状态待核对") }
        if job.desktop {
            try await pollDesktop(job)
            guard job.turn == nil, let submission = job.submission else { throw CodexFailure("该轮由电脑端执行，请在电脑端停止") }
            let result = try await rpc.call("thread/queue/delete", ["threadId": thread, "queuedSubmissionId": submission])
            guard result["deleted"] as? Bool == true else { throw CodexFailure("消息已离开队列，请在电脑端确认状态") }
            job.status = "interrupted"
            finish(job)
        } else {
            guard let turn = job.turn else { throw CodexFailure("任务状态待核对，无法中断") }
            _ = try await rpc.call("turn/interrupt", ["threadId": thread, "turnId": turn])
        }
    }

    func taskAction(_ method: String, path: String, body: JSONObject, device: String) async throws -> JSONObject {
        let parts = path.split(separator: "/").map(String.init)
        guard (3...4).contains(parts.count), parts[0] == "api", parts[1] == "tasks",
              let owner = owners.first(where: { $0.id == parts[2] && $0.device == device }) else {
            throw CodexFailure("任务不存在", 404)
        }
        if method == "GET", parts.count == 3 { return try await lookup(owner, device: device) }
        guard method == "POST", parts.count == 4, let job = tasks[owner.id] else { throw CodexFailure("任务不存在", 404) }
        switch parts[3] {
        case "approve":
            let decision = body.string("decision")
            guard ["accept", "decline"].contains(decision), let id = job.approvals.first?["id"] else {
                throw CodexFailure("请选择有效的审批操作", 400)
            }
            try rpc.send(["id": id, "result": ["decision": decision]])
            job.approvals.removeFirst()
            job.status = job.approvals.isEmpty ? "running" : "approval"
        case "stop":
            if ["queued", "running", "approval", "uncertain", "inProgress"].contains(job.status) { try await interrupt(job) }
        default: throw CodexFailure("接口不存在", 404)
        }
        return job.snapshot
    }
}
