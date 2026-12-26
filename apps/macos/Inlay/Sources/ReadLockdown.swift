// SPDX-License-Identifier: Apache-2.0
import AppKit
import os
import WebKit

/// What the Read view takes from a document because no content security policy covers it (MH-12, ADR-0044).
@MainActor
enum ReadLockdown {
    /// Two features of WebKit connect without a load. `connect-src` says nothing about a peer connection, and
    /// WebKit does not know the `webrtc` directive. And a link connects to its host as it is pressed, also by
    /// a script and before the app is asked, so refusing the navigation comes too late; no rule list stops it.
    /// Only WebKit's own switches do, and these are not public.
    static let refusedFeatures = ["PeerConnectionEnabled", "LinkPreconnect"]
    /// Turned off as well where WebKit lets us. Not worth all scripts when it does not: the policy refuses
    /// beacons until the network is allowed, and then a page has `fetch`.
    private static let alsoRefused = "BeaconAPIEnabled"

    /// What this version of WebKit cannot be kept from. While there is anything, no document runs scripts:
    /// a new macOS brings a new WebKit, and a known way out must not open with it.
    static var missing: [String] = refuseFeatures(in: WKPreferences())

    /// What WebKit says can be turned on and off.
    static func offeredFeatures() -> [NSObject] {
        let list = NSSelectorFromString("_features")
        guard WKPreferences.responds(to: list) else { return [] }
        return (WKPreferences.self as AnyObject).perform(list)?.takeUnretainedValue() as? [NSObject] ?? []
    }

    /// Turns them off and returns the ones this version of WebKit does not offer to turn off, or that are
    /// still on afterwards. (`features` is another list only in tests.)
    @discardableResult
    static func refuseFeatures(in preferences: WKPreferences, of features: [NSObject]? = nil) -> [String] {
        let set = NSSelectorFromString("_setEnabled:forFeature:"), get = NSSelectorFromString("_isEnabledForFeature:")
        var missing = Set(refusedFeatures)
        if preferences.responds(to: set), preferences.responds(to: get) {
            typealias Setter = @convention(c) (AnyObject, Selector, ObjCBool, AnyObject) -> Void
            typealias Getter = @convention(c) (AnyObject, Selector, AnyObject) -> ObjCBool
            let turn = unsafeBitCast(preferences.method(for: set), to: Setter.self)
            let isOn = unsafeBitCast(preferences.method(for: get), to: Getter.self)
            for feature in features ?? offeredFeatures() where feature.responds(to: NSSelectorFromString("key")) {
                guard let key = feature.value(forKey: "key") as? String, missing.contains(key) || key == alsoRefused else { continue }
                turn(preferences, set, false, feature)
                if !isOn(preferences, get, feature).boolValue { missing.remove(key) }
            }
        }
        if !missing.isEmpty { log.error("WebKit has no switch for \(missing.sorted().joined(separator: ", "))") }
        return missing.sorted()
    }

    private static let log = Logger(subsystem: "live.inlay", category: "read")

    /// The second line for peer connections, should the switch go: the constructors leave the page. It is not
    /// enough alone, because a frame whose load is refused or waits keeps its first, empty document, where
    /// WebKit runs no such script. A script put in by the app is no way into the app: it has no handler.
    /// Beacons go here too, because they report a visit as the user leaves.
    static let script = WKUserScript(source: """
    for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
      Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
    }
    Object.defineProperty(Navigator.prototype, 'sendBeacon', { value: undefined, writable: false, configurable: false });
    """, injectionTime: .atDocumentStart, forMainFrameOnly: false)

    /// `<link rel=preconnect>` and `dns-prefetch` load nothing either, but the host, and whoever resolves
    /// its name, learns that somebody asked. WebKit files them under `ping`, with `<a ping>`;
    /// pictures, styles, scripts and `fetch` are other types and stay a matter of the policy.
    private static let hintRules = """
    [{ "trigger": { "url-filter": "^https?:", "resource-type": ["ping"] }, "action": { "type": "block" } }]
    """

    /// Compiled once for all views. Should WebKit ever refuse the rules, they count as missing.
    static var noHints = Task { @MainActor in await compile(hintRules) }

    static func compile(_ rules: String) async -> WKContentRuleList? {
        do {
            if let list = try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "inlay-read", encodedContentRuleList: rules) { return list }
            log.error("The rules against connection hints compile to nothing")
        } catch {
            log.error("The rules against connection hints do not compile: \(error.localizedDescription)")
        }
        missing.append("content rules")
        return nil
    }

    /// WebKit answers `execCommand('paste')` and `clipboard.readText()` with a menu under the pointer whose
    /// one item gives the script the clipboard. The script picks the moment, so a double click is enough to
    /// choose it. No page of the app needs that menu, whichever view asked: it closes before it can be used.
    static let refusesPasteMenus: Void = {
        _ = NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: nil) { note in
            nonisolated(unsafe) let menu = note.object as? NSMenu
            MainActor.assumeIsolated {
                guard let menu, menu.items.contains(where: { $0.identifier?.rawValue == pasteItem || $0.action == Selector((pasteItem)) }) else { return }
                // Not from here: tracking is only about to begin, and a cancel now is lost.
                nonisolated(unsafe) let pasteMenu = menu
                RunLoop.main.add(Timer(timeInterval: 0, repeats: false) { _ in MainActor.assumeIsolated { closeMenu(pasteMenu) } }, forMode: .common)
            }
        }
    }()

    /// Replaceable for tests: WebKit sometimes takes the menu away by itself, and then nobody could tell.
    static var closeMenu: (NSMenu) -> Void = { $0.cancelTrackingWithoutAnimation() }

    private static let pasteItem = "_web_grantDOMPasteAccess"
}

/// The user's last click or key press in a view. A script decides what a click does, so each is worth one
/// address, and only for a moment (S2, ADR-0044).
struct UserEvent {
    var lifetime: TimeInterval = 1
    private var time = -TimeInterval.infinity
    private var isSpent = true

    mutating func began(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        isSpent = false
        time = now
    }

    /// The mouse button is let go: the same click, however long it was held. AppKit gives the release to
    /// the view that had the press, so there is always one before it.
    mutating func mouseUp(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) { renew(at: now) }

    /// A key is let go. Its press may have gone to a sheet or to another window, so it only prolongs what is
    /// still good.
    mutating func keyUp(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if isAlive(at: now) { renew(at: now) }
    }

    /// Gives an unspent press its time again, never a second address.
    mutating func renew(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if !isSpent { time = now }
    }

    func isAlive(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool { !isSpent && now - time <= lifetime }

    mutating func take(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        defer { isSpent = true }
        return isAlive(at: now)
    }
}
