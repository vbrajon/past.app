import AppKit
import os.log
import UserNotifications
import WebKit

/// Takeout download links, dropped on the page (`importLinks`). One at a time: a WKWebView holding the user's
/// Google session fetches the zip into Import.dir — Google's sign-in and "verify it's you" pages show in this
/// window, the download itself is a WKDownload — then the page plans it with every group ticked (`drive-import`)
/// and Import runs it. The next link waits until the page has answered (`takeoutNext`) and the plan is gone,
/// so one zip lives on disk at a time. `takeout-links.json` survives a relaunch; a failed download goes to the
/// back of the queue.
final class Takeout: NSObject, WKNavigationDelegate, WKDownloadDelegate {
    static let shared = Takeout()
    var page: (String) -> Void = { _ in }
    private var window: NSWindow?
    private var web: WKWebView?
    private var progress: NSKeyValueObservation?
    private var dest: URL?
    private var downloading = false
    private var awaitingPage = false // the last zip landed, the page has not planned it yet
    private var worked = false // something was imported since the queue was last empty: say so at the end

    private static var file: URL { DiskSession.dir.appendingPathComponent("takeout-links.json") }
    private(set) var links: [String] {
        get { (try? Data(contentsOf: Self.file)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String] } ?? [] }
        set {
            try? FileManager.default.createDirectory(at: DiskSession.dir, withIntermediateDirectories: true)
            if newValue.isEmpty { try? FileManager.default.removeItem(at: Self.file) }
            else if let d = try? JSONSerialization.data(withJSONObject: newValue) { try? d.write(to: Self.file, options: .atomic) }
        }
    }

    func add(_ urls: [String]) {
        var l = links
        for u in urls where URL(string: u)?.scheme?.hasPrefix("http") == true && !l.contains(u) { l.append(u) }
        links = l
        pump()
    }

    /// The page has planned (or dismissed) the last zip: the queue may move.
    func next() {
        awaitingPage = false
        pump()
    }

    /// Stop import: the queue goes with the plan.
    func clear() {
        links = []
        awaitingPage = false
        expanding = false
        worked = false
        window?.orderOut(nil)
    }

    func pump() {
        DispatchQueue.main.async {
            guard !self.downloading, !self.awaitingPage else { return }
            guard let link = self.links.first else {
                if self.worked, Import.state() == nil {
                    self.worked = false
                    self.window?.orderOut(nil)
                    let c = UNMutableNotificationContent()
                    c.title = "Takeout imported"
                    c.body = "Every link is on the drive."
                    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "takeout", content: c, trigger: nil))
                }
                return
            }
            if Import.state() != nil { return self.later() } // the last zip is still importing, or the page has not read its end
            self.downloading = true
            self.worked = true
            self.expanding = !Self.isDownload(link) // an archive page: its links replace it once the page has rendered them
            self.open(link)
        }
    }
    private func later() { DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.pump() } }

    private func open(_ link: String) {
        if web == nil {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .default() // the Google session persists across links and launches
            let w = WKWebView(frame: NSRect(x: 0, y: 0, width: 720, height: 640), configuration: config)
            w.navigationDelegate = self
            // Google refuses sign-in to a bare WebKit UA ("this browser may not be secure"): say Safari, which this is.
            w.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
            let win = NSWindow(contentRect: w.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            win.contentView = w
            win.isReleasedWhenClosed = false
            win.center()
            web = w
            window = win
        }
        window?.title = "Takeout · fetching…"
        window?.makeKeyAndOrderFront(nil)
        web?.load(URLRequest(url: URL(string: link)!))
    }

    /// `takeout.google.com/takeout/download?j=…&i=N` is a zip; anything else on Takeout is a page listing them.
    private static func isDownload(_ link: String) -> Bool { link.contains("/takeout/download") }
    private var expanding = false
    private var expandTries = 0
    // The archive page is rendered by JavaScript after load, behind Google's sign-in if the session is cold:
    // ask it for its download anchors once a second until they show, on every navigation that completes.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        log.notice("takeout: loaded \(webView.url?.absoluteString ?? "-", privacy: .public) expanding=\(self.expanding)")
        guard expanding else { return }
        expandTries = 0
        expand(webView)
    }
    private let log = Logger(subsystem: "com.vbrajon.drive", category: "takeout")
    private func expand(_ webView: WKWebView) {
        guard expanding, expandTries < 60 else { return }
        expandTries += 1
        // Takeout renders relative `takeout/download?j=…&i=N` hrefs; `.href` resolves them.
        webView.evaluateJavaScript("[...document.querySelectorAll('a[href*=\"takeout/download\"]')].map(a => a.href)") { [weak self] r, err in
            guard let self, self.expanding else { return }
            let found = (r as? [String] ?? []).filter { $0.hasPrefix("https://takeout.google.com/") }
            if self.expandTries % 10 == 1 { self.log.notice("takeout: probe \(self.expandTries) at \(webView.url?.absoluteString ?? "-", privacy: .public): \(found.count) links \(err.map { String(describing: $0) } ?? "", privacy: .public)") }
            guard !found.isEmpty else { return DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.expand(webView) } }
            let part = { (u: String) in Int(URLComponents(string: u)?.queryItems?.first { $0.name == "i" }?.value ?? "") ?? 0 }
            var l = Array(self.links.dropFirst())
            for u in Array(Set(found)).sorted(by: { part($0) < part($1) }) where !l.contains(u) { l.append(u) }
            self.links = l
            self.expanding = false
            self.downloading = false
            self.window?.title = "Takeout · \(found.count) zips"
            self.pump()
        }
    }

    // A response the view cannot show, or served as an attachment, is the zip.
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        decisionHandler(!navigationResponse.canShowMIMEType || disposition.contains("attachment") ? .download : .allow)
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
        progress = download.progress.observe(\.fractionCompleted, options: [.new]) { [weak self] p, _ in
            DispatchQueue.main.async { self?.window?.title = "Takeout · downloading \(Int(p.fractionCompleted * 100)) %" }
        }
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let dst = Import.dir.appendingPathComponent("0-\(suggestedFilename)")
        try? FileManager.default.removeItem(at: dst)
        dest = dst
        completionHandler(dst)
    }
    func downloadDidFinish(_ download: WKDownload) {
        progress = nil
        downloading = false
        awaitingPage = true
        links = Array(links.dropFirst())
        guard let dst = dest else { return next() }
        let size = ((try? FileManager.default.attributesOfItem(atPath: dst.path))?[.size] as? Int) ?? 0
        window?.title = "Takeout · importing \(dst.lastPathComponent.dropFirst(2))"
        let zip: [String: Any] = ["id": dst.lastPathComponent, "name": String(dst.lastPathComponent.dropFirst(2)), "size": size]
        let json = String(data: try! JSONSerialization.data(withJSONObject: [zip]), encoding: .utf8)!
        page("window.dispatchEvent(new CustomEvent('drive-import', { detail: \(json) }))")
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { failed(error) }
    // A link that does not resolve (expired, offline) fails like a download would.
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }
    private func failed(_ error: Error) {
        if [NSURLErrorCancelled, 102].contains((error as NSError).code) { return } // 102: frame load interrupted — the response became a download
        progress = nil
        expanding = false
        downloading = false
        if let dst = dest { try? FileManager.default.removeItem(at: dst) }
        dest = nil
        window?.title = "Takeout · failed: \(error.localizedDescription)"
        var l = links
        if !l.isEmpty { l.append(l.removeFirst()) }
        links = l
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) { self.pump() }
    }
}
