import SwiftUI

struct DirectAccountsView: View {
    @ObservedObject var store: DirectStore
    @Environment(\.dismiss) private var dismiss
    @State private var found: [DirectLogin] = []
    @State private var scanning = false
    @State private var scanID = UUID()
    @State private var selected: DirectItem?
    @State private var removal: DirectItem?
    @State private var adding: String?
    @State private var message = ""
    @State private var addTask: Task<Void, Never>?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("账号管理").font(.title2.bold())
                Spacer()
                Button("手动添加", systemImage: "plus") { selected = DirectItem(provider: .codex, name: "") }
                Button("完成") { dismiss() }.keyboardShortcut(.defaultAction)
            }
            if !message.isEmpty { Text(message).foregroundStyle(.orange) }
            List {
                Section("已添加") {
                    if store.items.isEmpty { Text("从下方选择本机账号，或手动添加供应商。").foregroundStyle(.secondary) }
                    ForEach(store.items) { item in
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(item.name).lineLimit(1)
                                Text(item.provider.name + (item.requiresReentry ? " · 请重新输入旧版密钥" : ""))
                                    .font(.caption).foregroundStyle(item.requiresReentry ? Color.orange : Color.secondary)
                            }
                            Spacer()
                            Toggle("启用", isOn: Binding(get: { item.enabled }, set: { store.setEnabled(item, enabled: $0) }))
                                .toggleStyle(.switch).controlSize(.small)
                            Button("编辑") { selected = item }
                            Button("删除", role: .destructive) { removal = item }
                        }.padding(.vertical, 4)
                    }
                }
                Section {
                    if !scanning && found.isEmpty { Text("未发现已登录的本机账号。").foregroundStyle(.secondary) }
                    ForEach(found) { login in
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(login.item.name)
                                Text(login.item.credentialPath.isEmpty ? "复用本机 CLI 登录" : login.item.credentialPath)
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            }
                            Spacer()
                            if store.contains(login) { Text("已添加").foregroundStyle(.secondary) }
                            else {
                                Button(adding == login.id ? "验证中…" : "添加") { add(login) }.disabled(adding != nil)
                            }
                        }.padding(.vertical, 4)
                    }
                } header: {
                    HStack {
                        Text("本机账号")
                        if scanning { ProgressView().controlSize(.small) }
                        Spacer()
                        Button("重新扫描") { scanID = UUID() }.disabled(scanning || adding != nil)
                    }
                }
            }.buttonStyle(.borderless)
        }
        .padding(20).frame(width: 680, height: 530)
        .task(id: scanID) {
            scanning = true
            let worker = Task.detached(priority: .utility) { DirectLocal.scan() }
            let result = await withTaskCancellationHandler(operation: { await worker.value }, onCancel: { worker.cancel() })
            if !Task.isCancelled { found = result; scanning = false }
        }
        .onDisappear { addTask?.cancel() }
        .sheet(item: $selected) { item in DirectEditor(store: store, item: item) }
        .alert("删除账号？", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }), presenting: removal) { item in
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) {
                do { try store.remove(item); message = "" } catch { message = error.localizedDescription }
            }
        } message: { item in Text("将移除「\(item.name)」及在此保存的密钥。本机应用的登录状态不受影响。") }
    }

    private func add(_ login: DirectLogin) {
        adding = login.id
        message = ""
        addTask = Task {
            defer { adding = nil }
            let fresh = await Task.detached { try? DirectLocal.identify(login.item) }.value
            guard !Task.isCancelled, !store.contains(login) else { return }
            guard let fresh, fresh.fingerprint == login.fingerprint else {
                message = "登录状态已变化，请重新扫描后添加。"
                return
            }
            do { try store.save(fresh.item) } catch { message = error.localizedDescription }
        }
    }
}

private struct DirectEditor: View {
    @ObservedObject var store: DirectStore
    @State var item: DirectItem
    @Environment(\.dismiss) private var dismiss
    @State private var secret = ""
    @State private var clear = false
    @State private var message = ""
    private var existing: Bool { store.items.contains { $0.id == item.id } }

    var body: some View {
        VStack(alignment: .leading, spacing: 15) {
            Text(existing ? "编辑账号" : "手动添加").font(.title2.bold())
            Form {
                Picker("供应商", selection: $item.provider) {
                    ForEach(DirectProvider.allCases) { provider in Text(provider.name).tag(provider) }
                }
                .disabled(existing)
                .onChange(of: item.provider) { _, _ in
                    item.accountID = ""; item.credentialPath = ""; item.cliPath = ""; secret = ""; clear = false
                }
                TextField("显示名称", text: $item.name, prompt: Text(item.provider.name))
                if !item.provider.cliOnly {
                    SecureField("访问令牌 / API Key", text: $secret, prompt: Text(item.hasSecret ? "留空保留已有密钥" : "通过 macOS 钥匙串保存"))
                        .disabled(clear)
                    if item.requiresReentry { Text("旧版密钥未导入，请重新填写。").foregroundStyle(.orange) }
                    if item.provider.local && (item.hasSecret || item.requiresReentry) {
                        Toggle("移除手填密钥，改用本机登录", isOn: $clear)
                    }
                    if item.provider == .codex { TextField("ChatGPT 账号 ID", text: $item.accountID, prompt: Text("使用手填令牌时可选")) }
                }
                if item.provider.local {
                    HStack {
                        TextField(item.provider.pathLabel, text: $item.credentialPath, prompt: Text("留空使用本机默认登录"))
                        Button("选择…") {
                            let panel = NSOpenPanel()
                            panel.canChooseDirectories = item.provider.cliOnly
                            panel.canChooseFiles = !panel.canChooseDirectories
                            panel.showsHiddenFiles = true
                            if panel.runModal() == .OK, let url = panel.url { item.credentialPath = url.path }
                        }
                    }
                    if let cli = item.provider.cli {
                        HStack {
                            TextField("CLI 路径", text: $item.cliPath, prompt: Text("自动查找 " + cli))
                            Button("选择…") {
                                let panel = NSOpenPanel()
                                panel.showsHiddenFiles = true
                                if panel.runModal() == .OK, let url = panel.url { item.cliPath = url.path }
                            }
                        }
                    }
                    Text(item.provider.cliOnly ? "通过已登录的 CLI 查询额度，不发起模型对话。" : "优先使用已保存的令牌，未填写时读取本机登录。")
                        .foregroundStyle(.secondary)
                }
                Toggle("启用账号", isOn: $item.enabled)
            }.formStyle(.grouped)
            if !message.isEmpty { Text(message).foregroundStyle(.orange) }
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("保存") {
                    do { try store.save(item, secret: clear ? "" : secret, clear: clear); dismiss() }
                    catch { message = error.localizedDescription }
                }.keyboardShortcut(.defaultAction)
            }
        }.padding(20).frame(width: 580, height: 490)
    }
}
