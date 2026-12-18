import SwiftUI

struct Console: View {
    @ObservedObject var model: Status
    enum Page: String, CaseIterable {
        case overview = "额度概览", bridge = "设备桥接", sessions = "Codex 会话", asr = "语音 ASR", settings = "全局配置"
        var icon: String {
            switch self {
            case .overview: return "chart.bar"
            case .bridge: return "point.3.connected.trianglepath.dotted"
            case .sessions: return "terminal"
            case .asr: return "waveform"
            case .settings: return "gearshape"
            }
        }
    }

    @State private var manage = false

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 32, height: 32)
                    Text("Cindy Status").font(.headline)
                }.padding(.bottom, 16)
                ForEach(Page.allCases, id: \.self) { item in
                    Button { model.page = item } label: {
                        HStack(spacing: 9) {
                            Image(systemName: item.icon).frame(width: 19)
                            Text(item.rawValue)
                            Spacer()
                        }
                        .padding(9)
                        .background(model.page == item ? Color.accentColor.opacity(0.17) : .clear, in: RoundedRectangle(cornerRadius: 7))
                        .contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                Spacer()
                Text("\(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "") · Build \(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "")")
                    .foregroundStyle(.secondary).font(.caption)
            }
            .padding(16).frame(width: 176).background(.bar)
            Divider()
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(model.page.rawValue).font(.title2.bold())
                    Spacer()
                    if model.page == .overview {
                        if model.loading { ProgressView().controlSize(.small) }
                        Button("刷新", systemImage: "arrow.clockwise", action: model.refresh)
                            .disabled(model.loading).keyboardShortcut("r")
                        if !model.preferences.magpieEnabled {
                            Button(model.accounts.isEmpty ? "添加账号" : "管理账号", systemImage: "person.badge.plus") { manage = true }
                                .buttonStyle(.borderedProminent)
                        }
                    }
                }
                switch model.page {
                case .overview: overview
                case .bridge: BridgeView(store: model.bridge)
                case .sessions: CodexView()
                case .asr: ASRView(bridge: model.bridge)
                case .settings: options
                }
            }
            .padding(22).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(minWidth: 800, minHeight: 540)
        .sheet(isPresented: $manage) {
            DirectAccountsView(store: model.direct)
        }
    }

    @ViewBuilder private var overview: some View {
        HStack {
            Text((model.preferences.magpieEnabled ? "Magpie" : "直连模式") + " · \(model.accounts.count) 个账号")
            Spacer()
            if let date = model.lastSync { Text("上次同步 " + date.formatted(date: .omitted, time: .standard)) }
        }.foregroundStyle(.secondary)
        if model.failed {
            Label("无法读取 Magpie 网关，请检查本机网关是否已启动。已有数据可能过期。", systemImage: "exclamationmark.triangle")
                .foregroundStyle(.orange)
        } else if model.accounts.isEmpty && !model.loading {
            ContentUnavailableView(model.preferences.magpieEnabled ? "等待 Magpie 供应商" : "连接你的 AI 工具",
                systemImage: "person.crop.circle.badge.plus",
                description: Text(model.preferences.magpieEnabled ? "请在 Magpie 中添加账号并刷新额度。" : "点击「添加账号」，选择本机已登录的账号或手动配置凭据。"))
        }
        ScrollView {
            LazyVStack(spacing: 12) {
                ForEach(model.accounts) { row in
                    AccountCard(row: row, model: model)
                }
            }
        }
    }

    private var options: some View {
        Form {
            Section("额度来源") {
                Toggle("Magpie 模式", isOn: $model.preferences.magpieEnabled)
                Text(model.preferences.magpieEnabled
                     ? "从本机 Magpie 网关同步账号。关闭后恢复直连账号及其配置。"
                     : "使用本机已登录的账号或手动添加的凭据。开启 Magpie 后由 Magpie 管理账号。")
                    .foregroundStyle(.secondary)
            }
            Section("灵动岛") {
                Toggle("显示灵动岛", isOn: $model.preferences.enabled)
                Toggle("刘海屏不显示", isOn: $model.preferences.hideOnNotch)
                Picker("显示器", selection: $model.preferences.displayID) {
                    Text("自动选择主屏").tag(Int?.none)
                    ForEach(model.screens, id: \.displayId) { screen in
                        Text("显示器 \(screen.displayId)" + (screen.isMain ? "（主屏）" : "") + (screen.hasNotch ? " · 刘海屏" : ""))
                            .tag(Optional(screen.displayId))
                    }
                    if let saved = model.preferences.displayID, !model.screens.contains(where: { $0.displayId == saved }) {
                        Text("显示器 \(saved)（未连接）").tag(Optional(saved))
                    }
                }
                Toggle("自动适应内容宽度", isOn: Binding(
                    get: { model.preferences.customWidth == nil },
                    set: { model.preferences.customWidth = $0 ? nil : 420 }
                ))
                if let width = model.preferences.customWidth {
                    Stepper("胶囊宽度  \(Int(width)) pt", value: Binding(
                        get: { model.preferences.customWidth ?? width },
                        set: { model.preferences.customWidth = $0 }
                    ), in: 180...1000, step: 10)
                }
                Button("恢复居中") { model.preferences.center = 0.5 }
                Text("灵动岛最多显示 5 个账号，隐藏的账号仍在额度概览中显示。").foregroundStyle(.secondary)
            }
            Section("自动刷新") {
                Picker("刷新间隔", selection: $model.preferences.interval) {
                    ForEach(Set([60, 180, 300, 600, model.preferences.interval]).sorted(), id: \.self) {
                        Text($0 % 60 == 0 ? "\($0 / 60) 分钟" : "\($0) 秒").tag($0)
                    }
                }
            }
            Section("关于与数据") {
                Text("关闭控制台后，应用会继续在菜单栏运行。手动输入的密钥保存在 macOS 钥匙串。")
                HStack {
                    Link("项目主页", destination: URL(string: "https://github.com/tongfei11/cindy-status")!)
                    Link("Cindy", destination: URL(string: "https://github.com/makecindy/cindy")!)
                    Link("Magpie", destination: URL(string: "https://github.com/yetone/magpie")!)
                }
            }
        }.formStyle(.grouped)
    }
}

private struct AccountCard: View {
    let row: QuotaAccount
    @ObservedObject var model: Status
    private var hidden: Bool { model.preferences.hidden.contains(row.key) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                if let icon = NSImage(data: Data(Brand.svg(row).utf8)) {
                    Image(nsImage: icon).resizable().frame(width: 24, height: 24)
                        .padding(5).background(Color(white: 0.14), in: RoundedRectangle(cornerRadius: 8))
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.name).font(.headline).lineLimit(1).truncationMode(.middle)
                    Text(Services.name(row.provider) + (row.plan == Services.name(row.provider) ? "" : "  " + row.plan)).foregroundStyle(.secondary).font(.caption)
                }
                Spacer()
                if let url = Services.dashboard(row.provider) { Link("官网", destination: url) }
                if !row.active { Text("已暂停").foregroundStyle(.secondary) }
                else if row.stale && row.hasReading { Text("缓存").foregroundStyle(.orange) }
                else if row.status == "refreshing" { ProgressView().controlSize(.small) }
                if row.active && row.hasReading && !hidden && !model.visible.contains(where: { $0.id == row.id }) { Text("超出 5 个").font(.caption) }
                Button {
                    if hidden { model.preferences.hidden.remove(row.key) }
                    else { model.preferences.hidden.insert(row.key) }
                } label: {
                    Image(systemName: hidden ? "eye.slash" : "eye").frame(width: 24)
                }.help(hidden ? "恢复灵动岛显示" : "从灵动岛隐藏")
            }
            ForEach(row.windows.indices, id: \.self) { i in
                let meter = row.windows[i]
                HStack {
                    Text(meter.label).frame(width: 105, alignment: .leading)
                    ProgressView(value: meter.percent, total: 100).tint(meter.percent < 15 ? .red : .accentColor)
                    Text("\(Int(meter.percent.rounded()))%").monospacedDigit().frame(width: 46, alignment: .trailing)
                }
                if !meter.detail.isEmpty { Text(meter.detail).font(.caption) }
                if let reset = meter.reset {
                    Text("重置时间 " + reset.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let error = row.error { Text(error).font(.caption).foregroundStyle(.orange) }
            if !row.note.isEmpty { Text(row.note).font(.caption).foregroundStyle(.secondary) }
            if !row.balance.isEmpty { Text("余额 " + row.balance) }
            if let readAt = row.readAt {
                Text("数据时间 " + readAt.formatted(date: .abbreviated, time: .standard)).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(16).background(.background, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(.quaternary))
    }
}
