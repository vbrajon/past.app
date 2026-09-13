import FileProvider
import Foundation
import os.log
import LocalAuthentication
import UniformTypeIdentifiers
#if os(iOS)
import UIKit
#else
import AppKit
#endif

final class FilesHost: NSObject {
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "bridge")
    var emit: (String, String?, String?) -> Void = { _, _, _ in }
    fileprivate var pendingPick: String?
    private var pumped = false
    fileprivate var pendingImport: String?
    #if os(iOS)
    private var bgTask = UIBackgroundTaskIdentifier.invalid
    #endif
    private var fpPrimed = false // one unconditional signal per launch primes a freshly added domain
    private let defaults = UserDefaults.standard

    func handle(op: String, json: String, cbId: String) {
        DispatchQueue.global().async {
            Self.log.debug("op \(op, privacy: .public)")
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
                    let new = p["entries"] as? [String: Any] ?? [:]
                    let old = DiskSession.load()
                    let domain = NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("drive"), displayName: "Past")
                    let log = Logger(subsystem: "com.vbrajon.drive", category: "fp")
                    // Another drive (the demo, a second account): its replica, anchor and snapshot say nothing
                    // about this one. A fresh domain enumerates the new tree paged, instead of fileproviderd
                    // grinding a diff that deletes and re-adds everything.
                    if let was = old?["origin"] as? String, let now = p["origin"] as? String, was != now {
                        log.notice("publishDisk: origin \(was, privacy: .public) → \(now, privacy: .public): domain reset")
                        try? FileManager.default.removeItem(at: DiskSession.fpSnapshot)
                        DiskSession.save(p)
                        self.defaults.removeObject(forKey: "fpOrigin")
                        NSFileProviderManager.remove(domain) { _ in NSFileProviderManager.add(domain) { _ in self.signalFP(domain, origin: now) } }
                        self.ok(cbId, ["ok": true])
                        return
                    }
                    // Signal only when the FP-visible tree (path/size/mtime — the anchor's fields)
                    // changes. publishDisk fires every sync tick, and photo metadata floats don't
                    // round-trip bit-exact through the session file; a full-dict compare re-signals
                    // forever and each spurious signal parks a throttled fetch-event-stream job in
                    // fileproviderd — a perpetual sync spinner on the domain in Files.
                    let sig = { (entries: [String: Any]) -> Set<String> in
                        Set(entries.values.compactMap { raw -> String? in
                            guard let e = raw as? [String: Any], let path = e["path"] as? String else { return nil }
                            return "\(path)|\((e["size"] as? NSNumber)?.int64Value ?? 0)|\((e["mtime"] as? NSNumber)?.int64Value ?? 0)"
                        })
                    }
                    let changed = sig(old?["entries"] as? [String: Any] ?? [:]) != sig(new)
                    DiskSession.save(p)
                    let tops = Set(new.values.compactMap { (($0 as? [String: Any])?["path"] as? String)?.split(separator: "/").first.map(String.init) })
                    log.notice("publishDisk: \(new.count) entries, top=\(tops.sorted().joined(separator: ","), privacy: .public), changed=\(changed)")
                    if changed || !self.fpPrimed { self.signalFP(domain, origin: p["origin"] as? String ?? "") }
                    self.ok(cbId, ["ok": true])
                case "bgStart":
                    #if os(iOS)
                    DispatchQueue.main.async {
                        self.bgTask = UIApplication.shared.beginBackgroundTask(withName: p["title"] as? String) {
                            UIApplication.shared.endBackgroundTask(self.bgTask)
                            self.bgTask = .invalid
                        }
                    }
                    #endif
                    self.ok(cbId, ["ok": true])
                case "bgEnd":
                    #if os(iOS)
                    DispatchQueue.main.async {
                        if self.bgTask != .invalid { UIApplication.shared.endBackgroundTask(self.bgTask); self.bgTask = .invalid }
                    }
                    #endif
                    self.ok(cbId, ["ok": true])
                case "deviceId":
                    self.ok(cbId, ["id": self.deviceId()])
                case "sessionSave":
                    let st = Self.sessionSave(p)
                    if st == errSecSuccess { self.ok(cbId, ["ok": true]) } else { self.emit(cbId, nil, "keychain \(st)") }
                case "sessionUnlock":
                    self.sessionUnlock(cbId: cbId) // blocks on Face ID via the keychain ACL; global queue
                case "sessionForget":
                    SecItemDelete(Self.sessionQuery() as CFDictionary)
                    DiskSession.forget()
                    self.ok(cbId, ["ok": true])
                case "backgroundGet":
                    self.ok(cbId, ["on": DiskSession.background])
                case "backgroundSet": // off: nothing runs unattended, Face ID is the only way to the key
                    DiskSession.background = p["on"] as? Bool ?? true
                    self.ok(cbId, ["ok": true])
                case "importPick":
                    DispatchQueue.main.async { self.pickZips(cbId: cbId) }
                case "importRead":
                    let data = try Import.read(id: p["id"] as? String ?? "", offset: p["offset"] as? Int ?? 0, length: p["length"] as? Int ?? 0)
                    #if os(macOS)
                    Takeout.shared.touch() // the page is on the offered zip: a plan may take minutes
                    #endif
                    self.ok(cbId, ["body": data.base64EncodedString()])
                case "importStart":
                    Import.start(p["items"] as? [[String: Any]] ?? [])
                    self.ok(cbId, ["ok": true])
                case "importState":
                    Import.resume() // a plan the last launch left unfinished
                    var st = Import.state()
                    #if os(macOS)
                    // Takeout's run rides along: the page shows the recap, and keeps "Importing" up while `busy`. The first
                    // call is the unlocked page: the queue left by the last run starts here, not under the Touch ID prompt.
                    let takeout: [String: Any]? = DispatchQueue.main.sync {
                        if !self.pumped { self.pumped = true; Takeout.shared.pump() }
                        return Takeout.shared.rows.isEmpty ? nil : Takeout.shared.snapshot()
                    }
                    if let takeout { st = (st ?? [:]).merging(takeout) { a, _ in a } }
                    #endif
                    if let st { self.ok(cbId, st) } else { self.emit(cbId, "null", nil) } // JSONSerialization refuses a bare null
                case "importCancel":
                    #if os(macOS)
                    if p["all"] as? Bool == true { Import.cancel(); Takeout.shared.clear() } else { Import.clearIfFinished(); Takeout.shared.next(ok: true) }
                    #else
                    if p["all"] as? Bool == true { Import.cancel() } else { Import.clearIfFinished() }
                    #endif
                    self.ok(cbId, ["ok": true])
                case "indexNow": // the page's "Index photos now": the shell's indexer, in the foreground, once
                    self.ok(cbId, ["started": Index.kick()])
                case "indexState":
                    self.ok(cbId, Index.state)
                #if os(macOS)
                case "importLinks":
                    self.ok(cbId, ["queued": Takeout.shared.add(p["urls"] as? [String] ?? [])])
                case "takeoutNext":
                    Takeout.shared.next(ok: p["ok"] as? Bool ?? true, why: p["why"] as? String, stats: p["stats"] as? [String: Int], id: p["id"] as? String)
                    self.ok(cbId, ["ok": true])
                case "takeoutPrefetch":
                    Takeout.shared.prefetch()
                    self.ok(cbId, ["ok": true])
                #endif
                default:
                    self.emit(cbId, nil, "unknown op: \(op)")
                }
            } catch {
                self.emit(cbId, nil, error.localizedDescription)
            }
        }
    }

    #if os(iOS)
    private func pickTree(cbId: String) {
        pendingPick = cbId
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        picker.delegate = self
        picker.allowsMultipleSelection = false
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController?.present(picker, animated: true)
    }
    // Takeout zips, as copies: the picker materialises them (Google Drive included) before returning.
    private func pickZips(cbId: String) {
        pendingImport = cbId
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.zip], asCopy: true)
        picker.delegate = self
        picker.allowsMultipleSelection = true
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController?.present(picker, animated: true)
    }
    #else
    private func panel(_ types: [UTType], dirs: Bool, cbId: String, _ then: @escaping ([URL]) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = dirs
        panel.canChooseFiles = !dirs
        panel.allowsMultipleSelection = !dirs
        panel.allowedContentTypes = types
        panel.begin { r in
            if r == .OK, !panel.urls.isEmpty { then(panel.urls) } else { self.emit(cbId, nil, "cancelled") }
        }
    }
    private func pickTree(cbId: String) { panel([.folder], dirs: true, cbId: cbId) { self.adoptTree($0[0], cbId: cbId) } }
    // Takeout zips: copied into the app, the same as the iOS picker's copies.
    private func pickZips(cbId: String) { panel([.zip], dirs: false, cbId: cbId) { urls in DispatchQueue.global().async { self.ok(cbId, Import.adopt(urls, copy: true)) } } }
    #endif

    /// A picked folder becomes a sync tree: a security-scoped bookmark the extension can resolve too.
    fileprivate func adoptTree(_ url: URL, cbId: String?) {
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
                guard let vals = try? f.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .nameKey]) else { continue }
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
        let auth = (p["user"] as? String).flatMap { u in (p["pass"] as? String).map { "Basic \(Data("\(u):\($0)".utf8).base64EncodedString())" } }
        try DriveStore.upload(dest, file: file, auth: auth)
    }

    private func trees() -> [[String: Any]] {
        loadTrees().map { ["treeId": $0["treeId"] as? String ?? "", "name": $0["name"] as? String ?? ""] }
    }
    private func loadTrees() -> [[String: Any]] {
        var t = DiskTrees.load()
        if t.isEmpty, let legacy = defaults.array(forKey: "driveTrees") as? [[String: Any]], !legacy.isEmpty {
            t = legacy // pre-group home; move once so the extension can see trees
            DiskTrees.save(t)
            defaults.removeObject(forKey: "driveTrees")
        }
        return t
    }
    private func saveTrees(_ t: [[String: Any]]) { DiskTrees.save(t) }
    private func deviceId() -> String {
        if let id = defaults.string(forKey: "driveDeviceId") { return id }
        let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        defaults.set(id, forKey: "driveDeviceId")
        return id
    }

    // Quick unlock: only the device code lives here, sealed to the current biometry
    // (Secure Enclave enforces Face ID at read; re-enrollment invalidates the item).
    private static let sessionService = "com.vbrajon.drive.session"
    private static func sessionQuery() -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: sessionService,
                                kSecAttrAccount as String: "unlock"]
        #if os(macOS)
        q[kSecUseDataProtectionKeychain as String] = true // access control needs the iOS-style keychain
        #endif
        return q
    }
    private static func sessionSave(_ p: [String: Any]) -> OSStatus {
        guard let code = p["code"] as? String,
              let data = try? JSONSerialization.data(withJSONObject: ["code": code]) else { return errSecParam }
        var q = sessionQuery()
        SecItemDelete(q as CFDictionary)
        guard let ac = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .biometryCurrentSet, nil) else { return errSecNotAvailable }
        q[kSecValueData as String] = data
        q[kSecAttrAccessControl as String] = ac
        return SecItemAdd(q as CFDictionary, nil)
    }
    private func sessionUnlock(cbId: String) {
        let ctx = LAContext()
        ctx.localizedReason = "Unlock Drive"
        var q = Self.sessionQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        q[kSecUseAuthenticationContext as String] = ctx
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        switch status {
        case errSecSuccess:
            guard let data = out as? Data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let code = json["code"] as? String else { return emit(cbId, nil, "no session") }
            ok(cbId, ["code": code])
        case errSecItemNotFound: emit(cbId, nil, "no session")
        case errSecUserCanceled, errSecAuthFailed: emit(cbId, nil, "canceled")
        case errSecInteractionNotAllowed, errSecNotAvailable: emit(cbId, nil, "no biometrics")
        default: emit(cbId, nil, "keychain \(status)")
        }
    }

    // Wake the Files replica. Right after install or a reset the domain is still registering:
    // the manager is nil or the signal fails, and publishDisk only recurs on a journal change —
    // so retry here until it lands. A domain that never saw this origin gets one full reimport:
    // fileproviderd may have enumerated it before the first publish and hold that as the truth.
    private func signalFP(_ domain: NSFileProviderDomain, origin: String, attempt: Int = 0) {
        let log = Logger(subsystem: "com.vbrajon.drive", category: "fp")
        let retry = { if attempt < 8 { DispatchQueue.global().asyncAfter(deadline: .now() + 2) { self.signalFP(domain, origin: origin, attempt: attempt + 1) } } }
        guard let mgr = NSFileProviderManager(for: domain) else { log.notice("signal: no manager yet (\(attempt))"); return retry() }
        mgr.signalEnumerator(for: .workingSet) { err in
            if let err { log.notice("signal workingSet failed (\(attempt)): \(err.localizedDescription, privacy: .public)"); return retry() }
            self.fpPrimed = true
            mgr.signalEnumerator(for: .rootContainer) { _ in }
            if self.defaults.string(forKey: "fpOrigin") != origin {
                mgr.reimportItems(below: .rootContainer) { err in
                    log.notice("reimport for \(origin, privacy: .public): \(err?.localizedDescription ?? "ok", privacy: .public)")
                    if err == nil { self.defaults.set(origin, forKey: "fpOrigin") }
                }
            }
        }
    }
    private func ok(_ cbId: String, _ obj: Any) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj) else {
            Self.log.error("bridge: \(cbId, privacy: .public) answer is not JSON: \(String(describing: obj).prefix(300), privacy: .public)")
            return emit(cbId, "null", nil)
        }
        emit(cbId, String(data: data, encoding: .utf8), nil)
    }
    private func ok_(_ cbId: String?, _ obj: Any) { if let cbId { ok(cbId, obj) } }
    private func err(_ m: String) -> NSError { NSError(domain: "drive", code: 1, userInfo: [NSLocalizedDescriptionKey: m]) }
}

#if os(iOS)
extension FilesHost: UIDocumentPickerDelegate {
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if let cb = pendingImport {
            pendingImport = nil
            DispatchQueue.global().async { self.ok(cb, Import.adopt(urls, copy: false)) }
            return
        }
        let cbId = pendingPick; pendingPick = nil
        guard let url = urls.first else { emit(cbId ?? "", nil, "cancelled"); return }
        adoptTree(url, cbId: cbId)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let cbId = pendingImport ?? pendingPick
        pendingImport = nil; pendingPick = nil
        emit(cbId ?? "", nil, "cancelled")
    }
}
#endif
