import AppKit
import SwiftUI

struct Preferences: Codable {
    var enabled = true
    var hideOnNotch = true
    var displayID: Int?
    var center = 0.5
    var hidden = Set<String>()
    var interval = 60

    static func load() -> Self {
        if let data = UserDefaults.standard.data(forKey: "preferences"),
           let saved = try? JSONDecoder().decode(Self.self, from: data) { return saved }
        var result = Self()
        let url = URL.applicationSupportDirectory.appending(path: "Cindy Status/settings.json")
        guard let data = try? Data(contentsOf: url),
              let root = try? JSONSerialization.jsonObject(with: data) as? JSONObject else { return result }
        let island = root["island"] as? JSONObject ?? [:]
        result.enabled = island["enabled"] as? Bool ?? true
        result.hideOnNotch = island["hideOnNotch"] as? Bool ?? true
        result.displayID = island["displayId"] as? Int
        result.center = island.number("centerXRatio") ?? 0.5
        result.interval = max(30, root["refreshSeconds"] as? Int ?? 60)
        if let magpie = root["magpie"] as? JSONObject {
            result.hidden = Set(magpie["hidden"] as? [String] ?? [])
        }
        return result
    }

    func target(_ screens: [AgentIslandScreenMetrics]) -> AgentIslandScreenMetrics? {
        if let saved = screens.first(where: { $0.displayId == displayID }) {
            return hideOnNotch && saved.hasNotch ? nil : saved
        }
        let available = screens.filter { !hideOnNotch || !$0.hasNotch }
        return available.first(where: \.isMain) ?? available.first
    }
}

enum Brand {
    static let logos: [String: String] = {
        guard let url = Bundle.main.url(forResource: "logos", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }()

    static func svg(_ row: QuotaAccount) -> String {
        let base = logos[row.provider] ?? logos["?"] ?? ""
        guard let badge = row.badge else { return base }
        let colors = ["#22c55e", "#38bdf8", "#f97316", "#a855f7", "#ef4444"]
        let color = colors[(badge - 1) % colors.count]
        let marker = """
        <circle cx="22" cy="22" r="6" fill="\(color)"/>
        <text x="22" y="25" text-anchor="middle" fill="white" font-size="9" font-weight="bold">\(badge)</text>
        """
        return base.replacingOccurrences(of: "</svg>", with: marker + "</svg>")
    }
}

@MainActor
final class Status: NSObject, NSApplicationDelegate, ObservableObject {
    @Published var preferences = Preferences.load() {
        didSet {
            guard !testing else { return }
            UserDefaults.standard.set(try? JSONEncoder().encode(preferences), forKey: "preferences")
            if oldValue.interval != preferences.interval { schedule() }
            drawIsland()
        }
    }
    @Published var accounts: [QuotaAccount] = []
    @Published var screens: [AgentIslandScreenMetrics] = []
    @Published var loading = false
    @Published var failed = false
    @Published var lastSync: Date?
    private let gateway = Magpie()
    private let island = AgentIslandDisplayControllerManager()
    private var tray: NSStatusItem?
    private var window: NSWindow?
    private var timer: Timer?
    private let testing = CommandLine.arguments.contains("--smoke-test")
    var visible: [QuotaAccount] { Array(accounts.lazy.filter { !self.preferences.hidden.contains($0.key) }.prefix(5)) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        island.onEvent = { [weak self] payload in
            guard payload.string("type") == "layout", let ratio = payload.number("centerXRatio") else { return }
            DispatchQueue.main.async { self?.preferences.center = ratio }
        }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        tray = item
        item.button?.image = NSImage(systemSymbolName: "gauge.with.dots.needle.67percent", accessibilityDescription: "Cindy Status")
        let menu = NSMenu()
        for (label, action, key) in [("额度控制台", #selector(show), ""), ("刷新额度", #selector(refresh), "r"), ("退出", #selector(quit), "q")] {
            menu.addItem(withTitle: label, action: action, keyEquivalent: key).target = self
        }
        item.menu = menu
        NotificationCenter.default.addObserver(self, selector: #selector(displaysChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(displaysChanged), name: NSWorkspace.didWakeNotification, object: nil)
        updateScreens()
        show()
        schedule()
        refresh()
    }

    @objc private func displaysChanged() {
        NSObject.cancelPreviousPerformRequests(withTarget: self, selector: #selector(updateScreens), object: nil)
        perform(#selector(updateScreens), with: nil, afterDelay: 0.2)
    }

    @objc private func updateScreens() {
        screens = AgentIslandScreenMetricsProvider.allMetrics()
        drawIsland()
    }

    private func schedule() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(timeInterval: Double(preferences.interval), target: self,
                                     selector: #selector(refresh), userInfo: nil, repeats: true)
    }

    @objc func show() {
        if window == nil {
            let panel = NSWindow(contentViewController: NSHostingController(rootView: Console(model: self)))
            panel.title = "Cindy Status"
            panel.isReleasedWhenClosed = false
            panel.setContentSize(NSSize(width: 800, height: 570))
            panel.center()
            window = panel
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    @objc func quit() { NSApp.terminate(nil) }

    @objc func refresh() {
        guard !loading else { return }
        loading = true
        Task {
            do {
                accounts = try await gateway.load(refreshDeferred: !testing)
                lastSync = Date()
                failed = false
            } catch { failed = true }
            loading = false
            drawIsland()
            if testing {
                try? await Task.sleep(for: .milliseconds(650))
                print("accounts=\(accounts.count) visible=\(visible.count) displays=\(screens.count) failed=\(failed) logos=\(Brand.logos.count)")
                exit(failed || screens.isEmpty || Brand.logos.isEmpty ? 1 : 0)
            }
        }
    }

    private func drawIsland() {
        guard preferences.enabled, let screen = preferences.target(screens), !visible.isEmpty else {
            island.closeAll()
            return
        }
        let rows = visible
        let values = rows.map { $0.compact.contains("%") ? $0.windows.map(\.percent).min() : nil }
        let lowest = values.compactMap { $0 }.min().flatMap { values.firstIndex(of: $0) }
        var state = AgentIslandDisplayState.empty
        let items = rows.enumerated().map { index, row -> AgentIslandQuotaItem in
            let text = row.compact
            let width = text.reduce(1.0) { $0 + ($1.isASCII ? 7 : 11) }
            let value = values[index] ?? 100
            return AgentIslandQuotaItem(id: row.id, logoSvg: Brand.svg(row), text: text,
                level: value < 15 ? "error" : value < 30 ? "warn" : "normal", stale: failed || row.stale,
                accessibilityLabel: row.name + " 剩余 " + text, lowest: index == lowest, width: width + 17, textWidth: width)
        }
        state.quota = items
        func span(_ slice: ArraySlice<AgentIslandQuotaItem>) -> Double {
            slice.reduce(0) { $0 + $1.width } + Double(max(0, slice.count - 1) * 8)
        }
        let split = (items.count + 1) / 2
        let side = max(span(items.prefix(split)), span(items.dropFirst(split)))
        let content = screen.hasNotch && preferences.center == 0.5
            ? screen.notchWidth + 2 * (side + 11) : span(items[...]) + 26
        let b = screen.frame
        let width = min(b.width - 24, content + 80)
        let offset = screen.hasSystemIsland && preferences.center == 0.5 ? 350.0 : 0
        let x = max(0, min(b.width - width, b.width * preferences.center + offset - width / 2))
        let frame = AgentIslandCarrierFrame(x: b.x + x, y: 0, width: width, height: 640,
            displayId: screen.displayId, displayBounds: b, contentWidth: content)
        island.apply(state: state, frames: [frame])
    }
}

@MainActor func runNativeStatus() {
    let app = NSApplication.shared
    let delegate = Status()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
}
