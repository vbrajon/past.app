import CryptoKit
import FileProvider
import Foundation

/// Store transport shared by the app (background backup) and the File Provider:
/// URL signing (WebDAV direct, else authorizer /sign with device-code token refresh),
/// blocking HTTP, and DRV1 journal records. Session dict comes from DiskSession.
enum DriveStore {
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
    static func signAll(_ ses: [String: Any], method: String, paths: [String]) throws -> [URL] {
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

    // Streamed PUT for sealed files: nothing large in memory, slow-network timeout.
    static func putFile(_ ses: [String: Any], path: String, file: URL) throws {
        try upload(try sign(ses, method: "PUT", path: path), file: file, auth: basic(ses))
    }

    /// A signed `/o/` cap carries a body up to Cloudflare's 100 MB (the pump); a bigger file goes up as parts under the
    /// same cap, `?part=n&of=N&size=S&psize=P`, and reads back as one (server/authz.ts). Direct WebDAV takes it whole.
    static let part = 64 << 20
    static func upload(_ url: URL, file: URL, auth: String?) throws {
        let size = ((try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? Int) ?? 0
        guard size > part, url.query?.contains("m=PUT") == true else { return try send(url, auth: auth, file: file, data: nil) }
        let of = (size + part - 1) / part
        let h = try FileHandle(forReadingFrom: file)
        defer { try? h.close() }
        for n in 1...of {
            try h.seek(toOffset: UInt64((n - 1) * part))
            let partUrl = URL(string: url.absoluteString + "&part=\(n)&of=\(of)&size=\(size)&psize=\(part)")!
            try send(partUrl, auth: auth, file: nil, data: h.readData(ofLength: part))
        }
    }
    private static func send(_ url: URL, auth: String?, file: URL?, data: Data?) throws {
        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.timeoutInterval = 3600 // upload timer only resets on received data
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        if let auth { req.setValue(auth, forHTTPHeaderField: "Authorization") }
        let sem = DispatchSemaphore(value: 0)
        var fail: Error?
        let done = { (_: Data?, resp: URLResponse?, e: Error?) in
            if let e { fail = e }
            else if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                fail = NSError(domain: "drive", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "PUT \(url.path): \(http.statusCode)"])
            }
            sem.signal()
        }
        if let file { URLSession.shared.uploadTask(with: req, fromFile: file, completionHandler: done).resume() }
        else { URLSession.shared.uploadTask(with: req, from: data ?? Data(), completionHandler: done).resume() }
        sem.wait()
        if let fail { throw fail }
    }

    static func basic(_ ses: [String: Any]) -> String? {
        guard let store = ses["store"] as? [String: Any], store["kind"] as? String == "webdav",
              let user = store["user"] as? String, let pass = store["pass"] as? String else { return nil }
        return "Basic \(Data("\(user):\(pass)".utf8).base64EncodedString())"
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

    // One journal record: timestamped key (lexicographic = time order), DRV1-sealed JSON.
    static func journal(_ ses: [String: Any], mk: Data, rec: [String: Any]) throws {
        let key = "\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(6).lowercased())"
        try put(ses, path: "/j/\(key)", body: DriveCrypto.encrypt(mk: mk, plain: JSONSerialization.data(withJSONObject: rec)))
    }

    static func auth(_ ses: [String: Any], _ req: inout URLRequest) {
    static func list(_ ses: [String: Any], prefix: String) throws -> [String] {
    /// gzip, the page's CompressionStream("gzip") twin: 10-byte header, raw deflate, CRC-32 + size trailer.
    static func gzip(_ plain: Data) -> Data {
        for b in plain { crc = crc32Table[Int((crc ^ UInt32(b)) & 0xff)] ^ (crc >> 8) }
    static func gunzip(_ gz: Data) throws -> Data {
        guard gz.count > 18, gz[gz.startIndex] == 0x1f, gz[gz.startIndex + 1] == 0x8b else { throw NSError(domain: "drive", code: 2, userInfo: [NSLocalizedDescriptionKey: "not gzip"]) }
    private static let crc32Table: [UInt32] = (0..<256).map { i -> UInt32 in
    static func auth(_ ses: [String: Any], _ req: inout URLRequest) {
        if let b = basic(ses) { req.setValue(b, forHTTPHeaderField: "Authorization") }
    }

    static func b64uEnc(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func b64u(_ s: String) -> Data {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        return Data(base64Encoded: b) ?? Data()
    }
}