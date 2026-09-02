import Foundation

enum DiskSession {
    static let group = "group.com.vbrajon.drive"

    static var dir: URL {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    }

    static var file: URL { dir.appendingPathComponent("disk-session.json") }

    static func save(_ json: [String: Any]) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let data = try? JSONSerialization.data(withJSONObject: json) else { return }
        try? data.write(to: file, options: .atomic)
    }

    static func load() -> [String: Any]? {
        guard let data = try? Data(contentsOf: file),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return json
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
