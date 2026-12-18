import Foundation

struct Preferences: Codable {
    var enabled = true
    var hideOnNotch = true
    var displayID: Int?
    var center = 0.5
    var hidden = Set<String>()
    var interval = 60
    // Optional fields also decode the 0019 settings, which predate mode switching.
    private(set) var magpieEnabled: Bool?
    var customWidth: Double?
    var magpie: Bool {
        get { magpieEnabled ?? false }
        set { magpieEnabled = newValue }
    }

    static func migrate(_ saved: Self?, legacy root: JSONObject, directHidden: Set<String>) -> Self {
        var result = saved ?? Self()
        if result.magpieEnabled == nil {
            let magpie = root["magpie"] as? JSONObject
            result.magpie = magpie?["enabled"] as? Bool ?? false
            result.hidden.formUnion(directHidden)
            if saved == nil { result.hidden.formUnion(magpie?["hidden"] as? [String] ?? []) }
        }
        guard saved == nil else { return result }
        let island = root["island"] as? JSONObject ?? [:]
        result.enabled = island["enabled"] as? Bool ?? true
        result.hideOnNotch = island["hideOnNotch"] as? Bool ?? true
        result.displayID = island["displayId"] as? Int
        result.center = min(1, max(0, island.number("centerXRatio") ?? 0.5))
        result.interval = min(3600, max(30, root["refreshSeconds"] as? Int ?? 60))
        return result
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
