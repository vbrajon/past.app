import FileProvider
import SwiftUI
import UIKit
import WebKit
import AuthenticationServices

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
        Index.register()
    }
    var body: some Scene {
        WindowGroup {
            WebShell(url: Drive.url)
                .ignoresSafeArea(.container) // the page bleeds under the status bar and home indicator (it pads with env(safe-area-inset-*)); the keyboard still shrinks it, so a bottom bar rides above it
                .background(Color(uiColor: driveBg).ignoresSafeArea())
                .onOpenURL { link in
                    if let url = Drive.adopt(link) { WebShell.current?.webView?.load(URLRequest(url: url)) }
                }
        }
        .onChange(of: phase) { _, now in
            if now == .background { Backup.schedule(); Import.schedule(); Index.schedule() } // refresh the requests each time we leave
        }
    }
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
        config.userContentController.add(context.coordinator, name: "diag")
        config.userContentController.addUserScript(WKUserScript(source: """
        (() => {
          const send = (m) => { try { webkit.messageHandlers.diag.postMessage({ id: "diag", msg: String(m).slice(0, 400) }) } catch {} };
          addEventListener("error", (e) => send("error " + (e.message || "") + " @" + (e.filename || "") + ":" + (e.lineno || "")), true);
          addEventListener("unhandledrejection", (e) => send("reject " + (e.reason && (e.reason.stack || e.reason.message) || e.reason)));
          addEventListener("pagehide", () => send("pagehide"));
          const ce = console.error.bind(console); console.error = (...a) => { send("console " + a.join(" ")); ce(...a) };
          const on = (v) => {
            if (v.__diag) return; v.__diag = 1;
            for (const t of ["error", "stalled", "waiting", "emptied", "abort", "ended", "loadedmetadata"])
              v.addEventListener(t, () => send("video " + t + " err=" + (v.error && v.error.code) + " t=" + v.currentTime.toFixed(1) + " net=" + v.networkState + " ready=" + v.readyState));
          };
          new MutationObserver(() => document.querySelectorAll("video").forEach(on)).observe(document.documentElement, { childList: true, subtree: true });
          addEventListener("DOMContentLoaded", () => document.querySelectorAll("video").forEach(on));
          const want = new URLSearchParams(location.search).get("diagplay");
          if (want) {
            const tick = setInterval(() => {
              const v = document.querySelector("video");
              if (!v) {
                const tile = document.querySelector("[data-act='photo'][data-id='" + want + "']");
                if (tile) tile.click(); else send("waiting for tile " + want + " tiles=" + document.querySelectorAll("[data-act='photo']").length);
                return;
              }
              if (v.paused) v.play().catch((e) => send("play rejected " + e));
              const b = []; for (let i = 0; i < v.buffered.length; i++) b.push(v.buffered.start(i).toFixed(1) + "-" + v.buffered.end(i).toFixed(1));
              send("tick t=" + v.currentTime.toFixed(1) + " paused=" + v.paused + " ready=" + v.readyState + " buf=[" + b.join(",") + "]");
            }, 2000);
            addEventListener("pagehide", () => clearInterval(tick));
          }
          send("boot " + location.href);
        })()
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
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
            print("DRIVE-DIAG webcontent terminated footprint=\(footprintMB())MB")
            webView.reload()
        }
        private func footprintMB() -> Int {
            var info = task_vm_info_data_t()
            var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
            let ok = withUnsafeMutablePointer(to: &info) {
                $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
            }
            return ok == KERN_SUCCESS ? Int(info.phys_footprint) / 1_048_576 : -1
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
            case "diag": print("DRIVE-DIAG \(body["msg"] ?? "") footprint=\(footprintMB())MB")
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
