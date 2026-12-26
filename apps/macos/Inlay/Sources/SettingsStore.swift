// SPDX-License-Identifier: Apache-2.0
import Foundation

/// App settings as the web core's `Settings` JSON. packages/host-api/src/settings.ts owns the schema;
/// `SettingsSchema` repeats it here, so that nothing else is ever stored (S8). fixtures/golden/settings.json
/// binds both.
final class SettingsStore {
    static let shared = SettingsStore(defaults: .standard)

    private let defaults: UserDefaults
    private let key = "live.inlay.settings"

    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    func current() -> [String: Any] {
        SettingsSchema.accepted(defaults.dictionary(forKey: key) ?? [:])
    }

    /// `editor.defaultMode` ("Open documents in"). Nil when it is not set, is `last` (the mode last
    /// used) or names no mode: the schema's owner validates what the web reads, so native does too.
    var defaultMode: ViewMode? {
        let editor = current()["editor"] as? [String: Any]
        return (editor?["defaultMode"] as? String).flatMap(ViewMode.init(rawValue:))
    }

    /// Deep-merges what the schema allows of `patch` into the stored settings and returns the result.
    @discardableResult
    func update(_ patch: [String: Any], groups: Set<String> = SettingsSchema.all) -> [String: Any] {
        let merged = Self.merge(current(), SettingsSchema.accepted(patch, groups: groups))
        defaults.set(merged, forKey: key)
        return merged
    }

    static func merge(_ base: [String: Any], _ patch: [String: Any]) -> [String: Any] {
        var out = base
        for (key, value) in patch {
            if let sub = value as? [String: Any], let existing = out[key] as? [String: Any] {
                out[key] = merge(existing, sub)
            } else {
                out[key] = value
            }
        }
        return out
    }
}

enum SettingsSchema {
    private indirect enum Rule {
        case one(of: [String])
        case number(ClosedRange<Double>)
        case count(ClosedRange<Double>)
        case truth
        case group([String: Rule])
    }

    private static let rules: [String: Rule] = [
        "theme": .one(of: ["system", "light", "dark"]),
        "editor": .group([
            "defaultMode": .one(of: ["last"] + ViewMode.allCases.map(\.rawValue)),
            "fontSize": .number(6...72),
            "largeDocumentSourceFallbackLines": .count(1...1_000_000_000),
        ]),
        "readView": .group(["allowNetworkByDefault": .truth]),
        "quickLook": .group(["runScripts": .truth]),
    ]

    static let all: Set<String> = Set(rules.keys)
    /// What the editor's page may change. The rest decides what documents may do, and the editor shows
    /// documents: that is for the settings window.
    static let editor: Set<String> = ["theme", "editor"]

    /// What is left of `patch`: unknown keys, wrong types and values out of range go one by one.
    static func accepted(_ patch: [String: Any], groups: Set<String> = all) -> [String: Any] {
        accepted(patch, by: rules.filter { groups.contains($0.key) })
    }

    private static func accepted(_ patch: [String: Any], by rules: [String: Rule]) -> [String: Any] {
        patch.reduce(into: [:]) { out, entry in
            if let rule = rules[entry.key], let value = accepted(entry.value, by: rule) { out[entry.key] = value }
        }
    }

    private static func accepted(_ value: Any, by rule: Rule) -> Any? {
        switch rule {
        case .one(let names):
            return (value as? String).flatMap { names.contains($0) ? $0 : nil }
        case .number(let range):
            return number(value).flatMap { range.contains($0.doubleValue) ? $0 : nil }
        case .count(let range):
            return number(value).flatMap { range.contains($0.doubleValue) && $0.doubleValue.rounded() == $0.doubleValue ? $0 : nil }
        case .truth:
            return isTruth(value) ? value : nil
        case .group(let rules):
            guard let group = (value as? [String: Any]).map({ accepted($0, by: rules) }), !group.isEmpty else { return nil }
            return group
        }
    }

    /// Foundation takes `true` for 1 and 1 for `true`; JavaScript does not.
    private static func isTruth(_ value: Any) -> Bool { CFGetTypeID(value as CFTypeRef) == CFBooleanGetTypeID() }
    private static func number(_ value: Any) -> NSNumber? { isTruth(value) ? nil : value as? NSNumber }
}
