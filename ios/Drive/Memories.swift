import BackgroundTasks
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers
import UserNotifications
import WidgetKit
import os.log

/// "N years ago": the photos taken on this day in earlier years, for the widget (Widget/) and one notification a day —
/// picked here, on the phone, from the entries the page published; no server ever sees one. iOS runs no code when a
/// local notification fires, so the next 30 days are planned ahead (MemoriesPlan): a run tops the plan up, fetches the
/// thumbs it lacks and schedules each day's notification with its photo. Runs on the way to the background, after a
/// backup or an index run, and once a day as an app refresh: a phone left alone for weeks still has its days.
/// Opt-in (Settings › Photos), and only while background is on: turned off, the plan goes with the key.
enum Memories {
    static let taskId = "com.vbrajon.drive.memories"
    static let ahead = 30 // days planned: well within the 64 pending notifications iOS keeps
    static let perDay = 3 // photos a day, the widget turns through them
    static let sharpDays = (always: 2, charging: 7) // days whose photos come from their originals too: today and tomorrow on every run, a week on the charger
    private static let still = try! NSRegularExpression(pattern: "\\.(jpe?g|heic|heif|webp|tiff?)$", options: .caseInsensitive) // no PNG: a phone's PNG is a screenshot
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "memories")
    private static let lock = NSLock()
    private static var running = false
    private static let defaults = UserDefaults.standard

    static var on: Bool { defaults.bool(forKey: "memories") }
    static var hour: Int { defaults.object(forKey: "memoriesHour") as? Int ?? 9 }
    static var state: [String: Any] { ["on": on, "hour": hour, "background": DiskSession.background] }

    static func register() {
        let center = UNUserNotificationCenter.current()
        center.setNotificationCategories([UNNotificationCategory(identifier: "memories", actions: [], intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: "A memory from today")])
        center.delegate = Tap.shared
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskId, using: nil) { task in
            schedule()
            var cancelled = false
            task.expirationHandler = { cancelled = true }
            DispatchQueue.global(qos: .utility).async { task.setTaskCompleted(success: plan { cancelled }) }
        }
    }

    static func schedule() {
        guard on else { return }
        let req = BGAppRefreshTaskRequest(identifier: taskId)
        req.earliestBeginDate = Calendar.current.startOfDay(for: Date().addingTimeInterval(86_400)) // the new day's first minutes
        try? BGTaskScheduler.shared.submit(req)
    }

    /// Settings › Photos. On asks for notifications and plans now; off takes everything back.
    static func set(on: Bool, hour: Int) {
        defaults.set(on, forKey: "memories")
        defaults.set(max(0, min(23, hour)), forKey: "memoriesHour")
        guard on else { clear(); return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        schedule()
        DispatchQueue.global(qos: .utility).async { plan() }
    }

    /// On the way to the background: a run under the ~30 s task assertion iOS grants, at most once an hour — every ten
    /// minutes while today's photos are still thumbs (a run cut short, a plan from before the sharp copies).
    static func kick() {
        let soft = MemoriesPlan.load()?.day(for: Date())?.photos.contains { !$0.hd } ?? false
        guard on, Date().timeIntervalSince1970 - defaults.double(forKey: "memoriesAt") > (soft ? 600 : 3600) else { return }
        var stop = false
        var bg = UIBackgroundTaskIdentifier.invalid
        let end = { DispatchQueue.main.async { if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid } } }
        bg = UIApplication.shared.beginBackgroundTask(withName: "memories") { stop = true; end() }
        DispatchQueue.global(qos: .utility).async { plan { stop }; end() }
    }

    /// Everything off the disk and out of the notification centre: memories off, background off, the session forgotten.
    static func clear() {
        guard FileManager.default.fileExists(atPath: MemoriesPlan.dir.path) else { return }
        try? FileManager.default.removeItem(at: MemoriesPlan.dir)
        defaults.removeObject(forKey: "memoriesAt")
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { p in center.removePendingNotificationRequests(withIdentifiers: p.map(\.identifier).filter { $0.hasPrefix("memories-") }) }
        WidgetCenter.shared.reloadAllTimelines()
    }

    // MARK: - the run

    /// The next `ahead` days from the published entries, the first days' photos sharpened from their originals (a week
    /// of them with `sharpen`, on the charger). A run that cannot read the session (before the first unlock) leaves the last plan.
    @discardableResult
    static func plan(sharpen: Bool = false, shouldStop: @escaping () -> Bool = { false }) -> Bool {
        guard on, DiskSession.background else { clear(); return true }
        lock.lock()
        if running { lock.unlock(); return true }
        running = true
        lock.unlock()
        defer { lock.lock(); running = false; lock.unlock() }
        guard let ses = DiskSession.load(), let mkB64 = ses["mk"] as? String, let origin = ses["origin"] as? String else { return false }
        let mk = DriveStore.b64u(mkB64)
        let fm = FileManager.default
        try? fm.createDirectory(at: MemoriesPlan.dir, withIntermediateDirectories: true)
        let cal = Calendar.current

        // The gallery's stills by month-day and by month, one per object (an album's copy is the same photo). The
        // date is the gallery's: `t` taken, else `mtime`, which a camera-roll backup and an import set to it too.
        struct Shot { let o: String; let y: Int; let size: Int }
        var byDay: [Int: [Shot]] = [:], byMonth: [Int: [Shot]] = [:]
        var seen = Set<String>()
        for raw in (ses["entries"] as? [String: Any] ?? [:]).values {
            guard let e = raw as? [String: Any], let path = e["path"] as? String, let o = e["o"] as? String,
                  path.range(of: "^/photos/", options: [.regularExpression, .caseInsensitive]) != nil,
                  let name = path.split(separator: "/").last.map(String.init),
                  still.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)) != nil,
                  name.range(of: "screenshot|screen shot", options: [.regularExpression, .caseInsensitive]) == nil,
                  let ms = ((e["t"] ?? e["mtime"]) as? NSNumber)?.doubleValue, ms > 0, seen.insert(o).inserted else { continue }
            let c = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: ms / 1000))
            guard let y = c.year, let m = c.month, let d = c.day else { continue }
            let s = Shot(o: o, y: y, size: (e["size"] as? NSNumber)?.intValue ?? 0)
            byDay[m * 100 + d, default: []].append(s)
            byMonth[m, default: []].append(s)
        }

        // Each day's candidates, in the order they would be shown, a spare behind each in case its thumb is missing.
        // Exact: the years with the most photos that day first, one photo each. Else: one year's month, turned by the day.
        struct Pick { let day: String; let exact: Bool; let rows: [(count: Int, shots: [Shot])] }
        var picks: [Pick] = []
        let today = cal.startOfDay(for: Date())
        for i in 0..<ahead {
            let date = cal.date(byAdding: .day, value: i, to: today)!
            let c = cal.dateComponents([.year, .month, .day], from: date)
            let key = MemoriesPlan.dayKey.string(from: date)
            let that = byDay[c.month! * 100 + c.day!]?.filter { $0.y < c.year! } ?? []
            let pool = that.isEmpty ? byMonth[c.month!]?.filter { $0.y < c.year! } ?? [] : that
            guard !pool.isEmpty else { continue }
            let years = Dictionary(grouping: pool, by: \.y)
            let shuffled = { (y: Int) in years[y]!.sorted { hash(key + $0.o) < hash(key + $1.o) } }
            if !that.isEmpty {
                let order = years.keys.sorted { years[$0]!.count != years[$1]!.count ? years[$0]!.count > years[$1]!.count : $0 < $1 }
                picks.append(Pick(day: key, exact: true, rows: order.prefix(perDay).map { (years[$0]!.count, Array(shuffled($0).prefix(2))) }))
            } else {
                let y = years.keys.sorted()[Int(hash(key) % UInt64(years.count))]
                picks.append(Pick(day: key, exact: false, rows: shuffled(y).prefix(perDay + 2).map { (years[y]!.count, [$0]) }))
            }
        }

        // The thumbs not on the disk yet: signed in one round trip per 512, fetched a few at a time.
        let thumb = { (o: String) in MemoriesPlan.dir.appendingPathComponent("\(o).jpg") }
        let need = Array(Set(picks.flatMap { $0.rows.flatMap { $0.shots.map(\.o) } })).filter { !fm.fileExists(atPath: thumb($0).path) }
        var ok = true
        for start in stride(from: 0, to: need.count, by: 512) {
            if shouldStop() { ok = false; break }
            let batch = Array(need[start..<min(start + 512, need.count)])
            guard let urls = try? DriveStore.signAll(ses, method: "GET", paths: batch.map { "/t/\($0)" }) else { ok = false; break }
            DispatchQueue.concurrentPerform(iterations: batch.count) { i in
                if shouldStop() { return }
                var req = URLRequest(url: urls[i])
                DriveStore.auth(ses, &req)
                let (data, status) = DriveStore.request(req)
                guard status == 200, let plain = try? DriveCrypto.decrypt(mk: mk, input: data),
                      let src = CGImageSourceCreateWithData(plain as CFData, nil), CGImageSourceGetCount(src) > 0 else { return } // no thumb yet: the page mints them, a later run takes it
                try? plain.write(to: thumb(batch[i]), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
        }

        // The days, from what landed.
        var days: [MemoriesPlan.Day] = []
        for p in picks {
            var photos: [MemoriesPlan.Photo] = []
            for row in p.rows where photos.count < perDay {
                guard let s = row.shots.first(where: { fm.fileExists(atPath: thumb($0.o).path) }) else { continue }
                photos.append(.init(o: s.o, year: s.y, count: row.count, hd: fm.fileExists(atPath: MemoriesPlan.dir.appendingPathComponent("\(s.o)-hd.jpg").path)))
            }
            if !photos.isEmpty { days.append(.init(day: p.day, exact: p.exact, photos: photos)) }
        }

        // The thumb is 384 px, soft on any widget: the first days' photos from their originals, 1000 px. Two days on every
        // run — the widget and the notification never show a thumb for today — a week on the charger. One at a time:
        // an original is read whole.
        let sizes = Dictionary(picks.flatMap { $0.rows.flatMap { $0.shots.map { ($0.o, $0.size) } } }, uniquingKeysWith: { a, _ in a })
        sharp: for d in days.indices.prefix(sharpen ? sharpDays.charging : sharpDays.always) {
            var photos = days[d].photos
            for i in photos.indices where !photos[i].hd {
                if shouldStop() { ok = false; break sharp }
                let o = photos[i].o
                guard (sizes[o] ?? 0) < 40 << 20, let sealed = try? DriveStore.get(ses, path: "/o/\(o)"),
                      let plain = try? DriveCrypto.decrypt(mk: mk, input: sealed), let jpeg = downsample(plain, px: 1000) else { continue }
                try? jpeg.write(to: MemoriesPlan.dir.appendingPathComponent("\(o)-hd.jpg"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                photos[i].hd = true
            }
            days[d] = .init(day: days[d].day, exact: days[d].exact, photos: photos)
        }

        let plan = MemoriesPlan(origin: origin, days: days)
        let old = MemoriesPlan.load()
        if let data = try? JSONEncoder().encode(plan) { try? data.write(to: MemoriesPlan.file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
        // Files no day names any more: a day gone by, a photo left out.
        let keep = Set(["plan.json"] + days.flatMap { $0.photos.flatMap { ["\($0.o).jpg", "\($0.o)-hd.jpg"] } })
        for f in (try? fm.contentsOfDirectory(at: MemoriesPlan.dir, includingPropertiesForKeys: nil)) ?? [] where !keep.contains(f.lastPathComponent) { try? fm.removeItem(at: f) }
        if plan != old || defaults.integer(forKey: "memoriesHourScheduled") != hour + 1 {
            notify(plan)
            defaults.set(hour + 1, forKey: "memoriesHourScheduled")
            WidgetCenter.shared.reloadAllTimelines()
        }
        defaults.set(Date().timeIntervalSince1970, forKey: "memoriesAt")
        log.notice("memories: \(days.count) days, \(days.filter(\.exact).count) exact, \(need.count) thumbs asked, ok=\(ok)")
        return ok
    }

    /// One notification per exact day at `hour`, its lead photo attached. Replaces whatever the last plan scheduled.
    private static func notify(_ plan: MemoriesPlan) {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { pending in
            center.removePendingNotificationRequests(withIdentifiers: pending.map(\.identifier).filter { $0.hasPrefix("memories-") })
            let cal = Calendar.current
            for day in plan.days where day.exact {
                guard let p = day.photos.first, let date = MemoriesPlan.dayKey.date(from: day.day) else { continue }
                var when = cal.dateComponents([.year, .month, .day], from: date)
                when.hour = hour
                guard let fire = cal.date(from: when), fire > Date() else { continue }
                let c = UNMutableNotificationContent()
                c.title = "\(day.title(p)) today"
                c.body = day.subtitle(p)
                c.categoryIdentifier = "memories"
                c.threadIdentifier = "memories"
                if let url = day.link(plan.origin, p) { c.userInfo = ["url": url.absoluteString] }
                // iOS moves an attachment's file into its own store: it gets a copy.
                let copy = FileManager.default.temporaryDirectory.appendingPathComponent("memories-\(day.day).jpg")
                try? FileManager.default.removeItem(at: copy)
                if (try? FileManager.default.copyItem(at: MemoriesPlan.image(p), to: copy)) != nil,
                   let a = try? UNNotificationAttachment(identifier: "photo", url: copy, options: [UNNotificationAttachmentOptionsTypeHintKey: UTType.jpeg.identifier]) {
                    c.attachments = [a]
                }
                center.add(UNNotificationRequest(identifier: "memories-\(day.day)", content: c, trigger: UNCalendarNotificationTrigger(dateMatching: when, repeats: false)))
            }
        }
    }

    /// A JPEG of about `px` on its long side, turned as the original's orientation says.
    private static func downsample(_ data: Data, px: Int) -> Data? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let img = CGImageSourceCreateThumbnailAtIndex(src, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: px] as CFDictionary)
        else { return nil }
        let out = NSMutableData()
        guard let dst = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dst, img, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
        return CGImageDestinationFinalize(dst) ? out as Data : nil
    }

    /// FNV-1a: the same day always shows the same photos, whichever run planned it.
    private static func hash(_ s: String) -> UInt64 {
        var h: UInt64 = 0xcbf29ce484222325
        for b in s.utf8 { h = (h ^ UInt64(b)) &* 0x100000001b3 }
        return h
    }

    /// A tapped memory opens the drive's photos searched for its day.
    final class Tap: NSObject, UNUserNotificationCenterDelegate {
        static let shared = Tap()
        func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
            if let s = response.notification.request.content.userInfo["url"] as? String, let url = URL(string: s) {
                DispatchQueue.main.async { WebShell.open(url) }
            }
            done()
        }
    }
}
