import SwiftUI
import SystemConfiguration

struct BridgeAddress: Identifiable {
    let label: String
    let address: String
    var id: String { address }

    static func isTailscale(_ ip: String) -> Bool {
        let octets = ip.split(separator: ".").compactMap { UInt8($0) }
        return octets.count == 4 && octets[0] == 100 && (64...127).contains(octets[1])
    }

    static func list(localOnly: Bool, port: UInt16) -> [Self] {
        if localOnly { return [Self(label: "仅本机", address: "127.0.0.1:\(port)")] }
        var hardware = [String: String]()
        for interface in SCNetworkInterfaceCopyAll() as? [SCNetworkInterface] ?? [] {
            if let name = SCNetworkInterfaceGetBSDName(interface) as String?,
               let type = SCNetworkInterfaceGetInterfaceType(interface) {
                if CFEqual(type, kSCNetworkInterfaceTypeIEEE80211) { hardware[name] = "Wi-Fi" }
                if CFEqual(type, kSCNetworkInterfaceTypeEthernet) { hardware[name] = "LAN" }
            }
        }
        var raw: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&raw) == 0, let head = raw else { return [] }
        defer { freeifaddrs(head) }
        var values = [String: Self]()
        for cursor in sequence(first: head, next: { $0.pointee.ifa_next }) {
            let entry = cursor.pointee
            guard let addr = entry.ifa_addr, addr.pointee.sa_family == AF_INET,
                  entry.ifa_flags & UInt32(IFF_UP) != 0, entry.ifa_flags & UInt32(IFF_LOOPBACK) == 0 else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let ip = String(cString: host)
            guard !["169.254.", "198.18.", "198.19.", "127."].contains(where: ip.hasPrefix) else { continue }
            let name = String(cString: entry.ifa_name)
            let label: String
            if isTailscale(ip) { label = "Tailscale" }
            else if name.hasPrefix("zt") || name.hasPrefix("feth") { label = "ZeroTier" }
            else if name.hasPrefix("utun") || name.hasPrefix("tun") { label = "VPN" }
            else if name.hasPrefix("bridge") || name.hasPrefix("vmnet") { label = "虚拟网络" }
            else { label = hardware[name] ?? name }
            values[ip] = Self(label: label, address: "\(ip):\(port)")
        }
        let order = ["Wi-Fi", "LAN", "Tailscale", "ZeroTier", "VPN", "虚拟网络"]
        return values.values.sorted {
            (order.firstIndex(of: $0.label) ?? 10, $0.address) < (order.firstIndex(of: $1.label) ?? 10, $1.address)
        }
    }

    static func tailscaleIP() -> String? {
        for path in ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
            where FileManager.default.isExecutableFile(atPath: path) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: path)
            process.arguments = ["status", "--json"]
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = FileHandle.nullDevice
            do { try process.run() } catch { continue }
            DispatchQueue.global().asyncAfter(deadline: .now() + 4) {
                if process.isRunning { process.terminate() }
            }
            let output = pipe.fileHandleForReading.readDataToEndOfFile()
            guard let json = try? JSONSerialization.jsonObject(with: output) as? JSONObject else { continue }
            guard json.string("BackendState") == "Running" else { return "" }
            return (json["TailscaleIPs"] as? [String])?.first(where: isTailscale) ?? ""
        }
        return nil
    }
}

struct BridgeView: View {
    @ObservedObject var store: BridgeStore
    @ObservedObject private var asr = ASRStore.shared
    @State private var enabled = false
    @State private var localOnly = false
    @State private var port = ""
    @State private var rename: BridgeDevice?
    @State private var name = ""
    @State private var revoke: BridgeDevice?
    @State private var expanded = false

    var body: some View {
        Form {
            Section("桥接服务") {
                Toggle("启用设备 HTTPS 桥接", isOn: $enabled)
                Picker("监听范围", selection: $localOnly) {
                    Text("局域网与 Tailscale（0.0.0.0）").tag(false)
                    Text("仅本机（127.0.0.1）").tag(true)
                }
                TextField("服务端口", text: $port)
                HStack {
                    Label(store.running ? "运行中 · \(store.settings.port)" : "已停止", systemImage: "circle.fill")
                        .foregroundStyle(store.running ? Color.green : .secondary)
                    Spacer()
                    Button("保存并应用") { store.save(enabled: enabled, localOnly: localOnly, port: port) }
                }
                if !store.issue.isEmpty { Text(store.issue).foregroundStyle(.red) }
                HStack {
                    Text("连接地址")
                    Spacer()
                    Button("刷新地址", action: store.refreshAddresses)
                }
                ForEach(store.addresses) { address in
                    LabeledContent(address.label) { copyable(address.address) }
                }
                LabeledContent("证书校验码") {
                    if store.verification.isEmpty { Text("启用后生成") } else { copyable(store.verification) }
                }
            }
            Section("配对设备") {
                Text("仅与可信设备配对。请核对两端证书校验码，配对后设备可读取额度、访问 Codex 会话并发起任务。")
                    .foregroundStyle(.secondary)
                if let pair = store.pairing {
                    HStack {
                        copyable(pair.formatted, value: pair.code)
                        Spacer()
                        Text(pair.expires, style: .timer).monospacedDigit().fixedSize()
                        Button("取消配对", action: store.cancelPairing)
                    }
                } else {
                    Button("生成配对码", action: store.startPairing).disabled(!store.running)
                }
                if store.devices.isEmpty { Text("暂无已配对设备").foregroundStyle(.secondary) }
                ForEach(store.devices) { device in deviceRow(device) }
            }
            Section {
                DisclosureGroup("Tailscale 跨网连接", isExpanded: $expanded) {
                    Link("在电脑与设备上安装 Tailscale 并加入同一网络", destination: URL(string: "https://tailscale.com/docs/install")!)
                    Link("检查设备是否已上线并完成审批", destination: URL(string: "https://login.tailscale.com/admin/machines")!)
                    Button("检测 Tailscale", action: store.checkTailscale)
                    if !store.tailscale.isEmpty { Text(store.tailscale).textSelection(.enabled) }
                    ForEach(store.devices.filter { $0.viaTailscale == true }) { device in
                        Text("\(device.name) · 最近通过 Tailscale 访问 · \(device.lastIp ?? "")")
                    }
                }
            }
            Section("对外提供能力") {
                Text("协议 v2 · 额度查询（含隐藏账号）、项目与会话、任务控制、按设备同步语音识别配置。")
                Text("语音密钥仅对已手动同步的设备可用。撤销配对后该设备将无法继续请求服务。").foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .onAppear {
            enabled = store.settings.enabled
            localOnly = store.settings.listen == "127.0.0.1"
            port = String(store.settings.port)
            store.refreshAddresses()
        }
        .alert("重命名设备", isPresented: Binding(get: { rename != nil }, set: { if !$0 { rename = nil } }), presenting: rename) { device in
            TextField("设备名称", text: $name)
            Button("取消", role: .cancel) {}
            Button("保存") { store.rename(device.id, to: name) }
        }
        .alert("撤销配对？", isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } }), presenting: revoke) { device in
            Button("撤销", role: .destructive) { store.revoke(device.id) }
            Button("取消", role: .cancel) {}
        } message: { Text("设备“\($0.name)”需要重新配对才能访问本机。") }
    }

    private func copyable(_ text: String, value: String? = nil) -> some View {
        HStack {
            Text(text).monospaced().textSelection(.enabled)
            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value ?? text, forType: .string)
            } label: { Image(systemName: "doc.on.doc") }.help("复制")
        }
    }

    private func deviceRow(_ device: BridgeDevice) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(device.name).fontWeight(.medium)
                Spacer()
                Button("重命名") { name = device.name; rename = device }
                Button("撤销", role: .destructive) { revoke = device }
            }
            if let last = device.lastSeenAt {
                Text((device.lastIp ?? "") + " · 最近访问 " + Date(timeIntervalSince1970: last / 1000).formatted())
                    .font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                Text(asr.model(id: device.id) ?? "尚未同步语音配置").font(.caption)
                Spacer()
                Button("同步 ASR") {
                    do { try asr.sync(id: device.id); store.issue = "" }
                    catch { store.issue = error.localizedDescription }
                }.disabled(!asr.configured)
            }
        }
    }
}
