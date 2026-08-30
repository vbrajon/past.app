import FileProvider
import Foundation
import LocalAuthentication
import UniformTypeIdentifiers
import UIKit

final class FilesHost: NSObject, UIDocumentPickerDelegate {
    var emit: (String, String?, String?) -> Void = { _, _, _ in }
    private var pendingPick: String?
    private var bgTask = UIBackgroundTaskIdentifier.invalid
    private var bio: LAContext?
    private let defaults = UserDefaults.standard

    func handle(op: String, json: String, cbId: String) {
        DispatchQueue.global().async {
            do {
                let p = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] ?? [:]
                switch op {
                case "filesPickTree":
                    DispatchQueue.main.async { self.pickTree(cbId: cbId) }
                case "filesTrees":
                    self.ok(cbId, self.trees())
                case "filesList":
                    guard let treeId = p["treeId"] as? String else { throw self.err("treeId") }
                    self.ok(cbId, try self.list(treeId: treeId))
                case "filesRead":
                    let id = p["id"] as? String ?? ""
                    let offset = p["offset"] as? Int ?? 0
                    let length = p["length"] as? Int ?? -1
                    let data = try self.read(id: id, offset: offset, length: length)
                    self.ok(cbId, ["body": data.base64EncodedString()])
                case "filesDelete":
                    let ids = p["ids"] as? [String] ?? []
                    var n = 0
                    for id in ids { if (try? FileManager.default.removeItem(at: self.url(id))) != nil { n += 1 } }
                    self.ok(cbId, ["deleted": n])
                case "tempCreate":
                    let url = FileManager.default.temporaryDirectory.appendingPathComponent("drv-\(UUID().uuidString)")
                    FileManager.default.createFile(atPath: url.path, contents: Data())
                    self.ok(cbId, ["id": url.lastPathComponent])
                case "tempAppend":
                    let url = FileManager.default.temporaryDirectory.appendingPathComponent(p["id"] as? String ?? "")
                    let body = Data(base64Encoded: p["body"] as? String ?? "") ?? Data()
                    if let h = try? FileHandle(forWritingTo: url) { defer { try? h.close() }; try h.seekToEnd(); try h.write(contentsOf: body) }
                    self.ok(cbId, ["ok": true])
                case "tempPut":
                    try self.tempPut(p)
                    self.ok(cbId, ["ok": true])
                case "tempRm":
                    try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent(p["id"] as? String ?? ""))
                    self.ok(cbId, ["ok": true])
                case "publishDisk":
                    DiskSession.save(p)
                    NSFileProviderManager(for: NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("drive"), displayName: "Drive"))?.signalEnumerator(for: .rootContainer) { _ in }
                    self.ok(cbId, ["ok": true])
                case "bgStart":
                    DispatchQueue.main.async {
                        self.bgTask = UIApplication.shared.beginBackgroundTask(withName: p["title"] as? String) {
                            UIApplication.shared.endBackgroundTask(self.bgTask)
                            self.bgTask = .invalid
                        }
                    }
                    self.ok(cbId, ["ok": true])
                case "bgEnd":
                    DispatchQueue.main.async {
                        if self.bgTask != .invalid { UIApplication.shared.endBackgroundTask(self.bgTask); self.bgTask = .invalid }
                    }
                    self.ok(cbId, ["ok": true])
                case "deviceId":
                    self.ok(cbId, ["id": self.deviceId()])
                case "sessionSave":
                    Self.sessionSave(p)
                    self.ok(cbId, ["ok": true])
                case "sessionUnlock":
                    DispatchQueue.main.async { self.sessionUnlock(cbId: cbId) }
                default:
                    self.emit(cbId, nil, "unknown op: \(op)")
                }
            } catch {
                self.emit(cbId, nil, error.localizedDescription)
            }
        }
    }

    private func pickTree(cbId: String) {
        pendingPick = cbId
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        picker.delegate = self
        picker.allowsMultipleSelection = false
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController?.present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let cbId = pendingPick; pendingPick = nil
        guard let url = urls.first else { emit(cbId ?? "", nil, "cancelled"); return }
        let ok = url.startAccessingSecurityScopedResource()
        defer { if ok { url.stopAccessingSecurityScopedResource() } }
        guard let bookmark = try? url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil) else {
            emit(cbId ?? "", nil, "bookmark failed"); return
        }
        var trees = loadTrees()
        let name = url.lastPathComponent
        let treeId = url.absoluteString
        if !trees.contains(where: { ($0["treeId"] as? String) == treeId }) {
            trees.append(["treeId": treeId, "name": name, "bookmark": bookmark.base64EncodedString()])
            saveTrees(trees)
        }
        ok_(cbId, ["treeId": treeId, "name": name])
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let cbId = pendingPick; pendingPick = nil
        emit(cbId ?? "", nil, "cancelled")
    }

    private func list(treeId: String) throws -> [[String: Any]] {
        guard let tree = loadTrees().first(where: { ($0["treeId"] as? String) == treeId }),
              let b64 = tree["bookmark"] as? String,
              let data = Data(base64Encoded: b64) else { return [] }
        var stale = false
        let url = try URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        var out: [[String: Any]] = []
        if let en = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .nameKey]) {
            for case let f as URL in en {
                let vals = try f.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .nameKey])
                let rel = f.path.replacingOccurrences(of: url.path, with: "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                out.append([
                    "id": f.path,
                    "name": vals.name ?? f.lastPathComponent,
                    "relpath": rel,
                    "size": vals.fileSize ?? 0,
                    "mtime": Int((vals.contentModificationDate ?? Date()).timeIntervalSince1970 * 1000),
                    "dir": vals.isDirectory ?? false,
                    "treeId": treeId,
                ])
            }
        }
        return out
    }

    private func read(id: String, offset: Int, length: Int) throws -> Data {
        let url = URL(fileURLWithPath: id)
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        try h.seek(toOffset: UInt64(offset))
        if length < 0 { return h.readDataToEndOfFile() }
        return h.readData(ofLength: length)
    }

    private func url(_ id: String) -> URL { URL(fileURLWithPath: id) }

    private func tempPut(_ p: [String: Any]) throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(p["id"] as? String ?? "")
        guard let s = p["url"] as? String, let dest = URL(string: s) else { throw err("url") }
        var req = URLRequest(url: dest)
        req.httpMethod = "PUT"
        req.httpBody = try Data(contentsOf: file)
        if let user = p["user"] as? String, let pass = p["pass"] as? String {
            req.setValue("Basic \(Data("\(user):\(pass)".utf8).base64EncodedString())", forHTTPHeaderField: "Authorization")
        }
        let sem = DispatchSemaphore(value: 0)
        var fail: Error?
        URLSession.shared.dataTask(with: req) { _, resp, e in
            if let e { fail = e }
            else if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                fail = NSError(domain: "drive", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "tempPut \(http.statusCode)"])
            }
            sem.signal()
        }.resume()
        sem.wait()
        if let fail { throw fail }
    }

    private func trees() -> [[String: Any]] {
        loadTrees().map { ["treeId": $0["treeId"] as? String ?? "", "name": $0["name"] as? String ?? ""] }
    }
    private func loadTrees() -> [[String: Any]] {
        (defaults.array(forKey: "driveTrees") as? [[String: Any]]) ?? []
    }
    private func saveTrees(_ t: [[String: Any]]) { defaults.set(t, forKey: "driveTrees") }
    private func deviceId() -> String {
        if let id = defaults.string(forKey: "driveDeviceId") { return id }
        let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        defaults.set(id, forKey: "driveDeviceId")
        return id
    }

    private static let sessionService = "com.vbrajon.drive.session"
    private static func sessionQuery() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: sessionService,
         kSecAttrAccount as String: "unlock"]
    }
    private static func sessionSlice(_ json: [String: Any]) -> [String: Any] {
        var out: [String: Any] = [:]
        for k in ["mk", "token", "store"] { if let v = json[k] { out[k] = v } }
        return out
    }
    private static func sessionSave(_ p: [String: Any]) {
        let slice = sessionSlice(p)
        guard let data = try? JSONSerialization.data(withJSONObject: slice) else { return }
        var q = sessionQuery()
        SecItemDelete(q as CFDictionary)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }
    private static func sessionLoad() -> [String: Any]? {
        var q = sessionQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess,
              let data = out as? Data,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return sessionSlice(json)
    }
    private func sessionUnlock(cbId: String) {
        let stored = Self.sessionLoad() ?? Self.sessionSlice(DiskSession.load() ?? [:])
        guard stored["mk"] != nil else { emit(cbId, nil, "no session"); return }
        let ctx = LAContext()
        bio = ctx
        var err: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
            bio = nil
            emit(cbId, nil, "no biometrics")
            return
        }
        ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Unlock Drive") { ok, error in
            DispatchQueue.main.async {
                self.bio = nil
                guard ok else {
                    let code = (error as? LAError)?.code
                    let cancel = code == .userCancel || code == .appCancel || code == .systemCancel || code == .userFallback
                    self.emit(cbId, nil, cancel ? "canceled" : (error?.localizedDescription ?? "canceled"))
                    return
                }
                self.ok(cbId, stored)
            }
        }
    }

    private func ok(_ cbId: String, _ obj: Any) {
        let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("null".utf8)
        emit(cbId, String(data: data, encoding: .utf8), nil)
    }
    private func ok_(_ cbId: String?, _ obj: Any) { if let cbId { ok(cbId, obj) } }
    private func err(_ m: String) -> NSError { NSError(domain: "drive", code: 1, userInfo: [NSLocalizedDescriptionKey: m]) }
}
