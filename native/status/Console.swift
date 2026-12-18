import SwiftUI

struct Console: View {
    @ObservedObject var model: Status
    @State private var settings = false

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                Label("Cindy Status", systemImage: "gauge.with.dots.needle.67percent")
                    .font(.headline).padding(.bottom, 22)
                navigation("额度概览", "chart.bar", false)
                navigation("全局配置", "gearshape", true)
                Spacer()
                Text("Swift · " + (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""))
                    .foregroundStyle(.secondary).font(.caption)
            }
            .padding(16).frame(width: 170).background(.bar)
            Divider()
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(settings ? "全局配置" : "额度概览").font(.title2.bold())
                    Spacer()
                    if !settings {
                        if model.loading { ProgressView().controlSize(.small) }
                        Button("刷新", systemImage: "arrow.clockwise", action: model.refresh)
                            .disabled(model.loading).keyboardShortcut("r")
                    }
                }
                if settings { options } else { overview }
            }
            .padding(22).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(minWidth: 680, minHeight: 430)
    }

    private func navigation(_ title: String, _ symbol: String, _ value: Bool) -> some View {
        Button { settings = value } label: {
            HStack {
                Image(systemName: symbol).frame(width: 20)
                Text(title)
                Spacer()
            }
            .padding(8).background(settings == value ? Color.accentColor.opacity(0.17) : .clear,
                                   in: RoundedRectangle(cornerRadius: 7))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    @ViewBuilder private var overview: some View {
        HStack {
            Text("Magpie · \(model.accounts.count) 个账号")
            Spacer()
            if let date = model.lastSync { Text("上次同步 " + date.formatted(date: .omitted, time: .standard)) }
        }.foregroundStyle(.secondary)
        if model.failed {
            Label("无法读取 Magpie 网关，请检查本机网关是否已启动。已有数据可能过期。", systemImage: "exclamationmark.triangle")
                .foregroundStyle(.orange)
        } else if model.accounts.isEmpty && !model.loading {
            Text("暂无额度数据，请在 Magpie 中添加账号。").foregroundStyle(.secondary)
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
                Button("恢复居中") { model.preferences.center = 0.5 }
                Text("灵动岛最多显示 5 个账号，隐藏的账号仍在额度概览中显示。").foregroundStyle(.secondary)
            }
            Section("Magpie") {
                Picker("刷新间隔", selection: $model.preferences.interval) {
                    ForEach(Set([30, 60, 120, 300, 600, model.preferences.interval]).sorted(), id: \.self) {
                        Text("\($0) 秒").tag($0)
                    }
                }
                Text("账号由 Magpie 管理。Swift 预览版的显示设置单独保存。").foregroundStyle(.secondary)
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
                    Text(row.provider + "  " + row.plan).foregroundStyle(.secondary).font(.caption)
                }
                Spacer()
                if row.stale { Text("缓存").foregroundStyle(.orange) }
                if !hidden && !model.visible.contains(where: { $0.id == row.id }) { Text("超出 5 个").font(.caption) }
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
            if !row.balance.isEmpty { Text("余额 " + row.balance) }
            if let readAt = row.readAt {
                Text("数据时间 " + readAt.formatted(date: .abbreviated, time: .standard)).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(16).background(.background, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(.quaternary))
    }
}
