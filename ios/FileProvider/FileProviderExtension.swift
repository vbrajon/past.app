import FileProvider
import UniformTypeIdentifiers
import Foundation

final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension {
    required init(domain: NSFileProviderDomain) { super.init() }
    func invalidate() {}

    func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        completionHandler(item(for: identifier), nil)
        return Progress()
    }

    func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version: NSFileProviderItemVersion?, request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        let prog = Progress()
        DispatchQueue.global().async {
            do {
                guard let ses = DiskSession.load() else { throw NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue) }
                let path = itemIdentifier.rawValue
                guard let (oid, _) = DriveStore.find(ses, path: path) else { throw NSError(domain: NSCocoaErrorDomain, code: NSFileNoSuchFileError) }
                let mk = DriveStore.b64u(ses["mk"] as? String ?? "")
                let data = try DriveStore.get(ses, path: "/o/\(oid)")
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
                try DriveStore.journal(ses, mk: mk, rec: ["op": "put", "id": oid, "path": path, "size": plain.count, "mtime": mtime])
                var entries = ses["entries"] as? [String: Any] ?? [:]
                entries[oid] = ["path": path, "size": plain.count, "mtime": mtime]
                ses["entries"] = entries
                DiskSession.save(ses)
                completionHandler(Item(id: NSFileProviderItemIdentifier(path), parent: Self.parentId(path), name: itemTemplate.filename, dir: false, size: Int64(plain.count), mtime: Date()), [], false, nil)
            } catch { completionHandler(nil, [], false, error) }
        }
        return prog
    }
    func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields, contents url: URL?, options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        completionHandler(item, [], false, nil)
        return Progress()
    }

    func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion, options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest, completionHandler: @escaping (Error?) -> Void) -> Progress {
        DispatchQueue.global().async {
            do {
                guard var ses = DiskSession.load(), let (oid, _) = DriveStore.find(ses, path: identifier.rawValue) else { completionHandler(nil); return }
                try DriveStore.http(ses, method: "DELETE", path: "/o/\(oid)")
                try DriveStore.journal(ses, mk: DriveStore.b64u(ses["mk"] as? String ?? ""), rec: ["op": "rm", "id": oid])
                if var entries = ses["entries"] as? [String: Any] { entries.removeValue(forKey: oid); ses["entries"] = entries }
                DiskSession.save(ses)
                completionHandler(nil)
            } catch { completionHandler(error) }
        }
        return Progress()
    }

    func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        Enumerator(parent: containerItemIdentifier)
    }

    private func item(for id: NSFileProviderItemIdentifier) -> NSFileProviderItem {
        if id == .rootContainer { return Item(id: id, parent: .rootContainer, name: "Drive", dir: true, size: 0, mtime: Date()) }
        if id == .trashContainer { return Item(id: id, parent: .trashContainer, name: ".Trash", dir: true, size: 0, mtime: Date()) }
        let path = id.rawValue
        if let ses = DiskSession.load(), let (_, e) = DriveStore.find(ses, path: path) {
            let size = (e["size"] as? NSNumber)?.int64Value ?? 0
            let ms = (e["mtime"] as? NSNumber)?.doubleValue ?? 0
            return Item(id: id, parent: Self.parentId(path), name: (path as NSString).lastPathComponent, dir: false, size: size, mtime: Date(timeIntervalSince1970: ms / 1000))
        }
        return Item(id: id, parent: Self.parentId(path), name: (path as NSString).lastPathComponent, dir: true, size: 0, mtime: Date())
    }

    static func parentId(_ path: String) -> NSFileProviderItemIdentifier {
        let parent = (path as NSString).deletingLastPathComponent
        return parent == "/" || parent.isEmpty ? .rootContainer : NSFileProviderItemIdentifier(parent)
    }

    final class Enumerator: NSObject, NSFileProviderEnumerator {
        let parent: NSFileProviderItemIdentifier
        init(parent: NSFileProviderItemIdentifier) { self.parent = parent }
        func invalidate() {}
        func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
            if parent == .workingSet {
                observer.didEnumerate([])
                observer.finishEnumerating(upTo: nil)
                return
            }
            let parentPath = parent == .rootContainer ? "/" : parent.rawValue
            let prefix = parentPath == "/" ? "/" : parentPath.hasSuffix("/") ? parentPath : parentPath + "/"
            var dirs = Set<String>()
            var files: [(String, [String: Any])] = []
            let entries = DiskSession.load()?["entries"] as? [String: Any] ?? [:]
            for (oid, raw) in entries {
                guard let e = raw as? [String: Any], let path = e["path"] as? String else { continue }
                if parentPath == "/" {
                    let rest = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    guard !rest.isEmpty else { continue }
                    if let i = rest.firstIndex(of: "/") { dirs.insert(String(rest[..<i])) }
                    else { files.append((path, e.merging(["_oid": oid]) { $1 })) }
                } else {
                    guard path != parentPath, path.hasPrefix(prefix) else { continue }
                    let rest = String(path.dropFirst(prefix.count))
                    if let i = rest.firstIndex(of: "/") { dirs.insert(String(rest[..<i])) }
                    else { files.append((path, e.merging(["_oid": oid]) { $1 })) }
                }
            }
            var items: [NSFileProviderItem] = dirs.sorted().map { name in
                let p = parentPath == "/" ? "/\(name)" : "\(parentPath)/\(name)"
                return Item(id: NSFileProviderItemIdentifier(p), parent: parent, name: name, dir: true, size: 0, mtime: Date())
            }
            items += files.sorted { $0.0 < $1.0 }.map { path, e in
                let size = (e["size"] as? NSNumber)?.int64Value ?? 0
                let ms = (e["mtime"] as? NSNumber)?.doubleValue ?? 0
                return Item(id: NSFileProviderItemIdentifier(path), parent: parent, name: (path as NSString).lastPathComponent, dir: false, size: size, mtime: Date(timeIntervalSince1970: ms / 1000))
            }
            observer.didEnumerate(items)
            observer.finishEnumerating(upTo: nil)
        }
        func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
            observer.finishEnumeratingChanges(upTo: anchor, moreComing: false)
        }
        func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
            completionHandler(NSFileProviderSyncAnchor(Data("1".utf8)))
        }
    }

    final class Item: NSObject, NSFileProviderItem {
        let itemIdentifier: NSFileProviderItemIdentifier
        let parentItemIdentifier: NSFileProviderItemIdentifier
        let filename: String
        let contentType: UTType
        let documentSize: NSNumber?
        let contentModificationDate: Date?
        let itemVersion: NSFileProviderItemVersion
        let capabilities: NSFileProviderItemCapabilities
        init(id: NSFileProviderItemIdentifier, parent: NSFileProviderItemIdentifier, name: String, dir: Bool, size: Int64, mtime: Date) {
            itemIdentifier = id
            parentItemIdentifier = parent
            filename = name.isEmpty ? "item" : name
            contentType = dir ? .folder : .data
            documentSize = dir ? nil : NSNumber(value: size)
            contentModificationDate = mtime
            itemVersion = NSFileProviderItemVersion(contentVersion: Data([1]), metadataVersion: Data([1]))
            capabilities = dir
                ? [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems]
                : [.allowsReading, .allowsDeleting]
            super.init()
        }
    }
}
