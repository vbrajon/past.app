import AppKit
import os.log
import SwiftUI
import UserNotifications
import WebKit

/// Takeout download links, dropped on the page (`importLinks`) or handed by `past://takeout?url=`. A WKWebView holding
/// the user's Google session fetches the zips into `Takeout.dir`, one navigation at a time, up to `ahead` zips landed
/// ahead of the import — an archive page first expands into its `takeout/download?…&i=N` links. A landed zip moves into
/// Import.dir once the previous plan is gone, the page plans it with every group ticked (`drive-import`) and Import runs
/// it; `takeoutNext` is the page's answer. A download never starts unless the disk holds it plus a margin.
/// `takeout-links.json` and the landed zips survive a relaunch; a failed download goes to the back of the queue.
/// The page shows the queue (`importState.zips`). The only window here is Google's: shown while Google wants the user
/// (sign-in, "verify it's you"), gone as soon as the bytes flow.
final class Takeout: NSObject, WKNavigationDelegate, WKDownloadDelegate {
    static let shared = Takeout()
    var page: (String) -> Void = { _ in }

    struct Row {
        let id: String // the link, or the file of a zip found on disk at launch
        var name: String // "Zip N": the part number, from the link's `i` or the file's `-NNN.zip`
        var file: String? // Google's file name, once the download named it
        var state: State
        var stats: [String: Int]? // what the page planned from it: files, photos, videos, bytes
        var at: Date? // when it went over: the ETA is the pace of the last few
        var dlAt: Date?, landedAt: Date?, importAt: Date? // the download's and the import's clocks, shown per zip
        var size: Int64 = 0 // the zip on disk, once landed
        enum State { case queued, page, downloading(Double), landed, importing(Int, Int), done(Int, Int), failed(String) }
        var over: Bool { switch state { case .done, .failed: return true; default: return false } }
        var done: Bool { if case .done = state { return true }; return false }
        var importing: Bool { if case .importing = state { return true }; return false }
    }
    private(set) var rows: [Row] = [] {
        didSet {
            let now = Date()
            for i in rows.indices where rows[i].over && rows[i].at == nil { rows[i].at = now }
            // A zip over twice - failed once, imported on a later offer - keeps the later row.
            let dup = rows.indices.filter { i in rows[i].over && rows[i].file != nil && rows.indices.contains { $0 > i && rows[$0].over && rows[$0].file == rows[i].file } }
            if !dup.isEmpty { rows = rows.indices.filter { !dup.contains($0) }.map { rows[$0] } }
            let over = rows.filter(\.over).map(\.id)
            if over != savedOver { savedOver = over; saveRun() }
        }
    }
    private var savedOver: [String] = []
    private var needsUser = false { didSet { showWindow(needsUser) } } // Google's page is showing something only the user can answer
    private(set) var free: Int64 = 0
    private var startedAt: Date? // the run: first link in, until the queue drained
    private var endedAt: Date?
    private var prefetchAll = false // "Download all now": the `ahead` cap is off for this run
    private var source: String? // what the user pasted to start this run: the page shows it in the field while it runs
    private var google: (signedIn: Bool, expires: Date?) = (false, nil) // Google's session cookie, as last read
    private var cookieAt = Date.distantPast
    private var freshAt = Date.distantPast // Google's last check of the user passed: downloads go unasked for ~15 min

    /// Zips waiting on disk beyond the one importing: as many as the disk holds with `reserve` to spare, at least one
    /// while the importer has nothing. Google re-checks the user about every 15 min of downloads (measured: 12 checks
    /// in a day, 15-21 min apart), whatever its cookie says: in the quarter hour after a check the disk fills to the
    /// margin, the reserve only holds a stale session back. "Download all now" keeps only the margin.
    private static let margin: Int64 = 2 << 30 // beyond the zip: the item being sealed, twice, and breathing room
    private static let reserve: Int64 = 8 << 30
    static let checkEvery: TimeInterval = 15 * 60
    /// The largest zip seen this run (Takeout parts are equal), 2 GB before the first lands.
    private var zipSize: Int64 {
        let sizes = (landed.map(\.file) + [offered?.file].compactMap { $0 }).compactMap { (try? FileManager.default.attributesOfItem(atPath: $0.path))?[.size] as? Int64 }
        return sizes.max() ?? 2 << 30
    }
    private var fresh: Bool { Date().timeIntervalSince(freshAt) < Self.checkEvery }
    private var room: Bool { free >= zipSize + Self.margin + (prefetchAll || fresh || (landed.isEmpty && offered == nil) ? 0 : Self.reserve) }
    static var dir: URL {
        let d = DiskSession.dir.appendingPathComponent("takeout")
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    private static var file: URL { DiskSession.dir.appendingPathComponent("takeout-links.json") }
    private static var runFile: URL { DiskSession.dir.appendingPathComponent("takeout-run.json") } // source, clock, zips over: the recap survives a relaunch
    private let log = Logger(subsystem: "com.vbrajon.drive", category: "takeout")
    private var window: NSWindow?
    private var web: WKWebView?
    private var download: WKDownload?
    private var progress: NSKeyValueObservation?
    private var dest: URL?
    private var downloading = false
    private var expanding = false
    private var expandTries = 0
    private var landed: [(id: String, file: URL)] = [] // downloaded, not yet handed to the page
    private var offered: (id: String, file: URL)? // in Import.dir, until the page answers
    private var offeredAt = Date.distantPast
    private var navAt = Date.distantPast // the last navigation: Google's session lives on activity
    private var worked = false // something was imported since the queue was last empty: say so at the end
    private var pending: DispatchWorkItem?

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

    /// The last run, back from disk: its source and clock, the zips it finished, the landed ones in `dir`, the one Import
    /// was running (its plan is picked up by App.swift), or one the page never planned, back from Import.dir.
    private override init() {
        super.init()
        let fm = FileManager.default
        if let run = (try? Data(contentsOf: Self.runFile)).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) {
            source = run["source"] as? String
            startedAt = (run["startedAt"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) }
            for r in run["over"] as? [[String: Any]] ?? [] {
                guard let id = r["id"] as? String, let name = r["name"] as? String else { continue }
                let state: Row.State = r["why"] != nil ? .failed(r["why"] as? String ?? "") : .done(r["done"] as? Int ?? 0, r["failed"] as? Int ?? 0)
                rows.append(Row(id: id, name: name, file: r["file"] as? String, state: state, stats: r["stats"] as? [String: Int], at: (r["at"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) }))
            }
        }
        // A run pasted before the source was kept: the links name their archive page.
        if source == nil, let first = links.first ?? rows.first?.id, let j = URLComponents(string: first)?.queryItems?.first(where: { $0.name == "j" })?.value {
            source = "https://takeout.google.com/manage/archive/\(j)"
        }
        var files = (try? fm.contentsOfDirectory(at: Self.dir, includingPropertiesForKeys: [.creationDateKey])) ?? []
        let planned = Import.state()?["byZip"] as? [String: [String: Int]] ?? [:]
        for f in (try? fm.contentsOfDirectory(at: Import.dir, includingPropertiesForKeys: nil)) ?? [] where f.pathExtension.lowercased() == "zip" {
            if planned[f.lastPathComponent] != nil { // Import's zip: its row rides the plan's progress
                rows.append(Row(id: f.path, name: Self.name(ofFile: f.lastPathComponent), file: String(f.lastPathComponent.dropFirst(2)), state: .importing(0, 0)))
                continue
            }
            let back = Self.dir.appendingPathComponent(String(f.lastPathComponent.dropFirst(2)))
            try? fm.removeItem(at: back)
            if (try? fm.moveItem(at: f, to: back)) != nil { files.append(back) }
        }
        let born = { (u: URL) in (try? u.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? .distantPast }
        var seen = Set<String>()
        for f in files.filter({ $0.pathExtension.lowercased() == "zip" && seen.insert($0.path).inserted }).sorted(by: { born($0) < born($1) }) {
            landed.append((f.path, f))
            rows.removeAll { $0.over && $0.file == f.lastPathComponent } // failed last time, back on disk: this row is the one
            rows.append(Row(id: f.path, name: Self.name(ofFile: f.lastPathComponent), file: f.lastPathComponent, state: .landed))
        }
        if startedAt == nil, !landed.isEmpty || !planned.isEmpty { startedAt = Date() }
        syncRows()
    }
    private func saveRun() {
        var run: [String: Any] = [:]
        if let s = source { run["source"] = s }
        if let s = startedAt { run["startedAt"] = s.timeIntervalSince1970 * 1000 }
        run["over"] = rows.filter(\.over).map { r -> [String: Any] in
            var o: [String: Any] = ["id": r.id, "name": r.name]
            if let f = r.file { o["file"] = f }
            if let s = r.stats { o["stats"] = s }
            if let a = r.at { o["at"] = a.timeIntervalSince1970 * 1000 }
            switch r.state {
            case .done(let d, let f): o["done"] = d; o["failed"] = f
            case .failed(let why): o["why"] = why
            default: break
            }
            return o
        }
        if let d = try? JSONSerialization.data(withJSONObject: run) { try? d.write(to: Self.runFile, options: .atomic) }
    }

    var busy: Bool { !links.isEmpty || !landed.isEmpty || offered != nil || downloading || Import.state()?["finished"] as? Bool == false }
    /// Zips not yet imported: queued and landed.
    var left: Int { links.count + landed.count }
    /// The run as the page shows it: the rows, the clock, Google's session, what "Download all now" would take.
    func snapshot() -> [String: Any] {
        tick()
        refreshCookie()
        let zips: [[String: Any]] = rows.map { r in
            let (state, text): (String, String)
            switch r.state {
            case .queued: (state, text) = ("queued", "waiting")
            case .page: (state, text) = ("page", "reading the archive page…")
            case .downloading(let f): (state, text) = ("downloading", "\(Int(f * 100)) %")
            case .landed: (state, text) = ("landed", "downloaded")
            case .importing(let d, let t): (state, text) = ("importing", t > 0 ? "importing \(d)/\(t)" : "planning…")
            case .done(let d, let f): (state, text) = ("done", "\(d) imported" + (f > 0 ? ", \(f) failed" : ""))
            case .failed(let why): (state, text) = ("failed", why)
            }
            var z: [String: Any] = ["name": r.name, "state": state, "text": text]
            if let f = r.file { z["file"] = f }
            if let s = r.stats { z.merge(s) { a, _ in a } }
            if let a = r.dlAt, let b = r.landedAt, r.size > 0 { z["down"] = ["s": b.timeIntervalSince(a), "bytes": r.size] }
            if let a = r.importAt, let b = r.at, r.done { z["up"] = ["s": b.timeIntervalSince(a), "bytes": r.stats?["bytes"] ?? 0] }
            return z
        }
        // Progress: zips over, plus the importing one's share of its files.
        var pct = Double(rows.filter(\.over).count)
        for r in rows { if case .importing(let d, let t) = r.state, t > 0 { pct += Double(d) / Double(t) } }
        pct = rows.isEmpty ? 0 : pct / Double(rows.count)
        // "Download all now": every queued zip, sized like the largest seen so far (Takeout parts are equal), plus the margin.
        let zip = zipSize
        let need = Int64(links.count) * zip + Self.margin
        var g: [String: Any] = ["signedIn": google.signedIn, "wantsUser": needsUser]
        if let e = google.expires { g["expires"] = Int(e.timeIntervalSince1970 * 1000) } // a session cookie has none
        if freshAt > .distantPast { g["checkedAt"] = Int(freshAt.timeIntervalSince1970 * 1000); g["checkEvery"] = Int(Self.checkEvery * 1000) }
        var out: [String: Any] = [
            "zips": zips, "left": left, "busy": busy, "pct": pct, "zip": zip, "google": g,
            "prefetch": ["on": !prefetchAll && !links.isEmpty && free >= need, "need": need, "free": free],
        ]
        if let s = source { out["source"] = s }
        if let s = startedAt { out["startedAt"] = Int(s.timeIntervalSince1970 * 1000) }
        if let e = endedAt { out["endedAt"] = Int(e.timeIntervalSince1970 * 1000) }
        // ETA: the pace of the last eight zips over, if the latest is recent - a relaunch or an idle hour says nothing about the rest.
        let overAt = rows.compactMap(\.at).sorted().suffix(8)
        if busy, overAt.count >= 2, let first = overAt.first, let last = overAt.last, Date().timeIntervalSince(last) < 900, last > first {
            let perZip = last.timeIntervalSince(first) / Double(overAt.count - 1)
            out["eta"] = Int(perZip * Double(rows.filter { !$0.over }.count) * 1000)
        }
        return out
    }
    /// Google's session: the SID cookie and when it expires. Read once a minute; the page shows it.
    private func refreshCookie() {
        guard Date().timeIntervalSince(cookieAt) > 60 else { return }
        cookieAt = Date()
        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cs in
            let sid = cs.filter { $0.domain.hasSuffix("google.com") && ["SID", "__Secure-1PSID"].contains($0.name) }
            self.google = (!sid.isEmpty, sid.compactMap(\.expiresDate).min())
        }
    }
    /// Every queued zip now, the disk permitting (each download still checks room before it lands).
    func prefetch() {
        DispatchQueue.main.async { self.prefetchAll = true; self.pump() }
    }

    /// Queue the links; the count is the queue as the caller sees it, not a moment before the add lands.
    /// Links after an idle end start a new run: the last one's rows and clock go.
    @discardableResult
    func add(_ urls: [String]) -> Int {
        let run = { () -> Int in
            if !self.busy { self.rows = []; self.startedAt = Date(); self.endedAt = nil; self.prefetchAll = false; self.source = urls.first; self.saveRun() }
            var l = self.links
            for u in urls where URL(string: u)?.scheme?.hasPrefix("http") == true && !l.contains(u) { l.append(u) }
            self.links = l
            self.pump()
            return l.count
        }
        return Thread.isMainThread ? run() : DispatchQueue.main.sync(execute: run)
    }

    /// The page answered the offered zip: planned, with what it found in it (or nothing new: the zip goes here), or
    /// not — locked drive, an error, named in `why` — in which case the zip stays where it is and is offered again in 30 s.
    func next(ok: Bool, why: String? = nil, stats: [String: Int]? = nil, id: String? = nil) {
        DispatchQueue.main.async {
            guard let o = self.offered else { return self.pump() } // importCancel after a finished plan: nothing pending
            if let id, id != o.file.lastPathComponent { return } // a late answer for a zip already over: not this one's
            guard ok else {
                self.set(o.id, .failed(why ?? "the page did not take it"))
                return DispatchQueue.main.asyncAfter(deadline: .now() + 30) { if self.offered?.id == o.id { self.dispatch() } }
            }
            self.offered = nil
            if let i = self.rows.firstIndex(where: { $0.id == o.id }) { self.rows[i].stats = stats }
            let planned = Import.state()?["byZip"] as? [String: [String: Int]] ?? [:]
            if planned[o.file.lastPathComponent] == nil { try? FileManager.default.removeItem(at: o.file); self.set(o.id, .done(0, 0)) }
            self.pump()
        }
    }
    /// The page read the offered zip: it is on it, the offer is not made again yet.
    func touch() { DispatchQueue.main.async { self.offeredAt = Date() } }

    /// Stop import: the queue goes with the plan, landed zips too.
    func clear() {
        DispatchQueue.main.async {
            self.pending?.cancel()
            self.download?.cancel()
            self.links = []
            for z in self.landed { try? FileManager.default.removeItem(at: z.file) }
            if let o = self.offered { try? FileManager.default.removeItem(at: o.file) }
            self.landed = []
            self.offered = nil
            self.rows = []
            self.startedAt = nil
            self.endedAt = nil
            self.prefetchAll = false
            self.source = nil
            try? FileManager.default.removeItem(at: Self.runFile)
            self.expanding = false
            self.downloading = false
            self.worked = false
            self.needsUser = false
        }
    }

    func pump() {
        DispatchQueue.main.async {
            self.tick()
            // A landed zip goes to the page while the plan has fewer items left than workers: the next zip is planned
            // on the tail of the last, and the workers never wait. An offer without an answer in two minutes - the
            // page was reloading, or locked, when the event fired - is made again.
            let todo = Import.state()?["pending"] as? Int ?? 0
            if self.offered == nil, todo < Import.workers, !self.landed.isEmpty { self.offer(self.landed.removeFirst()) }
            else if self.offered != nil, Date().timeIntervalSince(self.offeredAt) > 120 { self.dispatch() }
            // The view fetches the next link while the disk has room for it. While it waits, Google's page is visited every
            // ten minutes: an idle session is closed ("no activity"), and the next download would ask for the password again.
            if !self.downloading, !self.links.isEmpty, !self.room, Date().timeIntervalSince(self.navAt) > 600, let s = self.source { self.open(s) }
            if !self.downloading, let link = self.links.first, self.room {
                self.downloading = true
                self.worked = true
                self.expanding = !Self.isDownload(link)
                self.set(link, .page)
                self.open(link)
            }
            if !self.landed.isEmpty || self.offered != nil { return self.later(5) } // the import runs, or the page holds the offer: come back
            if !self.busy, self.worked, Import.state() == nil {
                self.worked = false
                self.endedAt = Date()
                let c = UNMutableNotificationContent()
                c.title = "Takeout imported"
                c.body = "Every link is on the drive."
                UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "takeout", content: c, trigger: nil))
            }
        }
    }

    private func later(_ s: Double) {
        pending?.cancel()
        let w = DispatchWorkItem { self.pump() }
        pending = w
        DispatchQueue.main.asyncAfter(deadline: .now() + s, execute: w)
    }

    /// The landed zip into Import.dir, then to the page.
    private func offer(_ z: (id: String, file: URL)) {
        let dst = Import.dir.appendingPathComponent("0-\(z.file.lastPathComponent)")
        try? FileManager.default.removeItem(at: dst)
        do { try FileManager.default.moveItem(at: z.file, to: dst) } catch { return set(z.id, .failed(error.localizedDescription)) }
        offered = (z.id, dst)
        set(z.id, .importing(0, 0))
        dispatch()
    }
    private func dispatch() {
        guard let o = offered else { return }
        offeredAt = Date()
        let size = ((try? FileManager.default.attributesOfItem(atPath: o.file.path))?[.size] as? Int) ?? 0
        let zip: [String: Any] = ["id": o.file.lastPathComponent, "name": String(o.file.lastPathComponent.dropFirst(2)), "size": size]
        let json = String(data: try! JSONSerialization.data(withJSONObject: [zip]), encoding: .utf8)!
        page("window.dispatchEvent(new CustomEvent('drive-import', { detail: \(json) }))")
    }

    // ---- the view, and Google's window ----

    private func open(_ link: String) {
        if web == nil {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .default() // the Google session persists across links and launches
            let w = WKWebView(frame: NSRect(x: 0, y: 0, width: 640, height: 480), configuration: config)
            w.navigationDelegate = self
            // Google refuses sign-in to a bare WebKit UA ("this browser may not be secure"): say Safari, which this is.
            w.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
            web = w
        }
        needsUser = false
        navAt = Date()
        web?.load(URLRequest(url: URL(string: link)!))
    }
    private func showWindow(_ on: Bool) {
        guard on else { window?.orderOut(nil); return }
        if window == nil, let web {
            let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 520), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            win.title = "Google"
            win.contentViewController = NSHostingController(rootView: TakeoutView(web: web))
            win.isReleasedWhenClosed = false
            win.center()
            window = win
        }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Rows follow the queue: one per link, the landed and offered ones, and what is over.
    private func syncRows() {
        let live = Set(links + landed.map(\.id) + [offered?.id].compactMap { $0 })
        var out = rows.filter { live.contains($0.id) || $0.over || $0.importing }
        for l in links where !out.contains(where: { $0.id == l }) { out.append(Row(id: l, name: Self.name(of: l), state: .queued)) }
        rows = out
    }
    private func set(_ id: String, _ state: Row.State, file: String? = nil) {
        if !rows.contains(where: { $0.id == id }) { rows.append(Row(id: id, name: Self.name(of: id), file: file, state: state)) }
        guard let i = rows.firstIndex(where: { $0.id == id }) else { return }
        rows[i].state = state
        if let file { rows[i].file = file }
        switch state {
        case .downloading: if rows[i].dlAt == nil { rows[i].dlAt = Date() }
        case .landed:
            rows[i].landedAt = Date()
            if let f = rows[i].file { rows[i].size = (try? FileManager.default.attributesOfItem(atPath: Self.dir.appendingPathComponent(f).path))?[.size] as? Int64 ?? 0 }
        case .importing: if rows[i].importAt == nil { rows[i].importAt = Date() }
        default: break
        }
    }
    private func tick() {
        free = (try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage) ?? 0
        guard let zips = Import.state()?["byZip"] as? [String: [String: Int]] else { return }
        for i in rows.indices where rows[i].importing {
            guard let f = rows[i].file, let z = zips["0-" + f] else { continue }
            let done = z["done"] ?? 0, total = z["total"] ?? 0
            rows[i].state = done == total ? .done(done - (z["failed"] ?? 0), z["failed"] ?? 0) : .importing(done, total)
        }
    }
    private static func name(of link: String) -> String {
        if let i = URLComponents(string: link)?.queryItems?.first(where: { $0.name == "i" })?.value { return "Zip \(Int(i).map { $0 + 1 } ?? 0)" }
        return isDownload(link) ? "Zip" : "Archive page"
    }
    /// `takeout-<stamp>-<n>-007.zip` → Zip 7.
    private static func name(ofFile file: String) -> String {
        if let m = file.range(of: #"-(\d{3})\.zip$"#, options: [.regularExpression, .caseInsensitive]) { return "Zip \(Int(file[m].dropFirst().dropLast(4)) ?? 0)" }
        return "Zip"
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
        // Google re-checks the user about every 15 min of downloads (`challenge/pk`, then `CheckCookie`): the quarter hour
        // after a check is the time to fill the disk, the reserve waits for a stale session.
        if webView.url?.path == "/CheckCookie" { freshAt = Date() }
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
            // Links this run already saw — landed, importing, done — are not fetched twice: a re-pasted page adds only what is missing.
            for u in Array(Set(found)).sorted(by: { part($0) < part($1) }) where !l.contains(u) && !self.rows.contains(where: { $0.id == u }) { l.append(u) }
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
    /// The zip lands in `dir` — if the disk holds it with a margin; else the link waits at the front.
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
        let dst = Self.dir.appendingPathComponent(suggestedFilename)
        try? FileManager.default.removeItem(at: dst)
        dest = dst
        if let link = links.first { set(link, .downloading(0), file: suggestedFilename) }
        completionHandler(dst)
    }
    func downloadDidFinish(_ download: WKDownload) {
        progress = nil
        self.download = nil
        downloading = false
        if let link = links.first, let dst = dest {
            if let old = landed.first(where: { $0.file == dst }) { landed.removeAll { $0.file == dst }; rows.removeAll { $0.id == old.id } } // downloaded again: the same file, once
            landed.append((link, dst))
            set(link, .landed)
            links = Array(links.dropFirst())
        }
        dest = nil
        pump()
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

/// Google's page, only while Google wants the user; the window closes itself once the bytes flow.
struct TakeoutView: View {
    let web: WKWebView

    var body: some View {
        VStack(spacing: 0) {
            Text("Google wants you: sign in or confirm. This window closes itself.").font(.caption).foregroundStyle(.secondary).padding(8)
            WebPane(web: web)
        }
        .frame(minWidth: 640, minHeight: 480)
    }
}

struct WebPane: NSViewRepresentable {
    let web: WKWebView
    func makeNSView(context: Context) -> WKWebView { web }
    func updateNSView(_ view: WKWebView, context: Context) {}
}
