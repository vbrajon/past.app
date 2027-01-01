import FileProvider
import SwiftUI
import UIKit
import WebKit
import AuthenticationServices

// Shell: the E2EE gallery (served by the authorizer) in a WKWebView — one UI for
// every OS. WKWebView has no WebAuthn (Apple limitation): the `webauthn` bridge
// delegates the ceremony to ASAuthorization (native passkeys, PRF included); protocol,
// envelopes and crypto stay in the page (drive.js).
// The drive to open: the last `past.app/<handle>/` this shell showed (a claim link first of all), else
// drive.past.app — a redirect to the cookie's drive, or to the public demo. The service worker lives at
// `past.app/<handle>/`: a cold start must land there, not on the redirect, to open offline.
#if targetEnvironment(simulator)
let defaultDriveURL = "http://localhost:8090"
#else
let defaultDriveURL = "https://drive.past.app/"
#endif
enum Drive {
    static var url: URL { URL(string: ProcessInfo.processInfo.environment["DRIVE_URL"] ?? UserDefaults.standard.string(forKey: "driveURL") ?? defaultDriveURL)! }
    // A drive URL (a universal link, a committed navigation): remember it, return it as given so a claim sets its cookie.
    // An invitation (`/join/<payer>`) is no drive: loaded, never remembered — the claim it redirects to is.
    @discardableResult static func adopt(_ link: URL) -> URL? {
        guard link.host == "past.app", let handle = link.pathComponents.dropFirst().first else { return nil }
        if handle == "join" { return link }
        guard handle.range(of: "^[a-z0-9][a-z0-9-]{0,31}$", options: .regularExpression) != nil else { return nil }
        UserDefaults.standard.set("https://past.app/\(handle)/", forKey: "driveURL")
        return link
    }
    // WKAppBoundDomains (Info.plist): the hosts this web view may load, matched like WebKit does, by registrable domain.
    static let bound = Bundle.main.object(forInfoDictionaryKey: "WKAppBoundDomains") as? [String] ?? []
    static func isBound(_ host: String) -> Bool { bound.contains { host == $0 || host.hasSuffix(".\($0)") } }
}
let driveBg = UIColor { t in
    t.userInterfaceStyle == .dark
        ? UIColor.black
        : UIColor(red: 239/255, green: 236/255, blue: 230/255, alpha: 1)
}

@main
struct DriveApp: App {
    @Environment(\.scenePhase) private var phase
    init() {
        Diag.start()
        NSFileProviderManager.remove(NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("disk"), displayName: "Drive")) { _ in }
        // The Files domain is not added here: FilesHost.signalFP adds it on the first publishDisk, once a session exists.
        Backup.register()
        Import.register()
        Index.register()
        Memories.register()
    }
    var body: some Scene {
        WindowGroup {
            WebShell(url: Drive.url)
                .ignoresSafeArea(.container) // the page bleeds under the status bar and home indicator (it pads with env(safe-area-inset-*)); the keyboard still shrinks it, so a bottom bar rides above it
                .background(Color(uiColor: driveBg).ignoresSafeArea())
                .onOpenURL { WebShell.open($0) }
        }
        .onChange(of: phase) { _, now in
            Diag.note("scene \(now)")
            Index.screen(now == .active) // a background pass — the index's, the memories' — stops for the screen
            if now != .inactive { FilesHost.front(now == .active) } // the quick unlock's grace: a short absence keeps the drive open
            if now == .background { Backup.schedule(); Import.schedule(); Index.schedule(); Memories.schedule(); Memories.kick() } // refresh the requests each time we leave; a plan in the ~30 s iOS grants
        }
    }
}

struct WebShell: UIViewRepresentable {
    let url: URL
    static weak var current: Coordinator?
    private static var pending: URL? // a link that came before the view: the view loads it instead of the drive

    /// A link into the drive (a universal link, a widget, a memory's notification): into the page already open when
    /// it takes it (app.js driveOpen: a search of its own drive, routed in place — a load would keep the old page in
    /// memory beside the new one, and WebContent dies of two drives), else loaded now, or by the view to come.
    static func open(_ link: URL) {
        guard let url = Drive.adopt(link) else { return }
        guard let view = current?.webView else { pending = url; return }
        view.callAsyncJavaScript("return window.driveOpen?.(href) === true", arguments: ["href": url.absoluteString], in: nil, in: .page) { r in
            if case .success(let v) = r, v as? Bool == true { return }
            view.load(URLRequest(url: url))
        }
    }

    func makeCoordinator() -> Coordinator { let c = Coordinator(); WebShell.current = c; return c }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "DriveShell"
        // Service workers run only for app-bound domains (WKAppBoundDomains): sw.js keeps the page and
        // its modules on the device, so a killed app reopens offline. Bridges stay on those domains too.
        config.limitsNavigationsToAppBoundDomains = true
        config.userContentController.add(context.coordinator, name: "webauthn")
        config.userContentController.add(context.coordinator, name: "photos")
        config.userContentController.add(context.coordinator, name: "store")
        config.userContentController.add(context.coordinator, name: "files")
        let view = WKWebView(frame: .zero, configuration: config)
        view.uiDelegate = context.coordinator
        view.navigationDelegate = context.coordinator
        #if DEBUG
        view.isInspectable = true // Safari › Develop › <device> › Past: timelines, heap, console
        #endif
        // Opaque, WebKit paints white until the page's first frame whatever the colour set here; translucent it shows
        // driveBg, and the page's html carries the same colour inline, so no frame is ever white.
        view.isOpaque = false
        view.backgroundColor = driveBg
        view.scrollView.backgroundColor = driveBg
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.bounces = false // the page is the app: its own views scroll, the shell never rubber-bands
        view.scrollView.minimumZoomScale = 1
        view.scrollView.maximumZoomScale = 1
        view.scrollView.bouncesZoom = false
        view.scrollView.pinchGestureRecognizer?.isEnabled = false
        context.coordinator.webView = view
        // Files wrote the journal (extension process): tell the page now, not at its next tick.
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            DispatchQueue.main.async { WebShell.current?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('drive-journal'))") }
        }, DiskSession.journalChanged as CFString, nil, .deliverImmediately)
        view.load(URLRequest(url: WebShell.pending ?? url))
        WebShell.pending = nil
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
        weak var webView: WKWebView?
        let files = FilesHost()
        private let passkeys = PasskeyBridge()

        override init() {
            super.init()
            files.emit = { [weak self] id, ok, err in self?.emitTo(id, ok: ok, err: err) }
            passkeys.emit = { [weak self] id, ok, err in self?.emitTo(id, ok: ok, err: err) }
            passkeys.anchor = { UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow } ?? ASPresentationAnchor() }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            // The page's process, not this one: iOS reclaimed it (memory, most often). The reload is what the user
            // sees as a flash; the line is what says how much room there was.
            Diag.note("webcontent gone footprint=\(Diag.footprintMB())MB available=\(Diag.availableMB())MB")
            webView.reload()
        }
        // Where the page really is (drive.past.app/ redirected): the next cold start goes straight there.
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            if let url = webView.url { Drive.adopt(url) }
        }
        // A host outside WKAppBoundDomains would fail here ("App-bound domain failure"): Stripe's billing portal
        // and any other outside link open in Safari instead.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if action.targetFrame?.isMainFrame != false, let url = action.request.url, let host = url.host?.lowercased(), !Drive.isBound(host) {
                UIApplication.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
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

        // webauthn / store / photos: Bridges.swift. files bridge: {op, json, id} — SAF trees, temp PUT, disk publish, background, import.
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: String], let id = body["id"] else { return }
            let emit: (String, String?, String?) -> Void = { [weak self] id, ok, err in self?.emitTo(id, ok: ok, err: err) }
            switch message.name {
            case "files": if let op = body["op"] { files.handle(op: op, json: body["json"] ?? "null", cbId: id) }
            case "store": if let json = body["json"] { StoreBridge.op(json: json, cbId: id, emit: emit) }
            case "photos":
                guard let op = body["op"] else { return }
                let payload = (try? JSONSerialization.jsonObject(with: Data((body["payload"] ?? "null").utf8), options: [.fragmentsAllowed])) as? [String: Any]
                PhotosBridge.op(op, payload: payload, cbId: id, emit: emit)
            case "webauthn": if let kind = body["kind"], let json = body["json"] { passkeys.handle(kind: kind, json: json, cbId: id) }
            default: break
            }
        }

        private func emitTo(_ cbId: String, ok: String?, err: String?) {
            guard let idJson = jsonStr(cbId) else { return }
            let okJs = ok.flatMap(jsonStr) ?? "null"
            let errJs = err.flatMap(jsonStr) ?? "null"
            DispatchQueue.main.async {
                self.webView?.evaluateJavaScript("window.__driveNativeDone(\(idJson), \(okJs), \(errJs))")
            }
        }
        private func jsonStr(_ s: String) -> String? {
            (try? JSONSerialization.data(withJSONObject: [s])).flatMap { String(data: $0, encoding: .utf8) }.map { String($0.dropFirst().dropLast()) }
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
