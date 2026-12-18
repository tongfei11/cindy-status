import SwiftUI

// Stand-alone test target. Compile with Magpie.swift, ASR.swift and Codex*.swift.
@MainActor final class BridgeStore: ObservableObject {
    struct Device { var id: String; var name: String }
    let devices: [Device] = []
}

@main struct CodexNativeTests {
    @MainActor static func main() async throws {
        if CommandLine.arguments.last == "app-server" { try mockServer(); return }
        let cn = try ASRConfig().endpoint()
        precondition(cn == "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation")
        let ws = try ASRConfig(region: "singapore", workspace: "ws-unittest", model: ASRConfig.models[2].0).endpoint()
        precondition(ws == "wss://ws-unittest.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference")
        precondition((try? ASRConfig(workspace: "ws-test.example").endpoint()) == nil)
        precondition((try? ASRConfig(model: "qwen-audio-3.1-asr-flash-filetrans").endpoint()) == nil)
        let project = CodexProject(id: "a", name: "a", roots: ["/tmp"], manual: false)
        precondition(!project.owns(["projectId": "b", "cwd": "/tmp"]))
        precondition(project.owns(["cwd": "/tmp"]))
        let messages = CodexStore.historyItems([
            ["type": "userMessage", "content": [["type": "text", "text": "Hi"], ["type": "image"]]],
            ["type": "agentMessage", "phase": "commentary", "text": "wait"],
            ["type": "agentMessage", "text": "done"]
        ])
        precondition(messages.count == 2 && messages[0].string("text") == "Hi\n[图片]")
        print("ASR validation, project membership and message filtering passed")
        try await taskTests()
        if CommandLine.arguments.contains("--live-read-only") {
            let store = CodexStore.shared
            defer { store.stop() }
            await store.reload()
            let found = store.projects.filter { !$0.manual }
            print("projects=\(found.count) warning=\(!store.warning.isEmpty)")
            guard let first = found.first else { throw CodexFailure("未发现可用项目") }
            let rows = try await store.sessions(first)
            print("sessions=\(rows.count)")
            if let thread = rows.first?.string("id") {
                let history = try await store.history(thread, project: first)
                print("historyCount=\(history.count)")
            }
        }
    }
}

extension CodexNativeTests {
    static func mockServer() throws {
        func emit(_ object: JSONObject) throws {
            var line = try JSONSerialization.data(withJSONObject: object)
            line.append(10)
            try FileHandle.standardOutput.write(contentsOf: line)
        }
        while let line = readLine() {
            let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! JSONObject
            guard let id = request["id"] else { continue }
            let method = request.string("method")
            switch method {
            case "thread/start":
                try emit(["id": id, "result": ["thread": ["id": "mock-thread"]]])
            case "turn/start":
                try emit(["id": id, "result": ["turn": ["id": "mock-turn"]]])
                try emit(["method": "item/agentMessage/delta", "params": ["threadId": "mock-thread", "delta": "test"]])
                try emit(["id": 1000, "method": "item/fileChange/requestApproval", "params": ["threadId": "mock-thread"]])
            case "turn/interrupt":
                let turn = ["id": "mock-turn", "status": "interrupted"]
                try emit(["method": "turn/completed", "params": ["threadId": "mock-thread", "turn": turn]])
                try emit(["id": id, "result": [:]])
            case "": break
            default: try emit(["id": id, "result": [:]])
            }
        }
    }

    @MainActor static func taskTests() async throws {
        let temp = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        let store = CodexStore(directory: temp)
        guard let executable = Bundle.main.executableURL else { fatalError("Missing test binary") }
        store.rpc.executable = executable.path
        defer { store.stop() }
        let id = UUID().uuidString.lowercased()
        let path = "/api/tasks/" + id
        let body: JSONObject = ["thread_id": NSNull(), "request_id": id, "text": "mock", "project": "standalone"]
        let started = await store.handle(method: "POST", path: "/api/tasks", query: [:], body: body, deviceID: "A")
        precondition(started.1.string("thread_id") == "mock-thread")
        for _ in 0..<100 {
            if store.tasks[id]?.status == "approval" { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        let duplicate = await store.handle(method: "POST", path: "/api/tasks", query: [:], body: body, deviceID: "A")
        precondition(duplicate.1.string("status") == "approval" && duplicate.1.string("text") == "test")
        let denied = await store.handle(method: "GET", path: path, query: [:], body: [:], deviceID: "B")
        precondition(denied.0 == 404)
        let approved = await store.handle(method: "POST", path: path + "/approve", query: [:], body: ["decision": "decline"], deviceID: "A")
        precondition(approved.1.string("status") == "running")
        let stopped = await store.handle(method: "POST", path: path + "/stop", query: [:], body: [:], deviceID: "A")
        precondition(stopped.1.string("status") == "interrupted")
        let restarted = CodexStore(directory: temp)
        let unknown = await restarted.handle(method: "GET", path: path, query: [:], body: [:], deviceID: "A")
        precondition(unknown.1.string("status") == "unknown" && unknown.1.string("thread_id") == "mock-thread")
        print("Mock task submit, ownership, approval, stop and recovery passed")
    }
}
