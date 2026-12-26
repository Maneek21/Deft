import Foundation

/// What the person typed did not name a Deft address.
enum AddressError: String, Error {
    case empty
    case notHttps = "not_https"
    case invalid
}

/// The one server this phone is connected to, as `https://host[:port]`. Every decision about who may reach the bridge,
/// the keys or a notification compares against this. It is read by hand, not by a URL library, because libraries
/// disagree about odd addresses and the web view's own parser is a third opinion: what is odd is refused here.
struct Origin: Equatable, CustomStringConvertible {
    let scheme: String
    let host: String
    let port: Int?

    var description: String { "\(scheme)://\(label)" }

    /// For showing to a person: no `https://`.
    var label: String { host + (port.map { ":\($0)" } ?? "") }

    private init(scheme: String, host: String, port: Int?) {
        self.scheme = scheme
        self.host = host
        self.port = port
    }

    /// The origin of an absolute http(s) address, or nil when it is anything else or is written oddly.
    init?(_ url: String?) {
        guard let url, isPlain(url),
              let scheme = ["https", "http"].first(where: { asciiLowercase(url).hasPrefix("\($0)://") }) else { return nil }
        let authority = url.dropFirst(scheme.count + 3).prefix { !"/?#".contains($0) }
        let parts = authority.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        let host = asciiLowercase(parts.first ?? "")
        guard host.utf8.count <= 253,
              host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy(Origin.isHostLabel) else { return nil }
        guard parts.count == 2 else {
            self.init(scheme: scheme, host: host, port: nil)
            return
        }
        let digits = parts[1]
        guard (1...5).contains(digits.utf8.count), digits.utf8.allSatisfy({ (48...57).contains($0) }),
              let port = Int(digits), (1...65535).contains(port) else { return nil }
        self.init(scheme: scheme, host: host, port: port == (scheme == "https" ? 443 : 80) ? nil : port)
    }

    /// What the person typed on the first screen. Plain http only for this machine, and only in debug builds.
    static func typed(_ input: String, debug: Bool) throws -> Origin {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { throw AddressError.empty }
        let hasScheme = text.contains("://")
        guard let origin = Origin(hasScheme ? text : "https://\(text)"), hasScheme || origin.host.contains(".") else {
            throw AddressError.invalid
        }
        if origin.scheme == "http" && !(debug && origin.isLocal) { throw AddressError.notHttps }
        return origin
    }

    var isLocal: Bool { host == "localhost" || host == "10.0.2.2" }

    private static func isHostLabel(_ label: Substring) -> Bool {
        let bytes = Array(label.utf8)
        return (1...63).contains(bytes.count) && bytes.first != 45 && bytes.last != 45
            && bytes.allSatisfy { (48...57).contains($0) || (97...122).contains($0) || $0 == 45 }
    }
}

/// No space, control character or backslash: those are where parsers disagree.
private func isPlain(_ url: String) -> Bool {
    url.unicodeScalars.allSatisfy { $0.value > 0x20 && $0 != "\\" && $0.value != 0x7f }
}

/// Only A to Z change. Swift's own function also takes the Kelvin sign for a k.
private func asciiLowercase(_ text: some StringProtocol) -> String {
    String(decoding: text.utf8.map { (65...90).contains($0) ? $0 + 32 : $0 }, as: UTF8.self)
}

enum Destination: String {
    case inside, browser, blocked

    /// Where an address the page wants to go to opens: in the app, in the phone's own apps, or nowhere.
    init(_ url: String?, saved: Origin) {
        let origin = Origin(url)
        if origin == saved {
            self = .inside
        } else if origin != nil {
            self = .browser
        } else if let url = url.map(asciiLowercase), isPlain(url), url.hasPrefix("mailto:") || url.hasPrefix("tel:") {
            self = .browser
        } else {
            self = .blocked
        }
    }
}

/// What the app does when a page, or a frame in it, wants to go somewhere.
enum Step { case allow, cancel, here, browser, download }

/// Where the answer would be shown.
enum Target { case page, frame, newWindow }

/// - Parameters:
///   - fromFrame: a frame in the page asks, not the page itself.
///   - tappedLink: a person's own tap on a link is behind it.
///   - download: the link says that it is a file to save.
func step(to url: String?, saved: Origin, target: Target, fromFrame: Bool, tappedLink: Bool, download: Bool) -> Step {
    if target == .frame && !download {
        // A frame may show what the page's own policy allows.
        let scheme = url?.prefix { $0 != ":" }.lowercased() ?? ""
        return ["https", "http", "about", "blob", "data"].contains(scheme) ? .allow : .cancel
    }
    // Outside itself a frame may only open a link somebody tapped, and only a web page.
    if fromFrame && (!tappedLink || download || Origin(url)?.scheme != "https") { return .cancel }
    // A file the page made itself.
    if let url, url.hasPrefix("blob:\(saved)/") { return .download }
    switch Destination(url, saved: saved) {
    case .inside: return download ? .download : target == .newWindow ? .here : .allow
    case .browser: return .browser
    case .blocked: return .cancel
    }
}

/// The page a notification opens, or nil when its address would leave the saved server.
func notificationPage(_ url: String?, saved: Origin) -> String? {
    guard let url, isPlain(url) else { return nil }
    let page = url.hasPrefix("/") && !url.hasPrefix("//") ? "\(saved)\(url)" : url
    return Origin(page) == saved ? page : nil
}

/// Where a notification leads when it names no page of its own, the same as the web app's service worker.
let defaultPage = "/inbox?lane=needs_you"

/// Whether a call may use the bridge: the page itself, never a frame in it, on exactly the saved server.
func mayUseBridge(saved: Origin?, source: String?, isMainFrame: Bool) -> Bool {
    guard let saved else { return false }
    return isMainFrame && Origin(source) == saved
}
