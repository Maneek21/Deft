import Foundation

/// The address the person chose.
enum Server {
    static var saved: Origin? {
        get { Origin(UserDefaults.standard.string(forKey: "origin")) }
        set { UserDefaults.standard.set(newValue?.description, forKey: "origin") }
    }

    /// The Keychain outlives a deleted app: what an earlier installation left there is not this one's.
    static func clearLeftovers() {
        guard !UserDefaults.standard.bool(forKey: "installed") else { return }
        PushStore.clear()
        UserDefaults.standard.set(true, forKey: "installed")
    }
}
