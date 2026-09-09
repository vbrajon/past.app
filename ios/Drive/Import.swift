import Compression
import Foundation
import os.log
import UserNotifications
#if os(iOS)
import BackgroundTasks
import UIKit
#endif

/// Takeout import, the shell's half. The page planned (www/apps/import-zip.js, `nativePlan`) and handed flat
/// items — zip, entry offsets, destination, sidecar, twin hashes, the entry a new version supersedes. This
/// inflates, seals, PUTs and journals each one like Backup: in the foreground right away (`kick`), then on iOS
/// as a BGProcessingTask whenever the system lets the app run (a Mac app simply keeps running), a local
/// notification at the end. plan.json is the checkpoint — one save per item, a killed run resumes at the next.
/// Every rule stayed in the page.
enum Import {
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "import")
    static let taskId = "com.vbrajon.drive.import"
    static var dir: URL {
        let d = DiskSession.dir.appendingPathComponent("import")
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    static var planFile: URL { dir.appendingPathComponent("plan.json") }
    private static let lock = NSLock()
    private static var cancelled = false // pause: the task expired, the user cancelled — stop after this item
    private static var dropped = false // the user cancelled: nothing is written back

    #if os(iOS)
    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskId, using: nil) { task in
            guard let task = task as? BGProcessingTask else { return }
            cancelled = false
            task.expirationHandler = { cancelled = true }
            DispatchQueue.global().async {
                let finished = run()
                task.setTaskCompleted(success: finished)
                if !finished { schedule() }
            }
        }
    }

    static func schedule() {
        guard FileManager.default.fileExists(atPath: planFile.path) else { return }
        let req = BGProcessingTaskRequest(identifier: taskId)
        req.requiresNetworkConnectivity = true
        try? BGTaskScheduler.shared.submit(req)
    }
    #endif

    // ---- bridge (Files.swift) ----

    /// The picked zips become this batch; the previous one goes. iOS hands temp copies (moved), the Mac panel
    /// the user's own files (copied).
    static func adopt(_ urls: [URL], copy: Bool) -> [[String: Any]] {
        clear()
        return urls.enumerated().compactMap { i, url in
            let id = "\(i)-\(url.lastPathComponent)"
            var dst = dir.appendingPathComponent(id)
            let placed: Void? = copy ? (try? FileManager.default.copyItem(at: url, to: dst)) : (try? FileManager.default.moveItem(at: url, to: dst))
            guard placed != nil else { return nil }
            var v = URLResourceValues()
            v.isExcludedFromBackup = true
            try? dst.setResourceValues(v)
            let size = ((try? FileManager.default.attributesOfItem(atPath: dst.path))?[.size] as? Int) ?? 0
            return ["id": id, "name": url.lastPathComponent, "size": size]
        }
    }

    static func read(id: String, offset: Int, length: Int) throws -> Data {
        let h = try FileHandle(forReadingFrom: dir.appendingPathComponent(id))
        defer { try? h.close() }
        try h.seek(toOffset: UInt64(offset))
        return h.readData(ofLength: length)
    }

    /// A batch of items, appended to the plan while one runs: the shell hands the next zip before the last one drains,
    /// so the workers never idle on a tail. An empty batch is a zip with nothing new: nothing to append.
    static func start(_ items: [[String: Any]]) {
        cancelled = false
        dropped = false
        work.lock()
        var plan = load()?["items"] as? [[String: Any]] ?? []
        if plan.allSatisfy({ $0["done"] as? Bool == true }) { plan = [] } // a finished plan is over: the new one starts the count afresh
        plan.append(contentsOf: items)
        save(["items": plan])
        work.broadcast()
        work.unlock()
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        kick()
    }

    /// { total, done, failed, pending, finished, errors, byZip: { <zip file>: { total, done, failed } } } while a plan exists.
    static func state() -> [String: Any]? {
        work.lock(); defer { work.unlock() }
        guard let items = load()?["items"] as? [[String: Any]] else { return nil }
        let done = items.filter { $0["done"] as? Bool == true }
        let errors = done.compactMap { $0["err"] as? String }
        var zips: [String: [String: Int]] = [:]
        for it in items {
            guard let z = it["zip"] as? String else { continue }
            var s = zips[z] ?? ["total": 0, "done": 0, "failed": 0]
            s["total"]! += 1
            if it["done"] as? Bool == true { s["done"]! += 1 }
            if it["err"] != nil { s["failed"]! += 1 }
            zips[z] = s
        }
        return ["total": items.count, "done": done.count, "failed": errors.count, "pending": items.count - done.count, "finished": done.count == items.count, "errors": Array(errors.prefix(5)), "byZip": zips]
    }
    /// A plan left unfinished — the app was killed, the session was not there yet — runs again, once at a time.
    private static var running = false
    static func resume() {
        guard !running, state()?["finished"] as? Bool == false else { return }
        kick()
    }

    /// Stop: nothing is written back, the zips go.
    static func cancel() {
        cancelled = true
        dropped = true
        clear()
        work.lock(); work.broadcast(); work.unlock()
    }
    /// The page read the end: the finished plan goes, with its zips. A plan still running - a zip the shell just
    /// appended - stays, as does a zip offered but not yet planned.
    static func clearIfFinished() {
        guard let st = state() else { return clear() }
        guard st["finished"] as? Bool == true else { return }
        for z in (st["byZip"] as? [String: Any])?.keys ?? [:].keys { try? FileManager.default.removeItem(at: dir.appendingPathComponent(z)) }
        try? FileManager.default.removeItem(at: planFile)
    }

    // ---- run ----

    /// Foreground run: the app is alive; the background grace period covers the user leaving mid-item.
    static func kick() {
        DispatchQueue.global().async {
            #if os(iOS)
            var bg = UIBackgroundTaskIdentifier.invalid
            DispatchQueue.main.sync { bg = UIApplication.shared.beginBackgroundTask(withName: "import") { UIApplication.shared.endBackgroundTask(bg); bg = .invalid } }
            _ = run()
            DispatchQueue.main.async { if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid } }
            #else
            let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled], reason: "Takeout import")
            _ = run()
            ProcessInfo.processInfo.endActivity(activity)
            #endif
        }
    }

    /// Every item not yet done, `workers` at a time: a photo costs three round trips through the worker to the store,
    /// so one at a time left the line idle. Each item is one sealed temp on disk, inflated straight into the sealer;
    /// their sum stays under what the disk has free minus `margin` (an item over it runs alone). A worker out of items
    /// waits while others are on theirs: `start` may append a zip meanwhile. A zip whose items are all over is
    /// deleted at once - the disk is the download lead. One run at a time: a second caller waits, then sees the flag.
    /// True when the plan is finished — errors included, each after three tries.
    static let workers = 6
    static let margin = 2 << 30
    private static let work = NSCondition() // the plan on disk, and the wait for more of it
    static func run() -> Bool {
        lock.lock()
        running = true
        defer { running = false; lock.unlock() }
        guard let ses = DiskSession.load(), let mkB64 = ses["mk"] as? String else { return false }
        let mk = DriveStore.b64u(mkB64)
        let caps = Caps(ses)
        let free = ((try? FileManager.default.temporaryDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage).map(Int.init) ?? 0
        let disk = Budget(max(256 << 20, free - margin))
        var claimed = Set<Int>() // indices in flight
        var n = 0
        let group = DispatchGroup()
        for _ in 0..<workers {
            DispatchQueue.global(qos: .userInitiated).async(group: group) {
                while true {
                    work.lock()
                    var i: Int?
                    while !cancelled {
                        let items = load()?["items"] as? [[String: Any]] ?? []
                        i = items.indices.first { items[$0]["done"] as? Bool != true && !claimed.contains($0) }
                        if i != nil || claimed.isEmpty { break }
                        work.wait() // others are on theirs: a zip may land
                    }
                    guard let i, !cancelled, var it = (load()?["items"] as? [[String: Any]])?[i] else { work.unlock(); return }
                    claimed.insert(i)
                    work.unlock()
                    let bytes = it["size"] as? Int ?? it["comp"] as? Int ?? 0 // the sealed temp
                    disk.take(bytes)
                    do {
                        try upload(ses, mk: mk, it, caps)
                        it["done"] = true
                    } catch {
                        let tries = (it["tries"] as? Int ?? 0) + 1
                        it["tries"] = tries
                        if tries >= 3 { it["done"] = true; it["err"] = "\(it["path"] ?? ""): \(error.localizedDescription)" }
                    }
                    disk.give(bytes)
                    work.lock()
                    if var items = load()?["items"] as? [[String: Any]], i < items.count {
                        items[i] = it
                        save(["items": items])
                        if let zip = it["zip"] as? String, it["done"] as? Bool == true, !items.contains(where: { $0["zip"] as? String == zip && $0["done"] as? Bool != true }) {
                            try? FileManager.default.removeItem(at: dir.appendingPathComponent(zip))
                        }
                    }
                    claimed.remove(i)
                    n += 1
                    if n % 10 == 0 { DiskSession.notifyJournal() } // the page, if open, repaints as files land
                    work.broadcast()
                    work.unlock()
                }
            }
        }
        group.wait()
        DiskSession.notifyJournal()
        let items = load()?["items"] as? [[String: Any]] ?? []
        if items.isEmpty || items.contains(where: { $0["done"] as? Bool != true }) { return false } // flaky items: next run retries
        for f in (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [] where f.lastPathComponent != "plan.json" {
            try? FileManager.default.removeItem(at: f)
        }
        let failed = items.filter { $0["err"] != nil }.count
        let c = UNMutableNotificationContent()
        c.title = "Import finished"
        c.body = "\(items.count - failed) files imported" + (failed > 0 ? ", \(failed) failed" : "")
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "import", content: c, trigger: nil))
        return true
    }

    /// Bytes of temps on disk across workers: a worker waits until its item fits, or until it is alone.
    private final class Budget {
        private let cond = NSCondition()
        private let max: Int
        private var used = 0
        init(_ max: Int) { self.max = max }
        func take(_ n: Int) {
            cond.lock()
            while used > 0 && used + n > max { cond.wait() }
            used += n
            cond.unlock()
        }
        func give(_ n: Int) {
            cond.lock()
            used -= n
            cond.broadcast()
            cond.unlock()
        }
    }

    /// Object caps signed 32 at a time (`POST /sign`), each with the random id it names. A batch older than
    /// four minutes is dropped: caps live five (server/authz.ts CAP_MS), and a worker takes one right before its PUT.
    private final class Caps {
        private let ses: [String: Any]
        private let lock = NSLock()
        private var pool: [(oid: String, url: URL)] = []
        private var mintedAt = Date.distantPast
        init(_ ses: [String: Any]) { self.ses = ses }
        func next() throws -> (oid: String, url: URL) {
            lock.lock()
            defer { lock.unlock() }
            if pool.isEmpty || Date().timeIntervalSince(mintedAt) > 240 {
                let oids = (0..<32).map { _ in
                    var rand = Data(count: 16)
                    _ = rand.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
                    return rand.map { String(format: "%02x", $0) }.joined()
                }
                let urls = try DriveStore.signAll(ses, method: "PUT", paths: oids.map { "/o/\($0)" })
                pool = zip(oids, urls).map { ($0, $1) }
                mintedAt = Date()
            }
            return pool.removeLast()
        }
    }

    /// One item: zip entry → sealed temp, inflated straight into the sealer → PUT o/ + journal put (rm of the
    /// superseded entry first). A twin by `h` means the bytes already live on the drive under another name: nothing is written.
    private static func upload(_ ses: [String: Any], mk: Data, _ it: [String: Any], _ caps: Caps) throws {
        let sealed = FileManager.default.temporaryDirectory.appendingPathComponent("imp-\(UUID().uuidString).drv")
        defer { try? FileManager.default.removeItem(at: sealed) }
        let t0 = Date()
        let sealer = try DriveCrypto.Sealer(mk: mk, dst: sealed)
        try extract(it) { try sealer.write($0) }
        let size = sealer.size, h = try sealer.finish()
        let t1 = Date()
        if let twins = it["twins"] as? [String], twins.contains(h) { return }
        var meta = it["meta"] as? [String: Any] ?? [:]
        if meta.isEmpty, let s = it["sidecar"] as? [String: Any] { meta = sidecarMeta(s) }
        let t2 = Date()
        let (oid, url) = try caps.next()
        try DriveStore.upload(url, file: sealed, auth: DriveStore.basic(ses))
        let t3 = Date()
        if let old = it["old"] as? String { try DriveStore.journal(ses, mk: mk, rec: ["op": "rm", "id": old]) }
        let mtime: Any = meta["t"] ?? it["mtime"] ?? 0
        var rec: [String: Any] = ["op": "put", "id": oid, "o": oid, "path": it["path"] ?? "", "size": size, "h": h, "mtime": mtime]
        for (k, v) in meta { rec[k] = v }
        try DriveStore.journal(ses, mk: mk, rec: rec)
        let ms = { (a: Date, b: Date) in Int(b.timeIntervalSince(a) * 1000) }
        log.info("\(size >> 10, privacy: .public) KB: seal \(ms(t0, t1), privacy: .public) sidecar \(ms(t1, t2), privacy: .public) put \(ms(t2, t3), privacy: .public) journal \(ms(t3, Date()), privacy: .public) ms")
    }

    /// The entry's bytes to `sink`: stored (0) as read, deflated (8) inflated — `.zlib` here is raw deflate, the
    /// zip method. Offsets come from the central directory; the local header carries its own name/extra lengths.
    private static func extract(_ it: [String: Any], _ sink: @escaping (Data) throws -> Void) throws {
        guard let zip = it["zip"] as? String, let lho = it["lho"] as? Int, let comp = it["comp"] as? Int, let method = it["method"] as? Int else { throw err("item") }
        let src = try FileHandle(forReadingFrom: dir.appendingPathComponent(zip))
        defer { try? src.close() }
        try src.seek(toOffset: UInt64(lho))
        let head = src.readData(ofLength: 30)
        guard head.count == 30, head[0] == 0x50, head[1] == 0x4b, head[2] == 0x03, head[3] == 0x04 else { throw err("bad local header") }
        let nameLen = Int(head[26]) | Int(head[27]) << 8, extraLen = Int(head[28]) | Int(head[29]) << 8
        try src.seek(toOffset: UInt64(lho + 30 + nameLen + extraLen))
        guard method == 0 || method == 8 else { throw err("unsupported method \(method)") }
        let filter: OutputFilter? = method == 8 ? try OutputFilter(.decompress, using: .zlib) { data in if let data { try sink(data) } } : nil
        var left = comp
        while left > 0 {
            let d = src.readData(ofLength: min(left, 1 << 20))
            if d.isEmpty { break }
            left -= d.count
            if let filter { try filter.write(d) } else { try sink(d) }
        }
        try filter?.finalize()
    }

    /// What www/apps/import-zip.js `sidecarMeta` reads: taken time `t` (ms) and place `ll`, 5 decimals.
    private static func sidecarMeta(_ s: [String: Any]) -> [String: Any] {
        var data = Data()
        guard (try? extract(s) { data.append($0) }) != nil,
              let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        var out: [String: Any] = [:]
        if let ts = (j["photoTakenTime"] as? [String: Any])?["timestamp"], let sec = Double("\(ts)") {
            let t = Int(sec * 1000)
            if t > 315_532_800_000, Double(t) < Date().timeIntervalSince1970 * 1000 + 86_400_000 { out["t"] = t }
        }
        for key in ["geoData", "geoDataExif"] {
            guard let g = j[key] as? [String: Any], let lat = g["latitude"] as? Double, let lon = g["longitude"] as? Double, lat != 0 || lon != 0 else { continue }
            out["ll"] = [Double(String(format: "%.5f", lat))!, Double(String(format: "%.5f", lon))!]
            break
        }
        return out
    }

    private static func load() -> [String: Any]? {
        guard let data = try? Data(contentsOf: planFile) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }
    private static func save(_ plan: [String: Any]) {
        guard !dropped, let data = try? JSONSerialization.data(withJSONObject: plan) else { return }
        try? data.write(to: planFile, options: .atomic)
    }
    private static func clear() { try? FileManager.default.removeItem(at: dir) }
    private static func err(_ m: String) -> NSError { NSError(domain: "drive", code: 1, userInfo: [NSLocalizedDescriptionKey: m]) }
}
