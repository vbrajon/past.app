import FileProvider
import CryptoKit
import UniformTypeIdentifiers
import Foundation
import os.log

let fplog = Logger(subsystem: "com.vbrajon.drive", category: "fp")

final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension {
    required init(domain: NSFileProviderDomain) { super.init() }
    func invalidate() {}

    func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        if let item = item(for: identifier) { completionHandler(item, nil) }
        else { completionHandler(nil, NSFileProviderError(.noSuchItem)) }
        return Progress()
    }

    func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version: NSFileProviderItemVersion?, request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        let prog = Progress()
        DispatchQueue.global().async {
            do {
                guard let ses = DiskSession.load() else { throw NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue) }
                let path = itemIdentifier.rawValue
                guard let (_, e) = DriveStore.find(ses, path: path), let o = e["o"] as? String else { throw NSError(domain: NSCocoaErrorDomain, code: NSFileNoSuchFileError) }
                let mk = DriveStore.b64u(ses["mk"] as? String ?? "")
                let data = try DriveStore.get(ses, path: "/o/\(o)")
                let plain = try DriveCrypto.decrypt(mk: mk, input: data)
                let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                try plain.write(to: url)
                completionHandler(url, self.item(for: itemIdentifier), nil)
            } catch { completionHandler(nil, nil, error) }
        }
        return prog
    }

    func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?, options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let prog = Progress()
        DispatchQueue.global().async {
            do {
                let parent = itemTemplate.parentItemIdentifier == .rootContainer ? "" : itemTemplate.parentItemIdentifier.rawValue
                let path = (parent == "/" || parent.isEmpty ? "" : parent) + "/" + itemTemplate.filename
                if itemTemplate.contentType?.conforms(to: .folder) == true {
                    completionHandler(Item(id: NSFileProviderItemIdentifier(path), parent: Self.parentId(path), name: itemTemplate.filename, dir: true, size: 0, mtime: Date()), [], false, nil)
                    return
                }
                guard var ses = DiskSession.load(), let src = url else { throw NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue) }
                let mk = DriveStore.b64u(ses["mk"] as? String ?? "")
                let plain = try Data(contentsOf: src)
                let oid = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
                try DriveStore.put(ses, path: "/o/\(oid)", body: try DriveCrypto.encrypt(mk: mk, plain: plain))
                let mtime = Int(Date().timeIntervalSince1970 * 1000)
                let h = DriveCrypto.hash(plain)
                let rec: [String: Any] = ["op": "put", "id": oid, "o": oid, "path": path, "size": plain.count, "h": h, "mtime": mtime]
                try DriveStore.journal(ses, mk: mk, rec: rec)
                var entries = ses["entries"] as? [String: Any] ?? [:]
                DriveStore.apply(&entries, rec)
                ses["entries"] = entries
                DiskSession.save(ses)
                DiskSession.notifyJournal()
                completionHandler(Item(id: NSFileProviderItemIdentifier(path), parent: Self.parentId(path), name: itemTemplate.filename, dir: false, size: Int64(plain.count), mtime: Date()), [], false, nil)
            } catch { completionHandler(nil, [], false, error) }
        }
        return prog
    }
    // Rename/reparent = journal "mv" (a prefix rewrite; objects stay put). Identifiers are
    // paths, so the moved item comes back under a new id — the next working-set diff
    // reconciles the replica (old paths deleted, new paths added).
    func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields, contents url: URL?, options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let prog = Progress()
        guard !changedFields.intersection([.filename, .parentItemIdentifier]).isEmpty else {
            completionHandler(item, [], false, nil)
            return prog
        }
        DispatchQueue.global().async {
            do {
                guard var ses = DiskSession.load() else { throw NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue) }
                let oldPath = item.itemIdentifier.rawValue
                let parent = item.parentItemIdentifier == .rootContainer ? "" : item.parentItemIdentifier.rawValue
                let newPath = (parent == "/" ? "" : parent) + "/" + item.filename
                if newPath != oldPath {
                    let rec: [String: Any] = ["op": "mv", "from": oldPath, "to": newPath]
                    try DriveStore.journal(ses, mk: DriveStore.b64u(ses["mk"] as? String ?? ""), rec: rec)
                    var entries = ses["entries"] as? [String: Any] ?? [:]
                    DriveStore.apply(&entries, rec)
                    ses["entries"] = entries
                    DiskSession.save(ses)
                    DiskSession.notifyJournal()
                    Self.retargetTree(from: oldPath, to: newPath)
                }
                let t = Enumerator.tree() ?? Enumerator.none
                let out: NSFileProviderItem
                if let v = t.files[newPath] { out = Enumerator.fileItem(newPath, v) }
                else if let s = t.stats[newPath] { out = Enumerator.dirItem(newPath, s) }
                else { out = Item(id: NSFileProviderItemIdentifier(newPath), parent: item.parentItemIdentifier, name: item.filename, dir: true, size: 0, mtime: Date()) }
                completionHandler(out, [], false, nil)
            } catch { completionHandler(nil, [], false, error) }
        }
        return prog
    }

    // Recursive: one "rm" record with every oid under the path; objects deleted best-effort
    // (a missed DELETE leaves an invisible orphan, never a ghost listing). Deleting a pinned
    // tree's mirror also drops the sync, or it would recreate the folder next pass.
    func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion, options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest, completionHandler: @escaping (Error?) -> Void) -> Progress {
        DispatchQueue.global().async {
            do {
                let path = identifier.rawValue
                guard var ses = DiskSession.load() else { completionHandler(nil); return }
                var entries = ses["entries"] as? [String: Any] ?? [:]
                let victims = entries.keys.filter {
                    let p = (entries[$0] as? [String: Any])?["path"] as? String ?? ""
                    return p == path || p.hasPrefix(path + "/")
                }
                fplog.notice("deleteItem \(path, privacy: .public): \(victims.count) entries")
                if !victims.isEmpty {
                    try DriveStore.journal(ses, mk: DriveStore.b64u(ses["mk"] as? String ?? ""), rec: ["op": "rm", "ids": victims])
                    var tomb = ses["tomb"] as? [String: Any] ?? [:]
                    let now = Date().timeIntervalSince1970 * 1000
                    // The bytes stay: the entry waits in Trash for RETENTION and the object may be named by
                    // other entries (album links, copies) — maintain() reaps what nothing names anymore.
                    for oid in victims {
                        if let p = (entries[oid] as? [String: Any])?["path"] as? String { tomb[p] = now }
                        entries.removeValue(forKey: oid)
                    }
                    ses["entries"] = entries
                    ses["tomb"] = tomb // native backup honors these before the page republishes
                    DiskSession.save(ses)
                    DiskSession.notifyJournal()
                }
                Self.dropTree(at: path)
                completionHandler(nil)
            } catch { completionHandler(error) }
        }
        return Progress()
    }

    // Pinned-tree bookkeeping: the mirror folder at /<name> IS the sync.
    static func dropTree(at path: String) {
        guard path.hasPrefix("/"), !path.dropFirst().contains("/") else { return }
        let name = String(path.dropFirst())
        let trees = DiskTrees.load()
        let kept = trees.filter { ($0["name"] as? String) != name }
        if kept.count != trees.count { DiskTrees.save(kept) }
    }
    static func retargetTree(from: String, to: String) {
        guard from.hasPrefix("/"), !from.dropFirst().contains("/") else { return }
        var trees = DiskTrees.load()
        guard let i = trees.firstIndex(where: { ($0["name"] as? String) == String(from.dropFirst()) }) else { return }
        if to.hasPrefix("/"), !to.dropFirst().contains("/") { trees[i]["name"] = String(to.dropFirst()) }
        else { trees.remove(at: i) } // mirror nested away: the tree contract (/<name>/…) is gone
        DiskTrees.save(trees)
    }

    func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        Enumerator(parent: containerItemIdentifier)
    }

    private func item(for id: NSFileProviderItemIdentifier) -> NSFileProviderItem? {
        if id == .trashContainer { return Item(id: id, parent: .trashContainer, name: ".Trash", dir: true, size: 0, mtime: Date(timeIntervalSince1970: 0)) }
        let t = Enumerator.tree() ?? Enumerator.none
        if id == .rootContainer {
            let s = t.stats["/"] ?? (0, 0)
            return Item(id: id, parent: .rootContainer, name: "Drive", dir: true, size: 0, mtime: Date(timeIntervalSince1970: s.ms / 1000), children: s.n)
        }
        let path = id.rawValue
        if let v = t.files[path] { return Enumerator.fileItem(path, v) }
        if path != "/", let s = t.stats[path] { return Enumerator.dirItem(path, s) }
        return nil
    }

    static func parentId(_ path: String) -> NSFileProviderItemIdentifier {
        let parent = (path as NSString).deletingLastPathComponent
        return parent == "/" || parent.isEmpty ? .rootContainer : NSFileProviderItemIdentifier(parent)
    }

    // Replicated-extension sync: materialized folders (root included) only refresh through
    // working-set changes, so the working set enumerates the whole drive. The anchor digests
    // the published entries; a snapshot of the last enumeration turns the next anchor
    // mismatch into didUpdate/didDeleteItems diffs instead of a full re-import.
    // An enumeration first pulls the journal past the published version (DriveStore.pull): another device's
    // write reaches Files on the next refresh with the app closed, not at the app's next tick.
    final class Enumerator: NSObject, NSFileProviderEnumerator {
        let parent: NSFileProviderItemIdentifier
        init(parent: NSFileProviderItemIdentifier) { self.parent = parent }
        func invalidate() {}

        typealias Tree = (files: [String: (size: Int64, ms: Double)], stats: [String: (n: Int, ms: Double)])
        static let none: Tree = ([:], [:])
        // nil until the app has published once: an enumeration then must fail, not answer an empty
        // drive — fileproviderd would record the empty tree and its anchor as the truth.
        static func tree(pull: Bool = false) -> Tree? {
            guard var ses = DiskSession.load() else { return nil }
            if pull { ses = DriveStore.pull(ses) }
            var files: [String: (size: Int64, ms: Double)] = [:]
            for (_, raw) in ses["entries"] as? [String: Any] ?? [:] {
                guard let e = raw as? [String: Any], let path = e["path"] as? String, path.hasPrefix("/"), path.count > 1 else { continue }
                files[path] = ((e["size"] as? NSNumber)?.int64Value ?? 0, (e["mtime"] as? NSNumber)?.doubleValue ?? 0)
            }
            let stats = stats(of: files)
            files = files.filter { stats[$0.key] == nil } // a file at a folder's path: one id, two kinds — the folder, with its children, stands
            return (files, stats)
        }

        // Per-directory direct-children count and deep max mtime; includes "/" for the root item.
        static func stats(of files: [String: (size: Int64, ms: Double)]) -> [String: (n: Int, ms: Double)] {
            var stats: [String: (n: Int, ms: Double)] = [:]
            var seen = Set<String>()
            for (path, v) in files {
                var child = path
                while true {
                    let dir = (child as NSString).deletingLastPathComponent
                    guard dir.hasPrefix("/") else { break }
                    var s = stats[dir] ?? (0, 0)
                    if seen.insert(dir + "|" + (child as NSString).lastPathComponent).inserted { s.n += 1 }
                    s.ms = max(s.ms, v.ms)
                    stats[dir] = s
                    if dir == "/" { break }
                    child = dir
                }
            }
            return stats
        }

        static func anchor(_ t: (files: [String: (size: Int64, ms: Double)], stats: [String: (n: Int, ms: Double)])) -> NSFileProviderSyncAnchor {
            let lines = t.files.map { "\($0.key)\t\($0.value.size)\t\(Int64($0.value.ms))" }.sorted()
            return NSFileProviderSyncAnchor(Data([4]) + Data(SHA256.hash(data: Data(lines.joined(separator: "\n").utf8))))
        }

        static func fileItem(_ path: String, _ v: (size: Int64, ms: Double)) -> Item {
            Item(id: NSFileProviderItemIdentifier(path), parent: parentId(path), name: (path as NSString).lastPathComponent, dir: false, size: v.size, mtime: Date(timeIntervalSince1970: v.ms / 1000))
        }
        static func dirItem(_ path: String, _ s: (n: Int, ms: Double)) -> Item {
            Item(id: NSFileProviderItemIdentifier(path), parent: parentId(path), name: (path as NSString).lastPathComponent, dir: true, size: 0, mtime: Date(timeIntervalSince1970: s.ms / 1000), children: s.n)
        }

        static func saveSnapshot(_ t: (files: [String: (size: Int64, ms: Double)], stats: [String: (n: Int, ms: Double)]), anchor: NSFileProviderSyncAnchor) {
            let files = t.files.mapValues { [NSNumber(value: $0.size), NSNumber(value: $0.ms)] }
            let json: [String: Any] = ["v": 5, "anchor": anchor.rawValue.base64EncodedString(), "files": files]
            try? JSONSerialization.data(withJSONObject: json).write(to: DiskSession.fpSnapshot, options: .atomic)
        }
        static func loadSnapshot() -> (anchor: Data, files: [String: (size: Int64, ms: Double)])? {
            guard let data = try? Data(contentsOf: DiskSession.fpSnapshot),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  (json["v"] as? Int) == 5, // older snapshots predate the metadata schema: full re-import once
                  let anchor = Data(base64Encoded: json["anchor"] as? String ?? ""),
                  let raw = json["files"] as? [String: [NSNumber]] else { return nil }
            var files: [String: (size: Int64, ms: Double)] = [:]
            for (p, v) in raw where v.count == 2 { files[p] = (v[0].int64Value, v[1].doubleValue) }
            return (anchor, files)
        }

        // One monolithic XPC reply with ~10k items invalidates the connection; page it.
        static let pageSize = 500

        func items(_ t: (files: [String: (size: Int64, ms: Double)], stats: [String: (n: Int, ms: Double)])) -> [Item] {
            let dirs: [String]
            let files: [String: (size: Int64, ms: Double)]
            if parent == .workingSet {
                dirs = t.stats.keys.filter { $0 != "/" }
                files = t.files
            } else {
                let parentPath = parent == .rootContainer ? "/" : parent.rawValue
                let prefix = parentPath == "/" ? "/" : parentPath + "/"
                dirs = t.stats.keys.filter { $0 != "/" && $0.hasPrefix(prefix) && !$0.dropFirst(prefix.count).contains("/") }
                files = t.files.filter { $0.key.hasPrefix(prefix) && !$0.key.dropFirst(prefix.count).contains("/") }
            }
            return dirs.sorted().map { Self.dirItem($0, t.stats[$0]!) }
                + files.sorted { $0.key < $1.key }.map { Self.fileItem($0.key, $0.value) }
        }

        func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
            let token = Int(String(decoding: page.rawValue, as: UTF8.self)) // nil: the initial page; later pages keep the tree they started on
            guard let t = Self.tree(pull: token == nil) else { fplog.notice("enumerateItems: no session yet"); return observer.finishEnumeratingWithError(NSFileProviderError(.notAuthenticated)) }
            let all = items(t)
            let start = min(token ?? 0, all.count)
            let end = min(start + Self.pageSize, all.count)
            fplog.notice("enumerateItems \(self.parent.rawValue, privacy: .public): \(start)..<\(end) of \(all.count)")
            observer.didEnumerate(Array(all[start..<end]))
            if parent == .workingSet, start == 0 {
                let sample = all.prefix(4).map { "\($0.filename)=\($0.contentModificationDate.map { Int($0.timeIntervalSince1970) } ?? -1)/\($0.childItemCount ?? -1)" }
                fplog.notice("workingSet dir sample: \(sample.joined(separator: " "), privacy: .public)")
            }
            if end < all.count {
                observer.finishEnumerating(upTo: NSFileProviderPage(Data("\(end)".utf8)))
            } else {
                observer.finishEnumerating(upTo: nil)
                if parent == .workingSet { Self.saveSnapshot(t, anchor: Self.anchor(t)) }
            }
        }

        func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
            guard let t = Self.tree(pull: true) else { fplog.notice("enumerateChanges: no session yet"); return observer.finishEnumeratingWithError(NSFileProviderError(.notAuthenticated)) }
            let current = Self.anchor(t)
            if anchor.rawValue == current.rawValue {
                fplog.notice("enumerateChanges \(self.parent.rawValue, privacy: .public): up to date")
                observer.finishEnumeratingChanges(upTo: current, moreComing: false)
                return
            }
            guard parent == .workingSet, let snap = Self.loadSnapshot(), snap.anchor == anchor.rawValue else {
                fplog.notice("enumerateChanges \(self.parent.rawValue, privacy: .public): anchor expired")
                observer.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
                return
            }
            let prevStats = Self.stats(of: snap.files)
            let changedFiles = t.files.filter { p, v in snap.files[p].map { $0 != v } ?? true }
            let changedDirs = t.stats.filter { p, s in p != "/" && (prevStats[p].map { $0 != s } ?? true) }
            let updates = changedDirs.sorted { $0.key < $1.key }.map { Self.dirItem($0.key, $0.value) }
                + changedFiles.sorted { $0.key < $1.key }.map { Self.fileItem($0.key, $0.value) }
            let deletions = (snap.files.keys.filter { t.files[$0] == nil }
                + prevStats.keys.filter { $0 != "/" && t.stats[$0] == nil }.sorted())
                .map { NSFileProviderItemIdentifier($0) }
            for i in stride(from: 0, to: updates.count, by: Self.pageSize) {
                observer.didUpdate(Array(updates[i..<min(i + Self.pageSize, updates.count)]))
            }
            for i in stride(from: 0, to: deletions.count, by: Self.pageSize) {
                observer.didDeleteItems(withIdentifiers: Array(deletions[i..<min(i + Self.pageSize, deletions.count)]))
            }
            fplog.notice("enumerateChanges workingSet: \(updates.count) updates, \(deletions.count) deletions")
            observer.finishEnumeratingChanges(upTo: current, moreComing: false)
            Self.saveSnapshot(t, anchor: current)
        }

        func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
            completionHandler(Self.tree().map(Self.anchor))
        }
    }

    final class Item: NSObject, NSFileProviderItem {
        let itemIdentifier: NSFileProviderItemIdentifier
        let parentItemIdentifier: NSFileProviderItemIdentifier
        let filename: String
        let contentType: UTType
        let documentSize: NSNumber?
        let childItemCount: NSNumber?
        let contentModificationDate: Date?
        let itemVersion: NSFileProviderItemVersion
        let capabilities: NSFileProviderItemCapabilities
        init(id: NSFileProviderItemIdentifier, parent: NSFileProviderItemIdentifier, name: String, dir: Bool, size: Int64, mtime: Date, children: Int? = nil) {
            itemIdentifier = id
            parentItemIdentifier = parent
            filename = Self.safe(name)
            contentType = dir ? .folder : .data
            documentSize = dir ? nil : NSNumber(value: size)
            childItemCount = children.map { NSNumber(value: $0) }
            contentModificationDate = mtime
            itemVersion = NSFileProviderItemVersion(
                contentVersion: dir ? Data([1]) : Data("\(size):\(Int(mtime.timeIntervalSince1970))".utf8),
                // "2|" = metadata schema (capabilities, dir stats); bump with the anchor byte
                // so a schema change re-applies metadata to every replica item.
                metadataVersion: dir
                    ? Data("2|\(id.rawValue)|\(children ?? 0)|\(Int(mtime.timeIntervalSince1970))".utf8)
                    : Data("2|\(id.rawValue)".utf8))
            capabilities = dir
                ? [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems, .allowsDeleting, .allowsRenaming, .allowsReparenting]
                : [.allowsReading, .allowsDeleting, .allowsRenaming, .allowsReparenting]
            super.init()
        }
        // fileproviderd runs every filename through fileSystemRepresentation and aborts — the whole
        // domain, "Content Unavailable" on every folder — when one cannot be one: a NUL or control
        // character, over NAME_MAX bytes, empty, "." or "..". Names come from the journal as written by
        // any client (Takeout, WebDAV), so the replica gets a name a filesystem takes; the id keeps the path.
        static func safe(_ name: String) -> String {
            var n = String(String.UnicodeScalarView(name.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7f }))
            while n.utf8.count > 255 { n.removeLast() }
            return n.isEmpty || n == "." || n == ".." ? "item" : n
        }
    }
}
