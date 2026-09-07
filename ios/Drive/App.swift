import FileProvider
import SwiftUI
import UIKit
import WebKit
import AuthenticationServices
import Photos

// Shell: the E2EE gallery (served by the authorizer) in a WKWebView — one UI for
// every OS. WKWebView has no WebAuthn (Apple limitation): the `webauthn` bridge
// delegates the ceremony to ASAuthorization (native passkeys, PRF included); protocol,
// envelopes and crypto stay in the page (drive.js).
// The drive to open: the last `past.app/<handle>` link this device received (a claim link
// first of all), else drive.past.app — the cookie's drive, or the public demo.
#if targetEnvironment(simulator)
let defaultDriveURL = "http://localhost:8090"
#else
let defaultDriveURL = "https://drive.past.app/"
#endif
enum Drive {
    static var url: URL { URL(string: ProcessInfo.processInfo.environment["DRIVE_URL"] ?? UserDefaults.standard.string(forKey: "driveURL") ?? defaultDriveURL)! }
    // A universal link names a drive: remember it, open the link as given so a claim sets its cookie.
    static func adopt(_ link: URL) -> URL? {
        guard link.host == "past.app", let handle = link.pathComponents.dropFirst().first,
              handle.range(of: "^[a-z0-9][a-z0-9-]{0,31}$", options: .regularExpression) != nil else { return nil }
        UserDefaults.standard.set("https://past.app/\(handle)/", forKey: "driveURL")
        return link
    }
}
let driveBg = UIColor { t in
    t.userInterfaceStyle == .dark
        ? UIColor(red: 12/255, green: 12/255, blue: 11/255, alpha: 1)
        : UIColor(red: 239/255, green: 236/255, blue: 230/255, alpha: 1)
}

@main
struct DriveApp: App {
    @Environment(\.scenePhase) private var phase
    init() {
        let keep = NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("drive"), displayName: "Past")
        NSFileProviderManager.remove(NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("disk"), displayName: "Drive")) { _ in }
        // One-shot: drop the replica + job queue poisoned by pre-pagination extension builds
        // (stale delete/fetch jobs kept the domain in a permanent sync-error state).
        if !UserDefaults.standard.bool(forKey: "fpReset1") {
            NSFileProviderManager.remove(keep) { _ in
                NSFileProviderManager.add(keep) { err in
                    if err == nil { UserDefaults.standard.set(true, forKey: "fpReset1") }
                }
            }
        } else {
            NSFileProviderManager.add(keep) { _ in }
        }
        Backup.register()
        Import.register()
    }
    var body: some Scene {
        WindowGroup {
            WebShell(url: Drive.url)
                .ignoresSafeArea(edges: .bottom)
                .background(Color(uiColor: driveBg).ignoresSafeArea())
                .onOpenURL { link in
                    if let url = Drive.adopt(link) { WebShell.current?.webView?.load(URLRequest(url: url)) }
                }
        }
        .onChange(of: phase) { _, now in
            if now == .background { Backup.schedule(); Import.schedule() } // refresh the requests each time we leave
        }
    }
}

func b64uDec(_ s: String) -> Data? {
    var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    b += String(repeating: "=", count: (4 - b.count % 4) % 4)
    return Data(base64Encoded: b)
}
func b64uEnc(_ d: Data) -> String {
    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

struct WebShell: UIViewRepresentable {
    let url: URL
    static weak var current: Coordinator?

    func makeCoordinator() -> Coordinator { let c = Coordinator(); WebShell.current = c; return c }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "DriveShell"
        config.userContentController.add(context.coordinator, name: "webauthn")
        config.userContentController.add(context.coordinator, name: "photos")
        config.userContentController.add(context.coordinator, name: "store")
        config.userContentController.add(context.coordinator, name: "files")
        let view = WKWebView(frame: .zero, configuration: config)
        view.uiDelegate = context.coordinator
        view.navigationDelegate = context.coordinator
        view.isOpaque = true
        view.backgroundColor = driveBg
        view.scrollView.backgroundColor = driveBg
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.minimumZoomScale = 1
        view.scrollView.maximumZoomScale = 1
        view.scrollView.bouncesZoom = false
        view.scrollView.pinchGestureRecognizer?.isEnabled = false
        context.coordinator.webView = view
        // Files wrote the journal (extension process): tell the page now, not at its next tick.
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            DispatchQueue.main.async { WebShell.current?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('drive-journal'))") }
        }, DiskSession.journalChanged as CFString, nil, .deliverImmediately)
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
        weak var webView: WKWebView?
        private var cbId: String?
        private var authController: ASAuthorizationController?
        let files = FilesHost()

        override init() {
            super.init()
            files.emit = { [weak self] id, ok, err in self?.emitTo(id, ok: ok, err: err) }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.reload()
        }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            showLoadError(webView, error)
        }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            showLoadError(webView, error)
        }
        private func showLoadError(_ webView: WKWebView, _ error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            if ns.code == 102 { return }
            let msg = error.localizedDescription.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            let html = "<meta name=viewport content='width=device-width,initial-scale=1'><body style='font:16px/1.4 -apple-system;padding:48px 24px;color:#1a1916;background:#efece6'><p>\(msg)</p><p><a href='\(Drive.url.absoluteString)'>Retry</a></p>"
            webView.loadHTMLString(html, baseURL: nil)
        }

        // webauthn bridge: {kind: "create"|"get", json: <WebAuthn options JSON>, id: <callback>}.
        // photos bridge: {op: photosList|photosRead|photosDelete, payload: <JSON>, id}.
        // store bridge: {json: <{method,path,url,user,pass,body?}>, id} — direct WebDAV.
        // files bridge: {op, json, id} — SAF trees, temp PUT, disk publish, background.
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            if message.name == "files" {
                guard let body = message.body as? [String: String], let op = body["op"], let id = body["id"] else { return }
                return files.handle(op: op, json: body["json"] ?? "null", cbId: id)
            }
            if message.name == "store" {
                guard let body = message.body as? [String: String], let json = body["json"], let id = body["id"] else { return }
                return storeOp(json: json, cbId: id)
            }
            if message.name == "photos" {
                guard let body = message.body as? [String: String],
                      let op = body["op"], let id = body["id"] else { return }
                let payload = (try? JSONSerialization.jsonObject(with: Data((body["payload"] ?? "null").utf8), options: [.fragmentsAllowed])) as? [String: Any]
                return photos(op: op, payload: payload, cbId: id)
            }
            guard message.name == "webauthn",
                  let body = message.body as? [String: String],
                  let kind = body["kind"], let json = body["json"], let id = body["id"],
                  let opts = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else { return }
            let previous = authController
            authController = nil
            if cbId != nil { fail("canceled") }
            previous?.cancel()
            cbId = id
            let rpId = (opts["rpId"] as? String) ?? ((opts["rp"] as? [String: Any])?["id"] as? String) ?? "localhost"
            let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
            guard let challenge = b64uDec(opts["challenge"] as? String ?? "") else { return fail("invalid challenge") }
            let prfSalt = (((opts["extensions"] as? [String: Any])?["prf"] as? [String: Any])?["eval"] as? [String: Any])?["first"] as? String
            let request: ASAuthorizationRequest
            if kind == "create" {
                let user = opts["user"] as? [String: Any]
                let req = provider.createCredentialRegistrationRequest(
                    challenge: challenge,
                    name: user?["name"] as? String ?? "drive",
                    userID: b64uDec(user?["id"] as? String ?? "") ?? Data())
                req.userVerificationPreference = .required
                if let s = prfSalt, let salt = b64uDec(s) {
                    req.prf = .inputValues(.init(saltInput1: salt, saltInput2: nil))
                }
                request = req
            } else {
                let req = provider.createCredentialAssertionRequest(challenge: challenge)
                req.userVerificationPreference = .required
                if let allow = opts["allowCredentials"] as? [[String: Any]] {
                    req.allowedCredentials = allow.compactMap { d in b64uDec(d["id"] as? String ?? "").map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) } }
                }
                if let s = prfSalt, let salt = b64uDec(s) {
                    req.prf = .inputValues(.init(saltInput1: salt, saltInput2: nil))
                }
                request = req
            }
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            authController = controller
            // get: full sheet so an iCloud Passwords key (other device) is selectable.
            // preferImmediatelyAvailableCredentials skips that and JS then hits create.
            controller.performRequests()
        }

        // Direct WebDAV (STORE=webdav): creds after passkey, bytes off the authorizer.
        private func storeOp(json: String, cbId: String) {
            guard let obj = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
                  let method = obj["method"] as? String,
                  let path = obj["path"] as? String,
                  let base = obj["url"] as? String,
                  let user = obj["user"] as? String,
                  let pass = obj["pass"] as? String
            else { return emitTo(cbId, ok: nil, err: "store: payload") }
            let segs = path.split(separator: "/").map { String($0).addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
            guard let url = URL(string: base.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/" + segs.joined(separator: "/"))
            else { return emitTo(cbId, ok: nil, err: "store: url") }
            var req = URLRequest(url: url)
            req.httpMethod = method == "LIST" ? "PROPFIND" : method
            req.timeoutInterval = 3600 // upload timer only resets on received data; default 60 s kills slow PUTs
            let token = Data("\(user):\(pass)".utf8).base64EncodedString()
            req.setValue("Basic \(token)", forHTTPHeaderField: "Authorization")
            if method == "LIST" {
                req.setValue("infinity", forHTTPHeaderField: "Depth")
                req.setValue("application/xml", forHTTPHeaderField: "Content-Type")
                req.httpBody = Data("<?xml version=\"1.0\"?><propfind xmlns=\"DAV:\"><prop><getcontentlength/><getlastmodified/><resourcetype/></prop></propfind>".utf8)
            } else if method == "PUT", let b64 = obj["body"] as? String, let data = Data(base64Encoded: b64) {
                req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
                req.httpBody = data
            }
            URLSession.shared.dataTask(with: req) { data, resp, err in
                if let err { return self.emitTo(cbId, ok: nil, err: err.localizedDescription) }
                let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
                var out: [String: Any] = ["status": status]
                if method == "GET", let data { out["body"] = data.base64EncodedString() }
                if method == "LIST", let data, let xml = String(data: data, encoding: .utf8) {
                    out["entries"] = Self.parsePropfind(xml, base: base)
                }
                let payload = (try? JSONSerialization.data(withJSONObject: out)).flatMap { String(data: $0, encoding: .utf8) } ?? "{\"status\":\(status)}"
                self.emitTo(cbId, ok: payload, err: nil)
            }.resume()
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
                if let i = path.firstIndex(of: "/") { path = String(path[path.index(after: path.firstIndex(of: "/")!)...]) } // strip host if URL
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

        // ---- photos bridge: OS lists/reads/deletes; the page encrypts/uploads/journals.
        // Responses = JSON values. Delete via PHPhotoLibrary → SYSTEM confirmation.
        private func emitTo(_ cbId: String, ok: String?, err: String?) {
            guard let idJson = jsonStr(cbId) else { return }
            let okJs = ok.flatMap(jsonStr) ?? "null"
            let errJs = err.flatMap(jsonStr) ?? "null"
            DispatchQueue.main.async {
                self.webView?.evaluateJavaScript("window.__driveNativeDone(\(idJson), \(okJs), \(errJs))")
            }
        }
        private func photos(op: String, payload: [String: Any]?, cbId: String) {
            PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
                guard status == .authorized || status == .limited else { return self.emitTo(cbId, ok: nil, err: "photos access denied") }
                switch op {
                case "photosList":
                    var out: [[String: Any]] = []
                    // User library (Recents) in native order.
                    let lib = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumUserLibrary, options: nil).firstObject
                    let fetched = lib.map { PHAsset.fetchAssets(in: $0, options: nil) } ?? PHAsset.fetchAssets(with: nil)
                    fetched.enumerateObjects { asset, _, _ in
                        guard asset.mediaType == .image || asset.mediaType == .video else { return }
                        let res = PHAssetResource.assetResources(for: asset).first { $0.type == .photo || $0.type == .video } ?? PHAssetResource.assetResources(for: asset).first
                        guard let name = res?.originalFilename else { return }
                        out.append(["id": asset.localIdentifier, "name": name, "size": 0,
                                    "mtime": Int((asset.creationDate ?? Date()).timeIntervalSince1970 * 1000)])
                    }
                    let data = (try? JSONSerialization.data(withJSONObject: out)) ?? Data("[]".utf8)
                    self.emitTo(cbId, ok: String(data: data, encoding: .utf8), err: nil)
                case "photosRead":
                    guard let id = payload?["id"] as? String,
                          let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
                          let res = PHAssetResource.assetResources(for: asset).first(where: { $0.type == .photo || $0.type == .video }) ?? PHAssetResource.assetResources(for: asset).first
                    else { return self.emitTo(cbId, ok: nil, err: "media not found") }
                    var buf = Data()
                    let opts = PHAssetResourceRequestOptions()
                    opts.isNetworkAccessAllowed = true
                    PHAssetResourceManager.default().requestData(for: res, options: opts) { buf.append($0) } completionHandler: { err in
                        if let err { return self.emitTo(cbId, ok: nil, err: err.localizedDescription) }
                        let offset = payload?["offset"] as? Int ?? 0
                        let length = payload?["length"] as? Int ?? -1
                        var slice = buf
                        if offset > 0 || length >= 0 {
                            let start = min(max(0, offset), buf.count)
                            let end = length < 0 ? buf.count : min(buf.count, start + length)
                            slice = buf.subdata(in: start..<end)
                        }
                        self.emitTo(cbId, ok: "\"\(slice.base64EncodedString())\"", err: nil)
                    }
                case "photosExport":
                    // Stream the asset into a temp file; the page seals it via
                    // filesRead offset/length — nothing large crosses the bridge.
                    guard let id = payload?["id"] as? String,
                          let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
                          let res = PHAssetResource.assetResources(for: asset).first(where: { $0.type == .photo || $0.type == .video }) ?? PHAssetResource.assetResources(for: asset).first
                    else { return self.emitTo(cbId, ok: nil, err: "media not found") }
                    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("drv-ph-\(UUID().uuidString)")
                    let wopts = PHAssetResourceRequestOptions()
                    wopts.isNetworkAccessAllowed = true
                    PHAssetResourceManager.default().writeData(for: res, toFile: tmp, options: wopts) { err in
                        if let err { try? FileManager.default.removeItem(at: tmp); return self.emitTo(cbId, ok: nil, err: err.localizedDescription) }
                        let size = ((try? FileManager.default.attributesOfItem(atPath: tmp.path))?[.size] as? Int) ?? 0
                        self.emitTo(cbId, ok: "{\"id\":\"\(tmp.lastPathComponent)\",\"path\":\"\(tmp.path)\",\"size\":\(size)}", err: nil)
                    }
                case "photosDelete":
                    guard let ids = payload?["ids"] as? [String] else { return self.emitTo(cbId, ok: nil, err: "ids required") }
                    let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
                    PHPhotoLibrary.shared().performChanges({ PHAssetChangeRequest.deleteAssets(assets) }) { done, err in
                        if done { self.emitTo(cbId, ok: "{\"deleted\":\(assets.count)}", err: nil) }
                        else { self.emitTo(cbId, ok: nil, err: err?.localizedDescription ?? "delete denied") }
                    }
                default:
                    self.emitTo(cbId, ok: nil, err: "unknown op: \(op)")
                }
            }
        }

        func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
            guard controller === authController else { return }
            var out: [String: Any] = ["type": "public-key"]
            if let reg = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration {
                out["id"] = b64uEnc(reg.credentialID)
                out["rawId"] = b64uEnc(reg.credentialID)
                out["response"] = ["clientDataJSON": b64uEnc(reg.rawClientDataJSON), "attestationObject": b64uEnc(reg.rawAttestationObject ?? Data())]
                if let first = reg.prf?.first {
                    out["clientExtensionResults"] = ["prf": ["results": ["first": b64uEnc(first.withUnsafeBytes { Data($0) })]]]
                }
            } else if let a = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
                out["id"] = b64uEnc(a.credentialID)
                out["rawId"] = b64uEnc(a.credentialID)
                out["response"] = ["clientDataJSON": b64uEnc(a.rawClientDataJSON), "authenticatorData": b64uEnc(a.rawAuthenticatorData), "signature": b64uEnc(a.signature), "userHandle": b64uEnc(a.userID)]
                if let first = a.prf?.first {
                    out["clientExtensionResults"] = ["prf": ["results": ["first": b64uEnc(first.withUnsafeBytes { Data($0) })]]]
                }
            } else { return fail("unexpected credential") }
            guard let data = try? JSONSerialization.data(withJSONObject: out) else { return fail("serialization") }
            done(ok: String(data: data, encoding: .utf8)!)
        }

        func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
            guard controller === authController else { return }
            fail(error.localizedDescription)
        }

        private func done(ok: String) { emit(ok: ok, err: nil) }
        private func fail(_ err: String) { emit(ok: nil, err: err) }
        private func emit(ok: String?, err: String?) {
            guard let id = cbId, let idJson = jsonStr(id) else { return }
            cbId = nil
            let okJs = ok.flatMap(jsonStr) ?? "null"
            let errJs = err.flatMap(jsonStr) ?? "null"
            DispatchQueue.main.async {
                self.webView?.evaluateJavaScript("window.__driveNativeDone(\(idJson), \(okJs), \(errJs))")
            }
        }
        private func jsonStr(_ s: String) -> String? {
            (try? JSONSerialization.data(withJSONObject: [s])).flatMap { String(data: $0, encoding: .utf8) }.map { String($0.dropFirst().dropLast()) }
        }

        func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow } ?? ASPresentationAnchor()
        }

        private func present(_ alert: UIAlertController) {
            let window = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .flatMap(\.windows)
                .first { $0.isKeyWindow }
            window?.rootViewController?.present(alert, animated: true)
        }
        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            present(a)
        }
        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Annuler", style: .cancel) { _ in completionHandler(false) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
            present(a)
        }
        func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
            let a = UIAlertController(title: prompt, message: nil, preferredStyle: .alert)
            a.addTextField { $0.text = defaultText }
            a.addAction(UIAlertAction(title: "Annuler", style: .cancel) { _ in completionHandler(nil) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { [weak a] _ in completionHandler(a?.textFields?.first?.text) })
            present(a)
        }
    }
}
