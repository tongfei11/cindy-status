import AppKit
import SwiftUI
import Combine

extension AgentIslandScreenMetrics: IslandScreen {}

extension Preferences {
    static func load() -> Self {
        let defaults = UserDefaults.standard
        let saved = defaults.data(forKey: "preferences").flatMap { try? JSONDecoder().decode(Self.self, from: $0) }
        if let saved, saved.magpieEnabled != nil { return saved }
        let url = URL.applicationSupportDirectory.appending(path: "Cindy Status/settings.json")
        let root = (try? JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? JSONObject) ?? [:]
        return migrate(saved, legacy: root, directHidden: DirectStore.legacyHiddenIds(root: root))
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
            if oldValue.magpie != preferences.magpie { changeSource() }
            else { drawIsland() }
        }
    }
    @Published var page = Console.Page.overview
    @Published var accounts: [QuotaAccount] = []
    @Published var screens: [AgentIslandScreenMetrics] = []
    @Published var loading = false
    @Published var failed = false
    @Published var lastSync: Date?
    private static func makeDirectStore() -> DirectStore {
        guard CommandLine.arguments.contains("--smoke-test") else { return DirectStore() }
        let name = "app.cindystatus.smoke." + UUID().uuidString
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        return DirectStore(defaults: defaults)
    }
    let direct = Status.makeDirectStore()
    let bridge = BridgeStore()
    private var directUpdates: AnyCancellable?
    private var operation: Task<Void, Never>?
    private var generation = 0
    private let gateway = Magpie()
    private let island = AgentIslandDisplayControllerManager()
    private var tray: NSStatusItem?
    private var window: NSWindow?
    private var timer: Timer?
    private let testing = CommandLine.arguments.contains("--smoke-test")
    var visible: [QuotaAccount] { preferences.visibleRows(accounts) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        island.onEvent = { [weak self] payload in
            guard payload.string("type") == "layout", let ratio = payload.number("centerXRatio") else { return }
            DispatchQueue.main.async {
                guard let self else { return }
                var updated = self.preferences
                updated.center = ratio
                if let width = payload.number("contentWidth"), let old = self.renderedWidth, abs(width - old) > 1 {
                    updated.customWidth = min(1000, max(180, width))
                }
                self.preferences = updated
            }
        }
        // An accessory application has no default Edit menu for text fields and sheets.
        let mainMenu = NSMenu()
        let applicationItem = NSMenuItem()
        let applicationMenu = NSMenu(title: "Cindy Status")
        applicationMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        applicationMenu.addItem(withTitle: "退出", action: #selector(quit), keyEquivalent: "q").target = self
        applicationItem.submenu = applicationMenu
        mainMenu.addItem(applicationItem)
        let edit = NSMenu(title: "编辑")
        for (title, key, selector) in [("撤销", "z", "undo:"), ("重做", "Z", "redo:"), ("剪切", "x", "cut:"),
                                       ("复制", "c", "copy:"), ("粘贴", "v", "paste:"), ("全选", "a", "selectAll:")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        let editItem = NSMenuItem()
        editItem.submenu = edit
        mainMenu.addItem(editItem)
        NSApp.mainMenu = mainMenu
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        tray = item
        item.button?.image = Self.trayImage
        item.button?.toolTip = "Cindy Status · AI 额度"
        let menu = NSMenu()
        for (label, action, key) in [("额度控制台", #selector(show), ""), ("刷新额度", #selector(refresh), "r"), ("退出", #selector(quit), "q")] {
            menu.addItem(withTitle: label, action: action, keyEquivalent: key).target = self
        }
        item.menu = menu
        NotificationCenter.default.addObserver(self, selector: #selector(displaysChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(wake), name: NSWorkspace.didWakeNotification, object: nil)
        directUpdates = direct.$accounts.sink { [weak self] rows in
            guard let self, !self.preferences.magpie else { return }
            self.accounts = rows
            self.drawIsland()
        }
        if !testing {
            UserDefaults.standard.set(try? JSONEncoder().encode(preferences), forKey: "preferences")
            bridge.usage = { [weak self] legacy, query in
                guard let self else { return [:] }
                return Usage.payload(self.accounts, legacy: legacy, query: query, failed: self.failed, lastSync: self.lastSync)
            }
            bridge.refreshQuotas = { [weak self] in await self?.refreshForBridge() }
            bridge.start()
        }
        updateScreens()
        if testing {
            let view = NSHostingController(rootView: Console(model: self))
            window = NSWindow(contentViewController: view)
            window?.setContentSize(NSSize(width: 940, height: 660))
            window?.contentView?.layoutSubtreeIfNeeded()
        } else { show() }
        if !testing { schedule() }
        refresh()
    }

    private static let trayImage: NSImage = {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            let center = NSPoint(x: 9, y: 9)
            NSColor.black.withAlphaComponent(0.22).setStroke()
            let track = NSBezierPath(ovalIn: NSRect(x: 2.6, y: 2.6, width: 12.8, height: 12.8))
            track.lineWidth = 2
            track.stroke()
            NSColor.black.set()
            let arc = NSBezierPath()
            arc.appendArc(withCenter: center, radius: 6.4, startAngle: 90, endAngle: -180, clockwise: true)
            arc.lineCapStyle = .round
            arc.lineWidth = 2.6
            arc.stroke()
            NSBezierPath(ovalIn: NSRect(x: 6.75, y: 6.75, width: 4.5, height: 4.5)).fill()
            return true
        }
        image.isTemplate = true
        return image
    }()

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        show()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        operation?.cancel()
        if !testing {
            bridge.stop()
        }
        island.closeAll()
    }

    @objc private func wake() {
        displaysChanged()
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
            panel.setContentSize(NSSize(width: 940, height: 660))
            panel.center()
            window = panel
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    @objc func quit() { NSApp.terminate(nil) }

    private func changeSource() {
        generation += 1
        operation?.cancel()
        operation = nil
        direct.cancelRefresh()
        loading = false
        failed = false
        lastSync = nil
        accounts = preferences.magpie ? [] : direct.accounts
        drawIsland()
        refresh()
    }

    func refreshForBridge() async {
        refresh()
        await operation?.value
    }

    @objc func refresh() {
        guard !loading else { return }
        loading = true
        let current = generation
        operation = Task {
            guard current == generation else { return }
            if preferences.magpie {
                do {
                    let rows = try await gateway.load(refreshDeferred: !testing)
                    guard current == generation else { return }
                    accounts = rows
                    failed = false
                } catch {
                    guard current == generation else { return }
                    failed = true
                }
            } else if !testing {
                await direct.refresh()
                guard current == generation else { return }
                accounts = direct.accounts
            }
            if !failed { lastSync = Date() }
            loading = false
            drawIsland()
            if testing {
                for tab in Console.Page.allCases {
                    page = tab
                    try? await Task.sleep(for: .milliseconds(140))
                    window?.contentView?.layoutSubtreeIfNeeded()
                }
                CodexStore.shared.stop()
                print("pages=\(Console.Page.allCases.count) direct=\(direct.accounts.count) paired=\(bridge.devices.count)")
                print("accounts=\(accounts.count) visible=\(visible.count) displays=\(screens.count) failed=\(failed) logos=\(Brand.logos.count)")
                exit(failed || screens.isEmpty || Brand.logos.isEmpty ? 1 : 0)
            }
        }
    }

    private var renderedWidth: Double?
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
        let naturalWidth = screen.hasNotch && preferences.center == 0.5
            ? screen.notchWidth + 2 * (side + 11) : span(items[...]) + 26
        let b = screen.frame
        let content = min(b.width - 24, preferences.customWidth ?? min(naturalWidth, 1000))
        renderedWidth = content
        let width = min(b.width - 24, content + 80)
        let offset = screen.hasSystemIsland && preferences.center == 0.5 ? 350.0 : 0
        let x = max(0, min(b.width - width, b.width * preferences.center + offset - width / 2))
        let frame = AgentIslandCarrierFrame(x: b.x + x, y: b.y, width: width, height: 640,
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
