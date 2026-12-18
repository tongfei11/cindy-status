import Foundation

struct Preferences: Codable {
    var enabled = true
    var hideOnNotch = true
    var displayID: Int?
    var center = 0.5
    var hidden = Set<String>()
    var interval = 60
    var magpieEnabled = false
    var customWidth: Double?

    static func load() -> Self {
        guard let data = UserDefaults.standard.data(forKey: "preferences"),
              let saved = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return saved
    }

    func visibleRows(_ rows: [QuotaAccount]) -> [QuotaAccount] {
        Array(rows.lazy.filter { $0.active && $0.hasReading && !hidden.contains($0.key) }.prefix(5))
    }

    func target<Screen: IslandScreen>(_ screens: [Screen]) -> Screen? {
        if let saved = screens.first(where: { $0.displayId == displayID }) {
            return hideOnNotch && saved.hasNotch ? nil : saved
        }
        let available = screens.filter { !hideOnNotch || !$0.hasNotch }
        return available.first(where: \.isMain) ?? available.first
    }
}


protocol IslandScreen {
    var displayId: Int { get }
    var isMain: Bool { get }
    var hasNotch: Bool { get }
}
