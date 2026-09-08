import AppKit
import os.log
import SwiftUI
import UserNotifications
import WebKit

/// Takeout download links, dropped on the page (`importLinks`) or handed by `past://takeout?url=`. One at a time:
/// a WKWebView holding the user's Google session fetches the zip into Import.dir — an archive page first expands
/// into its `takeout/download?…&i=N` links — then the page plans it with every group ticked (`drive-import`) and
/// Import runs it. The next link waits until the page has answered (`takeoutNext`) and the plan is gone, so one
/// zip lives on disk at a time, and never starts unless the disk holds it plus a margin. `takeout-links.json`
/// survives a relaunch; a failed download goes to the back of the queue. The panel (`TakeoutView`) lists the queue
/// and shows Google's page only while Google wants the user (sign-in, "verify it's you").
final class Takeout: NSObject, ObservableObject, WKNavigationDelegate, WKDownloadDelegate {
    static let shared = Takeout()
    var page: (String) -> Void = { _ in }

    struct Row: Identifiable {
        let id: String // the link
        var name: String
        var state: State
        enum State { case queued, page, downloading(Double), importing(Int, Int), done(Int, Int), failed(String) }
    }
    @Published private(set) var rows: [Row] = []
    @Published private(set) var needsUser = false // Google's page is showing something only the user can answer
    @Published private(set) var free: Int64 = 0

    private static let margin: Int64 = 2 << 30 // beyond the zip: the item being sealed, twice, and breathing room
    private static var file: URL { DiskSession.dir.appendingPathComponent("takeout-links.json") }
    private let log = Logger(subsystem: "com.vbrajon.drive", category: "takeout")
    private var window: NSWindow?
    private(set) var web: WKWebView?
    private var download: WKDownload?
    private var progress: NSKeyValueObservation?
    private var dest: URL?
    private var downloading = false
    private var expanding = false
    private var expandTries = 0
    private var awaitingPage = false // the last zip landed, the page has not planned it yet
    private var worked = false // something was imported since the queue was last empty: say so at the end
    private var ticker: Timer?

    // The queue lives here; the file mirrors it. Reading the file on every access let one failed read (a write in
    // flight from another thread) come back empty and be written back as the new truth — the queue vanished once.
    private var queue: [String] = (try? Data(contentsOf: Takeout.file)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String] } ?? []
    private(set) var links: [String] {
        get { queue }
        set {
            queue = newValue
            try? FileManager.default.createDirectory(at: DiskSession.dir, withIntermediateDirectories: true)
            if newValue.isEmpty { try? FileManager.default.removeItem(at: Self.file) }
            else if let d = try? JSONSerialization.data(withJSONObject: newValue) { try? d.write(to: Self.file, options: .atomic) }
            syncRows()
        }
    }

    func add(_ urls: [String]) {
        DispatchQueue.main.async {
            var l = self.links
            for u in urls where URL(string: u)?.scheme?.hasPrefix("http") == true && !l.contains(u) { l.append(u) }
            self.links = l
            self.pump()
        }
    }

    /// The page answered the last zip: planned (the link is done) or not — locked drive, an error — in which case the
    /// zip stays where it is and is offered again in 30 s; the queue never moves past it.
    func next(ok: Bool) {
        DispatchQueue.main.async {
            guard ok else {
                if let link = self.links.first { self.set(link, .failed("waiting for the page (unlocked?)")) }
                return DispatchQueue.main.asyncAfter(deadline: .now() + 30) { self.offer() }
            }
            self.awaitingPage = false
            if let link = self.links.first, case .importing = self.rows.first(where: { $0.id == link })?.state { self.links = Array(self.links.dropFirst()) }
            self.pump()
        }
    }
    /// The landed zip, to the page.
    private func offer() {
        guard awaitingPage, let link = links.first, let dst = dest else { return next(ok: true) }
        set(link, .importing(0, 0))
        let size = ((try? FileManager.default.attributesOfItem(atPath: dst.path))?[.size] as? Int) ?? 0
        let zip: [String: Any] = ["id": dst.lastPathComponent, "name": String(dst.lastPathComponent.dropFirst(2)), "size": size]
        let json = String(data: try! JSONSerialization.data(withJSONObject: [zip]), encoding: .utf8)!
        page("window.dispatchEvent(new CustomEvent('drive-import', { detail: \(json) }))")
    }

    /// Stop import: the queue goes with the plan.
    func clear() {
        DispatchQueue.main.async {
            self.download?.cancel()
            self.links = []
            self.rows = []
            self.awaitingPage = false
            self.expanding = false
            self.downloading = false
            self.worked = false
            self.window?.orderOut(nil)
        }
    }

    func pump() {
        DispatchQueue.main.async {
            self.tick()
            guard !self.downloading, !self.awaitingPage else { return }
            guard let link = self.links.first else {
                if self.worked, Import.state() == nil {
                    self.worked = false
                    let c = UNMutableNotificationContent()
                    c.title = "Takeout imported"
                    c.body = "Every link is on the drive."
                    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "takeout", content: c, trigger: nil))
                }
                return
            }
            if Import.state() != nil { return self.later(5) } // the last zip is still importing, or the page has not read its end
            self.downloading = true
            self.worked = true
            self.expanding = !Self.isDownload(link)
            self.set(link, .page)
            self.open(link)
        }
    }
    private func later(_ s: Double) { DispatchQueue.main.asyncAfter(deadline: .now() + s) { self.pump() } }

    // ---- panel ----

    private func open(_ link: String) {
        if web == nil {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .default() // the Google session persists across links and launches
            let w = WKWebView(frame: NSRect(x: 0, y: 0, width: 640, height: 480), configuration: config)
            w.navigationDelegate = self
            // Google refuses sign-in to a bare WebKit UA ("this browser may not be secure"): say Safari, which this is.
            w.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
            web = w
            let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 420), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            win.title = "Takeout"
            win.contentViewController = NSHostingController(rootView: TakeoutView(model: self))
            win.isReleasedWhenClosed = false
            win.center()
            window = win
            ticker = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.tick() }
        }
        window?.makeKeyAndOrderFront(nil)
        needsUser = false
        web?.load(URLRequest(url: URL(string: link)!))
    }

    /// Rows follow the queue; the import's own progress rides on the row of the zip that landed last.
    private func syncRows() {
        var seen = Set<String>()
        var out: [Row] = []
        for l in links where !seen.contains(l) {
            seen.insert(l)
            out.append(rows.first { $0.id == l } ?? Row(id: l, name: Self.name(of: l), state: .queued))
        }
        for r in rows where !seen.contains(r.id) { if case .done = r.state { out.append(r) }; if case .failed = r.state { out.append(r) }; if case .importing = r.state { out.append(r) } }
        rows = out
    }
    private func set(_ link: String, _ state: Row.State, name: String? = nil) {
        if let i = rows.firstIndex(where: { $0.id == link }) { rows[i].state = state; if let name { rows[i].name = name } }
        else { rows.append(Row(id: link, name: name ?? Self.name(of: link), state: state)) }
    }
    private func tick() {
        free = (try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage) ?? 0
        guard let st = Import.state(), let i = rows.lastIndex(where: { if case .importing = $0.state { return true }; return false }) else { return }
        let done = st["done"] as? Int ?? 0, total = st["total"] as? Int ?? 0
        rows[i].state = st["finished"] as? Bool == true ? .done(done, st["failed"] as? Int ?? 0) : .importing(done, total)
    }
    private static func name(of link: String) -> String {
        if let i = URLComponents(string: link)?.queryItems?.first(where: { $0.name == "i" })?.value { return "Zip \(Int(i).map { $0 + 1 } ?? 0)" }
        return isDownload(link) ? "Zip" : "Archive page"
    }

    // ---- links from an archive page ----

    /// `takeout.google.com/takeout/download?j=…&i=N` is a zip; anything else on Takeout is a page listing them.
    private static func isDownload(_ link: String) -> Bool { link.contains("/takeout/download") }

    // The archive page is rendered by JavaScript after load, behind Google's sign-in if the session is cold:
    // ask it for its download anchors once a second until they show, on every navigation that completes.
    // A navigation that lands off takeout.google.com — accounts.google.com — is Google asking the user.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        log.notice("takeout: loaded \(webView.url?.absoluteString ?? "-", privacy: .public) expanding=\(self.expanding)")
        needsUser = webView.url?.host != "takeout.google.com"
        if let url = webView.url, quotaExceeded(url) { return spend("Google download quota spent for this archive") }
        guard expanding else { return }
        expandTries = 0
        expand(webView)
    }
    private func expand(_ webView: WKWebView) {
        guard expanding, expandTries < 60 else { if expanding { needsUser = true }; return }
        expandTries += 1
        // Takeout renders relative `takeout/download?j=…&i=N` hrefs; `.href` resolves them.
        webView.evaluateJavaScript("[...document.querySelectorAll('a[href*=\"takeout/download\"]')].map(a => a.href)") { [weak self] r, _ in
            guard let self, self.expanding else { return }
            let found = (r as? [String] ?? []).filter { $0.hasPrefix("https://takeout.google.com/") }
            guard !found.isEmpty else { return DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.expand(webView) } }
            let part = { (u: String) in Int(URLComponents(string: u)?.queryItems?.first { $0.name == "i" }?.value ?? "") ?? 0 }
            var l = Array(self.links.dropFirst())
            for u in Array(Set(found)).sorted(by: { part($0) < part($1) }) where !l.contains(u) { l.append(u) }
            self.rows.removeAll { $0.id == self.links.first }
            self.links = l
            self.expanding = false
            self.downloading = false
            self.log.notice("takeout: \(found.count) links from the archive page")
            self.pump()
        }
    }
    /// Google refuses a programmatic fetch of a download link (`vary: Sec-Fetch-*`, `cross-origin-resource-policy:
    /// same-site`): only a navigation gets the bytes, so a zip is downloaded whole, never by range. It also caps how
    /// many times one archive may be downloaded — past that the link redirects to the page with `quotaExceeded=true`.
    /// That link is dropped, not retried: retrying spends what is left of the quota.
    private func quotaExceeded(_ url: URL) -> Bool { url.query?.contains("quotaExceeded=true") == true }
    /// The link is over: dropped from the queue, its row keeps the reason. Retrying would spend more quota.
    private func spend(_ why: String) {
        progress = nil
        download = nil
        expanding = false
        downloading = false
        if let dst = dest { try? FileManager.default.removeItem(at: dst) }
        dest = nil
        if let first = links.first { set(first, .failed(why)) }
        links = Array(links.dropFirst())
        later(2)
    }

    // ---- download ----

    // A response the view cannot show, or served as an attachment, is the zip.
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        decisionHandler(!navigationResponse.canShowMIMEType || disposition.contains("attachment") ? .download : .allow)
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
        self.download = download
        needsUser = false
        progress = download.progress.observe(\.fractionCompleted, options: [.new]) { [weak self] p, _ in
            DispatchQueue.main.async {
                guard let self, let link = self.links.first else { return }
                self.set(link, .downloading(p.fractionCompleted))
                if self.free < Self.margin / 2 { download.cancel(); self.failed("disk full") } // the guard below saw room; something else took it
            }
        }
    }
    /// The zip lands in the import dir — if the disk holds it with a margin; else the link waits at the front.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        tick()
        let need = response.expectedContentLength > 0 ? response.expectedContentLength + Self.margin : Self.margin
        guard free >= need else {
            completionHandler(nil)
            let gb = { (n: Int64) in String(format: "%.1f GB", Double(n) / 1e9) }
            log.notice("takeout: \(gb(self.free), privacy: .public) free, \(gb(need), privacy: .public) needed")
            if let link = links.first { set(link, .failed("needs \(gb(need)) free, \(gb(free)) left")) }
            downloading = false
            later(300) // the user makes room; the same link retries
            return
        }
        let dst = Import.dir.appendingPathComponent("0-\(suggestedFilename)")
        try? FileManager.default.removeItem(at: dst)
        dest = dst
        if let link = links.first { set(link, .downloading(0), name: suggestedFilename) }
        completionHandler(dst)
    }
    func downloadDidFinish(_ download: WKDownload) {
        progress = nil
        self.download = nil
        downloading = false
        awaitingPage = true
        offer()
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if (error as NSError).code == NSURLErrorCancelled { return } // a refused destination, Stop: handled where decided
        failed(error.localizedDescription)
    }
    // A link that does not resolve (expired, offline) fails like a download would.
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if [NSURLErrorCancelled, 102].contains((error as NSError).code) { return } // 102: frame load interrupted — the response became a download
        failed(error.localizedDescription)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if [NSURLErrorCancelled, 102].contains((error as NSError).code) { return }
        failed(error.localizedDescription)
    }
    private func failed(_ why: String) {
        progress = nil
        download = nil
        expanding = false
        downloading = false
        if let dst = dest { try? FileManager.default.removeItem(at: dst) }
        dest = nil
        var l = links
        if let first = l.first {
            set(first, .failed(why))
            l.append(l.removeFirst())
        }
        links = l
        later(60)
    }
}

/// The Takeout panel: the queue with one line per zip, the disk, Google's page when it wants the user.
struct TakeoutView: View {
    @ObservedObject var model: Takeout

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            List(model.rows) { r in
                HStack {
                    Text(r.name).frame(width: 220, alignment: .leading).lineLimit(1)
                    switch r.state {
                    case .queued: Text("waiting").foregroundStyle(.secondary)
                    case .page: Text("reading the archive page…").foregroundStyle(.secondary)
                    case .downloading(let f): ProgressView(value: f).frame(width: 160); Text("\(Int(f * 100)) %").monospacedDigit()
                    case .importing(let d, let t): Text(t > 0 ? "importing \(d)/\(t)" : "planning…").foregroundStyle(.secondary)
                    case .done(let d, let f): Text("\(d) imported" + (f > 0 ? ", \(f) failed" : "")).foregroundStyle(.secondary)
                    case .failed(let why): Text(why).foregroundStyle(.red).lineLimit(1)
                    }
                    Spacer()
                }
            }
            .frame(minHeight: 140)
            HStack {
                Text(String(format: "%.1f GB free · one zip on disk at a time", Double(model.free) / 1e9)).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Stop") { Takeout.shared.clear(); Import.cancel() }
            }
            .padding(10)
            if model.needsUser, let web = model.web {
                Divider()
                Text("Google wants you: sign in or confirm below.").font(.caption).padding(.horizontal, 10).padding(.top, 6)
                WebPane(web: web).frame(minHeight: 360)
            }
        }
        .frame(minWidth: 560)
    }
}

struct WebPane: NSViewRepresentable {
    let web: WKWebView
    func makeNSView(context: Context) -> WKWebView { web }
    func updateNSView(_ view: WKWebView, context: Context) {}
}
