import Foundation

/// The address the person chose.
enum Server {
    static var saved: Origin? {
        get { Origin(UserDefaults.standard.string(forKey: "origin")) }
        set { UserDefaults.standard.set(newValue?.description, forKey: "origin") }
    }

    /// The last server's data is still being removed. If the app ended in the middle, it goes on at the next start.
    static var clearing: Bool {
        get { UserDefaults.standard.bool(forKey: "clearing") }
        set { UserDefaults.standard.set(newValue, forKey: "clearing") }
    }

    /// The Keychain outlives a deleted app: what an earlier installation left there is not this one's.
    static func clearLeftovers() {
        guard !UserDefaults.standard.bool(forKey: "installed") else { return }
        PushStore.clear()
        UserDefaults.standard.set(true, forKey: "installed")
    }
}
