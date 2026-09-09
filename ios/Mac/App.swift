import AppKit
import AuthenticationServices
import SwiftUI
import WebKit

// Mac shell: the same E2EE gallery in a WKWebView, the same bridges as the iOS shell (Bridges.swift, Files.swift,
// Import.swift), no background-task dance — a Mac app keeps running. What only this shell adds: Takeout download
// links dropped on the page are fetched here (Takeout.swift), a few zips ahead of the import, and imported natively.
// The drive to open: `DRIVE_URL` env, else the remembered `past.app/<handle>`, else drive.past.app — the cookie's drive.
enum Drive {
    static var url: URL { URL(string: ProcessInfo.processInfo.environment["DRIVE_URL"] ?? UserDefaults.standard.string(forKey: "driveURL") ?? "https://drive.past.app/")! }
}

@main
struct PastApp: App {
    init() { Index.register() } // a minute after launch, then every half hour while idle: the photo index, natively
    var body: some Scene {
        WindowGroup {
            WebShell(url: Drive.url).frame(minWidth: 720, minHeight: 480)
                // `open "past://takeout?url=<archive page or download link>"`: the same queue as a drop on the page.
                .onOpenURL { link in
                    guard link.scheme == "past", link.host == "takeout" else { return }
                    Takeout.shared.add(URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems?.filter { $0.name == "url" }.compactMap(\.value) ?? [])
                }
        }
        .windowStyle(.hiddenTitleBar)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .toolbar) {
                Button("Reload") { WebShell.current?.webView?.reload() }.keyboardShortcut("r")
            }
        }
    }
}

struct WebShell: NSViewRepresentable {
    let url: URL
    static weak var current: Coordinator?

    func makeCoordinator() -> Coordinator { let c = Coordinator(); WebShell.current = c; return c }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "DriveShell"
        config.userContentController.add(context.coordinator, name: "webauthn")
        config.userContentController.add(context.coordinator, name: "photos")
        config.userContentController.add(context.coordinator, name: "store")
        config.userContentController.add(context.coordinator, name: "files")
        // The page's one Mac-only capability: `importLinks` (drive.hasLinks in drive.js).
        config.userContentController.addUserScript(WKUserScript(source: "window.DriveShellLinks = true", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let view = WKWebView(frame: .zero, configuration: config)
        view.uiDelegate = context.coordinator
        view.navigationDelegate = context.coordinator
        #if DEBUG
        view.isInspectable = true // Safari › Develop: the page's console, the one way to see a swallowed boot error
        #endif
        Takeout.shared.page = { js in DispatchQueue.main.async { view.evaluateJavaScript(js) } }
        // A queue left from the last run starts at the page's first `importState`, after its unlock: Google's window
        // would otherwise ask for its passkey over the drive's own Touch ID prompt.
        context.coordinator.webView = view
        view.load(URLRequest(url: url))
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
        weak var webView: WKWebView?
        let files = FilesHost()
        private let passkeys = PasskeyBridge()

        override init() {
            super.init()
            files.emit = { [weak self] id, ok, err in self?.emitTo(id, ok: ok, err: err) }
            passkeys.emit = { [weak self] id, ok, err in self?.emitTo(id, ok: ok, err: err) }
            passkeys.anchor = { [weak self] in self?.webView?.window ?? NSApp.keyWindow ?? ASPresentationAnchor() }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { showLoadError(webView, error) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { showLoadError(webView, error) }
        private func showLoadError(_ webView: WKWebView, _ error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            if ns.code == 102 { return }
            let msg = error.localizedDescription.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            let html = "<body style='font:15px/1.4 -apple-system;padding:48px 24px;color:#1a1916;background:#efece6'><p>\(msg)</p><p><a href='\(Drive.url.absoluteString)'>Retry</a></p>"
            webView.loadHTMLString(html, baseURL: nil)
        }
        // A link that leaves the drive (share page, marketing, Google) opens in the browser.
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url, url.host != Drive.url.host {
                NSWorkspace.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
        }
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
            return nil
        }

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
            DispatchQueue.main.async { self.webView?.evaluateJavaScript("window.__driveNativeDone(\(idJson), \(okJs), \(errJs))") }
        }
        private func jsonStr(_ s: String) -> String? {
            (try? JSONSerialization.data(withJSONObject: [s])).flatMap { String(data: $0, encoding: .utf8) }.map { String($0.dropFirst().dropLast()) }
        }

        // Native dialogs for the page's alert / confirm / prompt, as sheets on the drive window.
        private func sheet(_ message: String, cancel: Bool, field: NSTextField? = nil, _ then: @escaping (Bool) -> Void) {
            let a = NSAlert()
            a.messageText = message
            a.addButton(withTitle: "OK")
            if cancel { a.addButton(withTitle: "Annuler") }
            if let field { field.frame = NSRect(x: 0, y: 0, width: 320, height: 24); a.accessoryView = field; a.window.initialFirstResponder = field }
            guard let window = webView?.window else { return then(a.runModal() == .alertFirstButtonReturn) }
            a.beginSheetModal(for: window) { then($0 == .alertFirstButtonReturn) }
        }
        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            sheet(message, cancel: false) { _ in completionHandler() }
        }
        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            sheet(message, cancel: true, completionHandler)
        }
        func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
            let field = NSTextField(string: defaultText ?? "")
            sheet(prompt, cancel: true, field: field) { ok in completionHandler(ok ? field.stringValue : nil) }
        }
    }
}
