import Foundation
import Security
import os

// The page publishes the drive here for the shell's unattended work — backup on the charger, the
// overnight index, the Files replica. Two homes, neither readable off the disk:
//   keychain `secrets`  — mk, token, device code, WebDAV credentials. `AfterFirstUnlockThisDeviceOnly`:
//                          Secure Enclave, device-bound, never in a backup, readable by background tasks.
//                          Written only while "background" is on; off = Face ID is the only way in and
//                          nothing runs unattended.
//   disk-session.json    — entries, tomb, origin, version, flags: DRV1 under the mk, so the file says
//                          nothing without the keychain.
// Readers see one dictionary, as before: `load` puts the secrets back.
enum DiskSession {
    static let group = "group.com.vbrajon.drive"
    private static let secretKeys = ["mk", "token", "code"]
    private static let storeSecretKeys = ["user", "pass"]
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "session")

    // iOS: the app group, shared with the File Provider extension. macOS: the app's own support dir until it has one.
    static var dir: URL {
        #if os(macOS)
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Past")
        #else
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        #endif
    }

    static var file: URL { dir.appendingPathComponent("disk-session.json") }
    static var fpSnapshot: URL { dir.appendingPathComponent("fp-workingset.json") } // the extension's last working-set enumeration

    static var background: Bool {
        get { UserDefaults.standard.object(forKey: "background") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "background"); if !newValue { SecItemDelete(query() as CFDictionary) } }
    }

    static func save(_ json: [String: Any]) {
        var pub = json
        var secrets: [String: Any] = [:]
        for k in secretKeys { if let v = pub.removeValue(forKey: k) { secrets[k] = v } }
        if var store = pub["store"] as? [String: Any] {
            for k in storeSecretKeys { if let v = store.removeValue(forKey: k) { secrets[k] = v } }
            pub["store"] = store
        }
        guard let mk = (secrets["mk"] as? String).map(DriveStore.b64u), !mk.isEmpty else { return }
        if background, let data = try? JSONSerialization.data(withJSONObject: secrets) {
            var q = query()
            SecItemDelete(q as CFDictionary)
            q[kSecValueData as String] = data
            q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let st = SecItemAdd(q as CFDictionary, nil)
            if st != errSecSuccess { log.error("keychain add: \(st)") }
        }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let plain = try? JSONSerialization.data(withJSONObject: pub), let sealed = try? DriveCrypto.encrypt(mk: mk, plain: plain) else { return }
        try? sealed.write(to: file, options: .atomic)
    }

    static func load() -> [String: Any]? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        var q = query()
        if let clear = try? JSONSerialization.jsonObject(with: data) as? [String: Any], clear["mk"] != nil { // pre-keychain file: sealed once, or gone
            try? FileManager.default.removeItem(at: file)
            save(clear)
            return load()
        }
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let st = SecItemCopyMatching(q as CFDictionary, &out)
        if st != errSecSuccess { log.error("keychain read: \(st)"); return nil }
        guard let blob = out as? Data,
              var secrets = try? JSONSerialization.jsonObject(with: blob) as? [String: Any],
              let mk = (secrets["mk"] as? String).map(DriveStore.b64u),
              let plain = try? DriveCrypto.decrypt(mk: mk, input: data),
              var json = try? JSONSerialization.jsonObject(with: plain) as? [String: Any] else { return nil }
        var store = json["store"] as? [String: Any] ?? [:]
        for k in storeSecretKeys { if let v = secrets.removeValue(forKey: k) { store[k] = v } }
        if !store.isEmpty { json["store"] = store }
        for (k, v) in secrets { json[k] = v }
        return json
    }

    static func forget() {
        SecItemDelete(query() as CFDictionary)
        try? FileManager.default.removeItem(at: file)
    }

    private static func query() -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: "com.vbrajon.drive.session",
                                kSecAttrAccount as String: "secrets"]
        #if os(iOS)
        q[kSecAttrAccessGroup as String] = group // the File Provider extension reads it too
        #else
        q[kSecUseDataProtectionKeychain as String] = true
        #endif
        return q
    }

    // The extension wrote the journal (Files rename, delete, new file): the app, if open, refreshes now
    // instead of at its next 15 s tick. Darwin notifications cross the extension/app process line.
    static let journalChanged = "com.vbrajon.drive.journal"
    static func notifyJournal() {
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(journalChanged as CFString), nil, nil, true)
    }
}

// Pinned up-sync folders (security-scoped bookmarks). In the app group so the
// File Provider extension can drop a tree when its drive mirror is deleted.
enum DiskTrees {
    static var file: URL { DiskSession.dir.appendingPathComponent("trees.json") }

    static func load() -> [[String: Any]] {
        guard let data = try? Data(contentsOf: file),
              let t = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        return t
    }

    static func save(_ t: [[String: Any]]) {
        try? FileManager.default.createDirectory(at: DiskSession.dir, withIntermediateDirectories: true)
        guard let data = try? JSONSerialization.data(withJSONObject: t) else { return }
        try? data.write(to: file, options: .atomic)
    }
}
