import CryptoKit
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
                guard let (oid, _) = Self.find(ses, path: path) else { throw NSError(domain: NSCocoaErrorDomain, code: NSFileNoSuchFileError) }
                let mk = Self.b64u(ses["mk"] as? String ?? "")
                let data = try Self.get(ses, path: "/o/\(oid)")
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
                let plain = try Data(contentsOf: src)
                let oid = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
                let sealed = try DriveCrypto.encrypt(mk: Self.b64u(ses["mk"] as? String ?? ""), plain: plain)
                try Self.put(ses, path: "/o/\(oid)", body: sealed)
                let rec: [String: Any] = ["op": "put", "id": oid, "path": path, "size": plain.count, "mtime": Int(Date().timeIntervalSince1970 * 1000)]
                let key = "\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(6))"
                try Self.put(ses, path: "/j/\(key)", body: try DriveCrypto.encrypt(mk: Self.b64u(ses["mk"] as? String ?? ""), plain: JSONSerialization.data(withJSONObject: rec)))
                var entries = ses["entries"] as? [String: Any] ?? [:]
                entries[oid] = ["path": path, "size": plain.count, "mtime": rec["mtime"]]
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
                guard var ses = DiskSession.load(), let (oid, _) = Self.find(ses, path: identifier.rawValue) else { completionHandler(nil); return }
                try Self.http(ses, method: "DELETE", path: "/o/\(oid)")
                let rec: [String: Any] = ["op": "rm", "id": oid]
                let key = "\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(6))"
                let sealed = try DriveCrypto.encrypt(mk: Self.b64u(ses["mk"] as? String ?? ""), plain: JSONSerialization.data(withJSONObject: rec))
                try Self.put(ses, path: "/j/\(key)", body: sealed)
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
        if let ses = DiskSession.load(), let (_, e) = Self.find(ses, path: path) {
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
    static func find(_ ses: [String: Any], path: String) -> (String, [String: Any])? {
        guard let entries = ses["entries"] as? [String: Any] else { return nil }
        for (oid, raw) in entries {
            guard let e = raw as? [String: Any], e["path"] as? String == path else { continue }
            return (oid, e)
        }
        return nil
    }

    static func sign(_ ses: [String: Any], method: String, path: String) throws -> URL {
        if let store = ses["store"] as? [String: Any], store["kind"] as? String == "webdav", let base = store["url"] as? String {
            return URL(string: base.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + path)!
        }
        let origin = ses["origin"] as? String ?? ""
        var token = ses["token"] as? String ?? ""
        for attempt in 0..<2 {
            var req = URLRequest(url: URL(string: "\(origin)/sign?method=\(method)&path=\(path.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? path)")!)
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (data, status) = request(req)
            if status == 401, attempt == 0, let fresh = refreshToken(ses) { token = fresh; continue }
            guard (200...299).contains(status),
                  let url = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["url"] as? String
            else { break }
            return URL(string: url.hasPrefix("http") ? url : origin + url)!
        }
        throw NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue)
    }

    // Tokens live 1h: trade the published device code for a fresh one (POST /recover), persist it.
    static func refreshToken(_ ses: [String: Any]) -> String? {
        guard let origin = ses["origin"] as? String, let code = ses["code"] as? String, !origin.isEmpty else { return nil }
        let material = Data(code.lowercased().filter(\.isHexDigit).utf8)
        let proof = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: material), salt: Data(count: 32), info: Data("drive-recovery-proof".utf8), outputByteCount: 32)
        var req = URLRequest(url: URL(string: "\(origin)/recover")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let proofB64 = proof.withUnsafeBytes { b64uEnc(Data($0)) }
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["proof": proofB64])
        let (data, status) = request(req)
        guard (200...299).contains(status),
              let token = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["token"] as? String else { return nil }
        var s = DiskSession.load() ?? ses
        s["token"] = token
        DiskSession.save(s)
        return token
    }

    static func request(_ req: URLRequest) -> (Data, Int) {
        let sem = DispatchSemaphore(value: 0)
        var data = Data()
        var status = 0
        URLSession.shared.dataTask(with: req) { d, r, _ in
            data = d ?? Data()
            status = (r as? HTTPURLResponse)?.statusCode ?? 0
            sem.signal()
        }.resume()
        sem.wait()
        return (data, status)
    }

    static func b64uEnc(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func get(_ ses: [String: Any], path: String) throws -> Data {
        var req = URLRequest(url: try sign(ses, method: "GET", path: path))
        auth(ses, &req)
        let sem = DispatchSemaphore(value: 0)
        var data: Data?
        var err: Error?
        URLSession.shared.dataTask(with: req) { d, _, e in data = d; err = e; sem.signal() }.resume()
        sem.wait()
        if let err { throw err }
        return data ?? Data()
    }

    static func put(_ ses: [String: Any], path: String, body: Data) throws {
        var req = URLRequest(url: try sign(ses, method: "PUT", path: path))
        req.httpMethod = "PUT"
        req.httpBody = body
        auth(ses, &req)
        let sem = DispatchSemaphore(value: 0)
        var err: Error?
        URLSession.shared.dataTask(with: req) { _, _, e in err = e; sem.signal() }.resume()
        sem.wait()
        if let err { throw err }
    }

    static func http(_ ses: [String: Any], method: String, path: String) throws {
        var req = URLRequest(url: try sign(ses, method: method, path: path))
        req.httpMethod = method
        auth(ses, &req)
        let sem = DispatchSemaphore(value: 0)
        var err: Error?
        URLSession.shared.dataTask(with: req) { _, _, e in err = e; sem.signal() }.resume()
        sem.wait()
        if let err { throw err }
    }

    static func auth(_ ses: [String: Any], _ req: inout URLRequest) {
        guard let store = ses["store"] as? [String: Any], store["kind"] as? String == "webdav",
              let user = store["user"] as? String, let pass = store["pass"] as? String else { return }
        let tok = Data("\(user):\(pass)".utf8).base64EncodedString()
        req.setValue("Basic \(tok)", forHTTPHeaderField: "Authorization")
    }

    static func b64u(_ s: String) -> Data {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        return Data(base64Encoded: b) ?? Data()
    }
}
