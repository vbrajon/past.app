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
