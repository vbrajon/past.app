import Compression
import Foundation
import UserNotifications
#if os(iOS)
import BackgroundTasks
import UIKit
#endif

/// Takeout import, the shell's half. The page planned (www/importer/import.js, `nativePlan`) and handed flat
/// items — zip, entry offsets, destination, sidecar, twin hashes, the entry a new version supersedes. This
/// inflates, seals, PUTs and journals each one like Backup: in the foreground right away (`kick`), then on iOS
/// as a BGProcessingTask whenever the system lets the app run (a Mac app simply keeps running), a local
/// notification at the end. plan.json is the checkpoint — one save per item, a killed run resumes at the next.
/// Every rule stayed in the page.
enum Import {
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

    static func start(_ items: [[String: Any]]) {
        cancelled = false
        dropped = false
        save(["items": items])
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        kick()
    }

    /// { total, done, failed, finished, errors } while a plan exists.
    static func state() -> [String: Any]? {
        guard let items = load()?["items"] as? [[String: Any]] else { return nil }
        let done = items.filter { $0["done"] as? Bool == true }
        let errors = done.compactMap { $0["err"] as? String }
        return ["total": items.count, "done": done.count, "failed": errors.count, "finished": done.count == items.count, "errors": Array(errors.prefix(5))]
    }

    static func cancel() {
        cancelled = true
        dropped = true
        clear()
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

    /// Every item not yet done, in order. One run at a time: a second caller waits, then sees the flag.
    /// True when the plan is finished — errors included, each after three tries.
    static func run() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard var plan = load(), var items = plan["items"] as? [[String: Any]] else { return true }
        if !items.contains(where: { $0["done"] as? Bool != true }) { return true }
        guard let ses = DiskSession.load(), let mkB64 = ses["mk"] as? String else { return false }
        let mk = DriveStore.b64u(mkB64)
        var n = 0
        for i in items.indices {
            if cancelled { return false }
            if items[i]["done"] as? Bool == true { continue }
            var it = items[i]
            do {
                try upload(ses, mk: mk, it)
                it["done"] = true
            } catch {
                let tries = (it["tries"] as? Int ?? 0) + 1
                it["tries"] = tries
                if tries >= 3 { it["done"] = true; it["err"] = "\(it["path"] ?? ""): \(error.localizedDescription)" }
            }
            items[i] = it
            plan["items"] = items
            save(plan)
            n += 1
            if n % 10 == 0 { DiskSession.notifyJournal() } // the page, if open, repaints as files land
        }
        DiskSession.notifyJournal()
        if items.contains(where: { $0["done"] as? Bool != true }) { return false } // flaky items: next run retries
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

    /// One item: zip entry → plain temp → sealed temp → PUT o/ + journal put (rm of the superseded entry first).
    /// A twin by `h` means the bytes already live on the drive under another name: nothing is written.
    private static func upload(_ ses: [String: Any], mk: Data, _ it: [String: Any]) throws {
        let raw = FileManager.default.temporaryDirectory.appendingPathComponent("imp-\(UUID().uuidString)")
        let sealed = raw.appendingPathExtension("drv")
        defer {
            try? FileManager.default.removeItem(at: raw)
            try? FileManager.default.removeItem(at: sealed)
        }
        try extract(it, to: raw)
        let (size, h) = try DriveCrypto.encryptFile(mk: mk, src: raw, dst: sealed)
        if let twins = it["twins"] as? [String], twins.contains(h) { return }
        var meta = it["meta"] as? [String: Any] ?? [:]
        if meta.isEmpty, let s = it["sidecar"] as? [String: Any] { meta = sidecarMeta(s) }
        var rand = Data(count: 16)
        _ = rand.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
        let oid = rand.map { String(format: "%02x", $0) }.joined()
        try DriveStore.putFile(ses, path: "/o/\(oid)", file: sealed)
        if let old = it["old"] as? String { try DriveStore.journal(ses, mk: mk, rec: ["op": "rm", "id": old]) }
        let mtime: Any = meta["t"] ?? it["mtime"] ?? 0
        var rec: [String: Any] = ["op": "put", "id": oid, "o": oid, "path": it["path"] ?? "", "size": size, "h": h, "mtime": mtime]
        for (k, v) in meta { rec[k] = v }
        try DriveStore.journal(ses, mk: mk, rec: rec)
    }

    /// The entry's bytes into `dst`: stored (0) copied, deflated (8) inflated — `.zlib` here is raw deflate, the
    /// zip method. Offsets come from the central directory; the local header carries its own name/extra lengths.
    private static func extract(_ it: [String: Any], to dst: URL) throws {
        guard let zip = it["zip"] as? String, let lho = it["lho"] as? Int, let comp = it["comp"] as? Int, let method = it["method"] as? Int else { throw err("item") }
        let src = try FileHandle(forReadingFrom: dir.appendingPathComponent(zip))
        defer { try? src.close() }
        try src.seek(toOffset: UInt64(lho))
        let head = src.readData(ofLength: 30)
        guard head.count == 30, head[0] == 0x50, head[1] == 0x4b, head[2] == 0x03, head[3] == 0x04 else { throw err("bad local header") }
        let nameLen = Int(head[26]) | Int(head[27]) << 8, extraLen = Int(head[28]) | Int(head[29]) << 8
        try src.seek(toOffset: UInt64(lho + 30 + nameLen + extraLen))
        FileManager.default.createFile(atPath: dst.path, contents: nil)
        let out = try FileHandle(forWritingTo: dst)
        defer { try? out.close() }
        guard method == 0 || method == 8 else { throw err("unsupported method \(method)") }
        let filter: OutputFilter? = method == 8 ? try OutputFilter(.decompress, using: .zlib) { data in if let data { try out.write(contentsOf: data) } } : nil
        var left = comp
        while left > 0 {
            let d = src.readData(ofLength: min(left, 1 << 20))
            if d.isEmpty { break }
            left -= d.count
            if let filter { try filter.write(d) } else { try out.write(contentsOf: d) }
        }
        try filter?.finalize()
    }

    /// What www/importer/import.js `sidecarMeta` reads: taken time `t` (ms) and place `ll`, 5 decimals.
    private static func sidecarMeta(_ s: [String: Any]) -> [String: Any] {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("imp-sc-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        guard (try? extract(s, to: tmp)) != nil, let data = try? Data(contentsOf: tmp),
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
