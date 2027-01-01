import FileProvider
import Foundation
import os.log
import LocalAuthentication
import UniformTypeIdentifiers
import UIKit

final class FilesHost: NSObject {
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "bridge")
    var emit: (String, String?, String?) -> Void = { _, _, _ in }
    fileprivate var pendingPick: String?
    fileprivate var pendingImport: String?
    private var bgTask = UIBackgroundTaskIdentifier.invalid
    private var fpPrimed = false // one unconditional signal per launch
    private var fpAdded = false // the domain, added on this launch's first publish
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
                        Diag.note("publishDisk origin \(was) → \(now): domain reset")
                        try? FileManager.default.removeItem(at: DiskSession.fpSnapshot)
                        DiskSession.save(p)
                        NSFileProviderManager.remove(domain) { _ in self.fpAdded = false; self.signalFP(domain) }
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
                    if changed || !self.fpPrimed { self.signalFP(domain) }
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
                case "deviceModel":
                    self.ok(cbId, ["model": Diag.model()])
                case "sessionSave":
                    let st = Self.sessionSave(p)
                    if st == errSecSuccess { Self.keep(p["code"] as? String); self.ok(cbId, ["ok": true]) } else { self.emit(cbId, nil, "keychain \(st)") }
                case "sessionUnlock":
                    self.sessionUnlock(cbId: cbId) // blocks on Face ID via the keychain ACL; global queue
                case "sessionForget":
                    SecItemDelete(Self.sessionQuery() as CFDictionary)
                    Self.keep(nil)
                    DiskSession.forget()
                    Memories.clear()
                    self.ok(cbId, ["ok": true])
                case "backgroundGet":
                    self.ok(cbId, ["on": DiskSession.background])
                case "backgroundSet": // off: nothing runs unattended, Face ID is the only way to the key — and no memories
                    DiskSession.background = p["on"] as? Bool ?? true
                    if !DiskSession.background { Memories.clear() }
                    self.ok(cbId, ["ok": true])
                case "memoriesGet":
                    self.ok(cbId, Memories.state)
                case "memoriesSet": // Settings › Photos: on or off, and the hour of the day's notification
                    Memories.set(on: p["on"] as? Bool ?? false, hour: p["hour"] as? Int ?? Memories.hour)
                    self.ok(cbId, Memories.state)
                case "importPick":
                    DispatchQueue.main.async { self.pickZips(cbId: cbId) }
                case "importRead":
                    let data = try Import.read(id: p["id"] as? String ?? "", offset: p["offset"] as? Int ?? 0, length: p["length"] as? Int ?? 0)
                    self.ok(cbId, ["body": data.base64EncodedString()])
                case "importStart":
                    Import.start(p["items"] as? [[String: Any]] ?? [])
                    self.ok(cbId, ["ok": true])
                case "importState":
                    Import.resume() // a plan the last launch left unfinished
                    if let st = Import.state() { self.ok(cbId, st) } else { self.emit(cbId, "null", nil) } // JSONSerialization refuses a bare null
                case "importCancel":
                    Import.clearIfFinished()
                    self.ok(cbId, ["ok": true])
                case "indexNow": // the page's "Index photos now": the shell's indexer, in the foreground, once
                    self.ok(cbId, ["started": Index.kick()])
                case "indexState":
                    self.ok(cbId, Index.state)
                case "diag": // Settings › Debug: metrics, crashes, the log
                    self.ok(cbId, Diag.report())
                case "diagNote": // the page's own errors, in the same log as the shell's
                    Diag.note("page \(p["msg"] as? String ?? "")")
                    self.ok(cbId, ["ok": true])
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
    // Takeout zips, as copies: the picker materialises them (Google Drive included) before returning.
    private func pickZips(cbId: String) {
        pendingImport = cbId
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.zip], asCopy: true)
        picker.delegate = self
        picker.allowsMultipleSelection = true
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController?.present(picker, animated: true)
    }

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

    // Quick unlock: only the device code lives here, sealed to the current biometry
    // (Secure Enclave enforces Face ID at read; re-enrollment invalidates the item).
    // Face ID once per stay, not once per page: the code read stays in this process and answers the page again when
    // it reboots — a web process iOS jettisoned, the hourly snapshot — unless the app was away longer than `grace`
    // (App.swift keeps `away` current). A cold start asks again, except within 5 min of the phone's own Face ID unlock.
    private static let sessionService = "com.vbrajon.drive.session"
    private static let grace: TimeInterval = 300
    private static let stay = NSLock()
    private static var code: String?
    private static var away: Date? // when the scene left the front; nil while in front
    static func front(_ on: Bool) {
        stay.lock(); defer { stay.unlock() }
        if on { if let away, Date().timeIntervalSince(away) > grace { code = nil }; away = nil } else { away = Date() }
    }
    private static func keep(_ c: String?) { stay.lock(); code = c; stay.unlock() }
    private static var kept: String? {
        stay.lock(); defer { stay.unlock() }
        guard let code, away.map({ Date().timeIntervalSince($0) < grace }) ?? true else { return nil }
        return code
    }
    private static func sessionQuery() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: sessionService, kSecAttrAccount as String: "unlock"]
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
        if let code = Self.kept { return ok(cbId, ["code": code]) }
        let ctx = LAContext()
        ctx.localizedReason = "Unlock Past"
        ctx.touchIDAuthenticationAllowableReuseDuration = LATouchIDAuthenticationMaximumAllowableReuseDuration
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
            Self.keep(code)
            ok(cbId, ["code": code])
        case errSecItemNotFound: emit(cbId, nil, "no session")
        case errSecUserCanceled, errSecAuthFailed: emit(cbId, nil, "canceled")
        case errSecInteractionNotAllowed, errSecNotAvailable: emit(cbId, nil, "no biometrics")
        default: emit(cbId, nil, "keychain \(status)")
        }
    }

    // Wake the Files replica. The domain exists only once a session does: added here, on the first
    // publish of a launch, never at app start — fileproviderd enumerates a domain as soon as it is
    // added, and with no session in the app group (every fresh install) it records "Past is empty"
    // as the truth and sits on it. One-shot `fpReset2`: a domain an older build enumerated empty goes
    // with its replica. Right after an add the manager is nil or the signal fails, and publishDisk
    // only recurs on a journal change — so retry here until it lands. No reimport: a domain is
    // recreated whenever its drive changes (the origin branch of publishDisk), never diffed across drives.
    private func signalFP(_ domain: NSFileProviderDomain, attempt: Int = 0) {
        let log = Logger(subsystem: "com.vbrajon.drive", category: "fp")
        let retry = { if attempt < 8 { DispatchQueue.global().asyncAfter(deadline: .now() + 2) { self.signalFP(domain, attempt: attempt + 1) } } }
        if !fpAdded {
            fpAdded = true
            let add = {
                NSFileProviderManager.add(domain) { err in
                    if let err { log.notice("add: \((err as NSError).domain, privacy: .public) \((err as NSError).code) \(err.localizedDescription, privacy: .public)"); self.fpAdded = false; return retry() }
                    self.signalFP(domain, attempt: attempt)
                }
            }
            if defaults.bool(forKey: "fpReset2") { add() } else { NSFileProviderManager.remove(domain) { _ in self.defaults.set(true, forKey: "fpReset2"); add() } }
            return
        }
        guard let mgr = NSFileProviderManager(for: domain) else { log.notice("signal: no manager yet (\(attempt))"); return retry() }
        mgr.signalErrorResolved(NSFileProviderError(.notAuthenticated)) { _ in }
        mgr.signalEnumerator(for: .workingSet) { err in
            if let err { log.notice("signal workingSet failed (\(attempt)): \(err.localizedDescription, privacy: .public)"); return retry() }
            self.fpPrimed = true
            mgr.signalEnumerator(for: .rootContainer) { _ in }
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

extension FilesHost: UIDocumentPickerDelegate {
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if let cb = pendingImport {
            pendingImport = nil
            DispatchQueue.global().async { self.ok(cb, Import.adopt(urls)) }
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
