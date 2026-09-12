import AuthenticationServices
import Foundation
import Photos

/// The page's bridges that read the same on iOS and macOS. Each answers a callback id with a JSON string
/// or an error; the shell's coordinator owns the `emit` back into the WKWebView.
///   webauthn: {kind: "create"|"get", json: <WebAuthn options JSON>, id} → ASAuthorization (native passkeys, PRF included).
///   store:    {json: <{method,path,url,user,pass,body?,range?} | {method:"CANCEL"}>, id} → WebDAV; GET may send Range; CANCEL aborts that id.
///   photos:   {op: photosList|photosRead|photosExport|photosDelete, payload, id} → PhotoKit; the page encrypts/uploads/journals.
final class PasskeyBridge: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    var emit: (String, String?, String?) -> Void = { _, _, _ in }
    var anchor: () -> ASPresentationAnchor = { ASPresentationAnchor() }
    private var cbId: String?
    private var controller: ASAuthorizationController?

    func handle(kind: String, json: String, cbId id: String) {
        guard let opts = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else { return }
        let previous = controller
        controller = nil
        if cbId != nil { fail("canceled") }
        previous?.cancel()
        cbId = id
        let rpId = (opts["rpId"] as? String) ?? ((opts["rp"] as? [String: Any])?["id"] as? String) ?? "localhost"
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
        guard let challenge = DriveStore.b64u(opts["challenge"] as? String ?? "").nonEmpty else { return fail("invalid challenge") }
        let prfSalt = (((opts["extensions"] as? [String: Any])?["prf"] as? [String: Any])?["eval"] as? [String: Any])?["first"] as? String
        let request: ASAuthorizationRequest
        if kind == "create" {
            let user = opts["user"] as? [String: Any]
            let req = provider.createCredentialRegistrationRequest(
                challenge: challenge,
                name: user?["name"] as? String ?? "drive",
                userID: DriveStore.b64u(user?["id"] as? String ?? ""))
            req.userVerificationPreference = .required
            if let s = prfSalt { req.prf = .inputValues(.init(saltInput1: DriveStore.b64u(s), saltInput2: nil)) }
            request = req
        } else {
            let req = provider.createCredentialAssertionRequest(challenge: challenge)
            req.userVerificationPreference = .required
            if let allow = opts["allowCredentials"] as? [[String: Any]] {
                req.allowedCredentials = allow.compactMap { d in DriveStore.b64u(d["id"] as? String ?? "").nonEmpty.map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) } }
            }
            if let s = prfSalt { req.prf = .inputValues(.init(saltInput1: DriveStore.b64u(s), saltInput2: nil)) }
            request = req
        }
        let c = ASAuthorizationController(authorizationRequests: [request])
        c.delegate = self
        c.presentationContextProvider = self
        controller = c
        // get: full sheet so an iCloud Passwords key (other device) is selectable.
        // preferImmediatelyAvailableCredentials skips that and JS then hits create.
        c.performRequests()
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard controller === self.controller else { return }
        var out: [String: Any] = ["type": "public-key"]
        let enc = DriveStore.b64uEnc
        if let reg = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration {
            out["id"] = enc(reg.credentialID)
            out["rawId"] = enc(reg.credentialID)
            out["response"] = ["clientDataJSON": enc(reg.rawClientDataJSON), "attestationObject": enc(reg.rawAttestationObject ?? Data())]
            if let first = reg.prf?.first { out["clientExtensionResults"] = ["prf": ["results": ["first": enc(first.withUnsafeBytes { Data($0) })]]] }
        } else if let a = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
            out["id"] = enc(a.credentialID)
            out["rawId"] = enc(a.credentialID)
            out["response"] = ["clientDataJSON": enc(a.rawClientDataJSON), "authenticatorData": enc(a.rawAuthenticatorData), "signature": enc(a.signature), "userHandle": enc(a.userID)]
            if let first = a.prf?.first { out["clientExtensionResults"] = ["prf": ["results": ["first": enc(first.withUnsafeBytes { Data($0) })]]] }
        } else { return fail("unexpected credential") }
        guard let data = try? JSONSerialization.data(withJSONObject: out) else { return fail("serialization") }
        done(ok: String(data: data, encoding: .utf8)!)
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        guard controller === self.controller else { return }
        fail(error.localizedDescription)
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { anchor() }

    private func done(ok: String) { finish(ok: ok, err: nil) }
    private func fail(_ err: String) { finish(ok: nil, err: err) }
    private func finish(ok: String?, err: String?) {
        guard let id = cbId else { return }
        cbId = nil
        emit(id, ok, err)
    }
}

private extension Data {
    var nonEmpty: Data? { isEmpty ? nil : self }
}

enum StoreBridge {
    private static let lock = NSLock()
    private static var tasks: [String: URLSessionDataTask] = [:]
    private static var cancelled: Set<String> = []

    static func op(json: String, cbId: String, emit: @escaping (String, String?, String?) -> Void) {
        guard let obj = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
              let method = obj["method"] as? String
        else { return emit(cbId, nil, "store: payload") }
        if method == "CANCEL" {
            lock.lock()
            let task = tasks.removeValue(forKey: cbId)
            if task == nil { cancelled.insert(cbId) }
            lock.unlock()
            task?.cancel()
            return
        }
        guard let path = obj["path"] as? String,
              let base = obj["url"] as? String,
              let user = obj["user"] as? String,
              let pass = obj["pass"] as? String
        else { return emit(cbId, nil, "store: payload") }
        let segs = path.split(separator: "/").map { String($0).addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
        guard let url = URL(string: base.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/" + segs.joined(separator: "/"))
        else { return emit(cbId, nil, "store: url") }
        var req = URLRequest(url: url)
        req.httpMethod = method == "LIST" ? "PROPFIND" : method
        req.timeoutInterval = 3600 // upload timer only resets on received data; default 60 s kills slow PUTs
        let token = Data("\(user):\(pass)".utf8).base64EncodedString()
        req.setValue("Basic \(token)", forHTTPHeaderField: "Authorization")
        var ranged = false
        if method == "LIST" {
            req.setValue("infinity", forHTTPHeaderField: "Depth")
            req.setValue("application/xml", forHTTPHeaderField: "Content-Type")
            req.httpBody = Data("<?xml version=\"1.0\"?><propfind xmlns=\"DAV:\"><prop><getcontentlength/><getlastmodified/><resourcetype/></prop></propfind>".utf8)
        } else if method == "PUT", let b64 = obj["body"] as? String, let data = Data(base64Encoded: b64) {
            req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            req.httpBody = data
        } else if method == "GET", let range = obj["range"] as? [String: Any],
                  let from = range["from"] as? NSNumber, let to = range["to"] as? NSNumber {
            let a = from.int64Value, b = to.int64Value
            if a >= 0, a < b {
                req.setValue("bytes=\(a)-\(b - 1)", forHTTPHeaderField: "Range")
                ranged = true
            }
        }
        let task = URLSession.shared.dataTask(with: req) { data, resp, err in
            lock.lock()
            let live = tasks.removeValue(forKey: cbId) != nil
            cancelled.remove(cbId)
            lock.unlock()
            guard live else { return }
            if let err {
                let nerr = err as NSError
                if nerr.domain == NSURLErrorDomain && nerr.code == NSURLErrorCancelled { return }
                return emit(cbId, nil, err.localizedDescription)
            }
            let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
            var out: [String: Any] = ["status": status]
            if method == "GET", let data, !ranged || status == 206 {
                out["body"] = data.base64EncodedString()
            }
            if method == "GET", let cr = (resp as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Range") {
                out["contentRange"] = cr
            }
            if method == "LIST", let data, let xml = String(data: data, encoding: .utf8) { out["entries"] = parsePropfind(xml, base: base) }
            let payload = (try? JSONSerialization.data(withJSONObject: out)).flatMap { String(data: $0, encoding: .utf8) } ?? "{\"status\":\(status)}"
            emit(cbId, payload, nil)
        }
        lock.lock()
        if cancelled.remove(cbId) != nil {
            lock.unlock()
            task.cancel()
            return
        }
        tasks[cbId] = task
        lock.unlock()
        task.resume()
    }

    private static func parsePropfind(_ xml: String, base: String) -> [[String: Any]] {
        let root = (URL(string: base)?.path ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var entries: [[String: Any]] = []
        for block in xml.components(separatedBy: "response") {
            if block.range(of: "collection", options: .caseInsensitive) != nil { continue }
            guard let hrefRange = block.range(of: "<[^>]*href[^>]*>", options: .regularExpression),
                  let hrefEnd = block.range(of: "</", range: hrefRange.upperBound..<block.endIndex) else { continue }
            var path = String(block[hrefRange.upperBound..<hrefEnd.lowerBound])
                .removingPercentEncoding?
                .replacingOccurrences(of: "https://", with: "") ?? ""
            if let i = path.firstIndex(of: "/") { path = String(path[path.index(after: i)...]) } // strip host if URL
            if path.hasPrefix("http") { path = (URL(string: path)?.path ?? path) }
            path = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !root.isEmpty, path.hasPrefix(root) { path = String(path.dropFirst(root.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")) }
            if path.isEmpty { continue }
            let size = Int((block.range(of: "<[^>]*getcontentlength[^>]*>", options: .regularExpression).flatMap { r in
                block.range(of: "</", range: r.upperBound..<block.endIndex).map { String(block[r.upperBound..<$0.lowerBound]) }
            }) ?? "0") ?? 0
            entries.append(["path": "/" + path, "size": size, "mtime": 0])
        }
        return entries
    }
}

enum PhotosBridge {
    /// OS lists/reads/deletes; the page encrypts/uploads/journals. Delete → SYSTEM confirmation.
    static func op(_ op: String, payload: [String: Any]?, cbId: String, emit: @escaping (String, String?, String?) -> Void) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
            guard status == .authorized || status == .limited else { return emit(cbId, nil, "photos access denied") }
            let media = { (asset: PHAsset) -> PHAssetResource? in
                PHAssetResource.assetResources(for: asset).first { $0.type == .photo || $0.type == .video } ?? PHAssetResource.assetResources(for: asset).first
            }
            switch op {
            case "photosList":
                var out: [[String: Any]] = []
                // User library (Recents) in native order.
                let lib = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumUserLibrary, options: nil).firstObject
                let fetched = lib.map { PHAsset.fetchAssets(in: $0, options: nil) } ?? PHAsset.fetchAssets(with: nil)
                fetched.enumerateObjects { asset, _, _ in
                    guard asset.mediaType == .image || asset.mediaType == .video, let name = media(asset)?.originalFilename else { return }
                    out.append(["id": asset.localIdentifier, "name": name, "size": 0, "mtime": Int((asset.creationDate ?? Date()).timeIntervalSince1970 * 1000)])
                }
                let data = (try? JSONSerialization.data(withJSONObject: out)) ?? Data("[]".utf8)
                emit(cbId, String(data: data, encoding: .utf8), nil)
            case "photosRead":
                guard let id = payload?["id"] as? String, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject, let res = media(asset)
                else { return emit(cbId, nil, "media not found") }
                var buf = Data()
                let opts = PHAssetResourceRequestOptions()
                opts.isNetworkAccessAllowed = true
                PHAssetResourceManager.default().requestData(for: res, options: opts) { buf.append($0) } completionHandler: { err in
                    if let err { return emit(cbId, nil, err.localizedDescription) }
                    let offset = payload?["offset"] as? Int ?? 0
                    let length = payload?["length"] as? Int ?? -1
                    var slice = buf
                    if offset > 0 || length >= 0 {
                        let start = min(max(0, offset), buf.count)
                        let end = length < 0 ? buf.count : min(buf.count, start + length)
                        slice = buf.subdata(in: start..<end)
                    }
                    emit(cbId, "\"\(slice.base64EncodedString())\"", nil)
                }
            case "photosExport":
                // Stream the asset into a temp file; the page seals it via filesRead offset/length — nothing large crosses the bridge.
                guard let id = payload?["id"] as? String, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject, let res = media(asset)
                else { return emit(cbId, nil, "media not found") }
                let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("drv-ph-\(UUID().uuidString)")
                let wopts = PHAssetResourceRequestOptions()
                wopts.isNetworkAccessAllowed = true
                PHAssetResourceManager.default().writeData(for: res, toFile: tmp, options: wopts) { err in
                    if let err { try? FileManager.default.removeItem(at: tmp); return emit(cbId, nil, err.localizedDescription) }
                    let size = ((try? FileManager.default.attributesOfItem(atPath: tmp.path))?[.size] as? Int) ?? 0
                    emit(cbId, "{\"id\":\"\(tmp.lastPathComponent)\",\"path\":\"\(tmp.path)\",\"size\":\(size)}", nil)
                }
            case "photosDelete":
                guard let ids = payload?["ids"] as? [String] else { return emit(cbId, nil, "ids required") }
                let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
                PHPhotoLibrary.shared().performChanges({ PHAssetChangeRequest.deleteAssets(assets) }) { done, err in
                    if done { emit(cbId, "{\"deleted\":\(assets.count)}", nil) }
                    else { emit(cbId, nil, err?.localizedDescription ?? "delete denied") }
                }
            default:
                emit(cbId, nil, "unknown op: \(op)")
            }
        }
    }
}
