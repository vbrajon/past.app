import BackgroundTasks
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers
import UserNotifications
import WidgetKit

/// "N years ago": photos of this month in earlier years, this date's weighing most, for the widget (Widget/) and one
/// notification on the days that hold photos of that very date — picked here, on the phone, from the entries the page
/// published; no server ever sees one. iOS runs no code when a local notification fires, so the next 30 days are planned ahead (MemoriesPlan): a run tops the plan up, fetches the
/// thumbs it lacks and schedules each day's notification with its photo. Runs on the way to the background, after a
/// backup or an index run, and once a day as an app refresh: a phone left alone for weeks still has its days.
/// Opt-in (Settings › Photos), and only while background is on: turned off, the plan goes with the key.
enum Memories {
    static let taskId = "com.vbrajon.drive.memories"
    static let ahead = 30 // days planned: well within the 64 pending notifications iOS keeps
    static let perDay = 6 // photos a day: the widget turns through them, every three hours or at a tap of its switch
    static let sharpDays = (always: 2, charging: 7) // days whose photos come from their originals too: today and tomorrow on every run, a week on the charger
    private static let still = try! NSRegularExpression(pattern: "\\.(jpe?g|heic|heif|webp|tiff?)$", options: .caseInsensitive) // no PNG: a phone's PNG is a screenshot
    private static let image = try! NSRegularExpression(pattern: "\\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$", options: .caseInsensitive) // app.js IMAGE and VIDEO: what the gallery counts
    private static let video = try! NSRegularExpression(pattern: "\\.(mov|mp4|m4v|avi)$", options: .caseInsensitive)
    private static func matches(_ re: NSRegularExpression, _ s: String) -> Bool { re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }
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
            DispatchQueue.global(qos: .utility).async { task.setTaskCompleted(success: plan { cancelled || Index.inFront }) }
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
        DispatchQueue.global(qos: .utility).async { plan { Index.inFront } } // the toggle's own plan: thumbs now if the app goes away, the night's task otherwise
    }

    /// On the way to the background (under the ~30 s task assertion iOS grants), at most once an hour — every ten
    /// minutes while there is no plan it can read, or today's photos are still thumbs (a run cut short, a plan from
    /// before). Never beside the screen: a reopen stops it, like the index pass; its own task takes over at night.
    static func kick() {
        let soft = MemoriesPlan.load().map { $0.day(for: Date())?.photos.contains { !$0.hd } ?? false } ?? true
        guard on, Date().timeIntervalSince1970 - defaults.double(forKey: "memoriesAt") > (soft ? 600 : 3600) else { return }
        var stop = false
        var bg = UIBackgroundTaskIdentifier.invalid
        let end = { DispatchQueue.main.async { if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid } } }
        bg = UIApplication.shared.beginBackgroundTask(withName: "memories") { stop = true; end() }
        DispatchQueue.global(qos: .utility).async { plan { stop || Index.inFront }; end() }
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
        guard let ses = DiskSession.load(), let mkB64 = ses["mk"] as? String, let origin = ses["origin"] as? String else { Diag.note("memories: no session"); return false }
        let t0 = Date()
        Diag.note("memories: planning") // a run iOS cuts short has this line and not the one at its end
        let mk = DriveStore.b64u(mkB64)
        let fm = FileManager.default
        try? fm.createDirectory(at: MemoriesPlan.dir, withIntermediateDirectories: true)
        let cal = Calendar.current

        // How many photos each day holds, counted as the gallery's search for it will show them (photos.js mediaOf,
        // metaHits): every image and video under /photos, a Live Photo's clip folded into its still, dated by `t`
        // taken else `mtime` (a camera-roll backup and an import set it to the taken time too).
        let entries = (ses["entries"] as? [String: Any] ?? [:]).values.compactMap { $0 as? [String: Any] }
        let dated = { (e: [String: Any]) -> DateComponents? in
            guard let t = ((e["t"] as? NSNumber)?.doubleValue).flatMap({ $0 > 0 ? $0 : nil }) ?? (e["mtime"] as? NSNumber)?.doubleValue, t > 0 else { return nil }
            return cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: t / 1000))
        }
        let base = { (path: String) in (path.range(of: "\\.[^./]+$", options: .regularExpression).map { String(path[..<$0.lowerBound]) } ?? path).lowercased() }
        let inGallery = { (path: String) in path.range(of: "^/photos/", options: [.regularExpression, .caseInsensitive]) != nil }
        let stills = Set(entries.compactMap { e in (e["path"] as? String).flatMap { inGallery($0) && Self.matches(Self.image, $0) ? base($0) : nil } })
        var perDate: [String: Int] = [:]
        for e in entries {
            guard let path = e["path"] as? String, inGallery(path), Self.matches(Self.image, path) || Self.matches(Self.video, path) && !stills.contains(base(path)),
                  let c = dated(e), let y = c.year, let m = c.month, let d = c.day else { continue }
            perDate[String(format: "%04d-%02d-%02d", y, m, d), default: 0] += 1
        }

        // The candidates: the gallery's stills by month, one per object (an album's copy is the same photo), no
        // screenshot, no PNG, nothing under `tiny`.
        var byMonth: [Int: [Shot]] = [:]
        var seen = Set<String>()
        for e in entries {
            guard let path = e["path"] as? String, let o = e["o"] as? String, inGallery(path),
                  let name = path.split(separator: "/").last.map(String.init), Self.matches(still, name),
                  name.range(of: "screenshot|screen shot", options: [.regularExpression, .caseInsensitive]) == nil,
                  let c = dated(e), let y = c.year, let m = c.month, let d = c.day, seen.insert(o).inserted else { continue }
            let size = (e["size"] as? NSNumber)?.intValue ?? 0
            if size > 0 && size < tiny { continue }
            byMonth[m, default: []].append(Shot(o: o, y: y, m: m, d: d, size: size, fav: e["fav"] as? Bool == true, people: !((e["people"] as? [Any])?.isEmpty ?? true)))
        }

        // Each day's candidates, in the order the widget shows them: the month's photos of earlier years in a weighted
        // draw (pick), the years taking turns, a spare behind them in case a thumb is missing.
        var picks: [(day: String, shots: [Shot])] = []
        let today = cal.startOfDay(for: Date())
        for i in 0..<ahead {
            let date = cal.date(byAdding: .day, value: i, to: today)!
            let c = cal.dateComponents([.year, .month, .day], from: date)
            let key = MemoriesPlan.dayKey.string(from: date)
            let shots = pick(byMonth[c.month!]?.filter { $0.y < c.year! } ?? [], day: c.day!, key: key, count: perDay + 2)
            if !shots.isEmpty { picks.append((key, shots)) }
        }

        // The thumbs not on the disk yet: signed in one round trip per 512, fetched a few at a time.
        let thumb = { (o: String) in MemoriesPlan.dir.appendingPathComponent("\(o).jpg") }
        let need = Array(Set(picks.flatMap { $0.shots.map(\.o) })).filter { !fm.fileExists(atPath: thumb($0).path) }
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
            let photos = p.shots.filter { fm.fileExists(atPath: thumb($0.o).path) }.prefix(perDay).map {
                MemoriesPlan.Photo(o: $0.o, taken: $0.taken, count: perDate[$0.taken] ?? 1, hd: fm.fileExists(atPath: MemoriesPlan.dir.appendingPathComponent("\($0.o)-hd.jpg").path))
            }
            if !photos.isEmpty { days.append(.init(day: p.day, photos: Array(photos))) }
        }

        // Saved now, before the originals: a run cut short by iOS still leaves the widget and the notifications a plan.
        // Files no day names any more go (a day gone by, a photo left out); what changed is scheduled and redrawn.
        var old = MemoriesPlan.load()
        let save = { (days: [MemoriesPlan.Day]) in
            let plan = MemoriesPlan(origin: origin, days: days)
            if let data = try? JSONEncoder().encode(plan) { try? data.write(to: MemoriesPlan.file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
            let keep = Set(["plan.json"] + days.flatMap { $0.photos.flatMap { ["\($0.o).jpg", "\($0.o)-hd.jpg"] } })
            for f in (try? fm.contentsOfDirectory(at: MemoriesPlan.dir, includingPropertiesForKeys: nil)) ?? [] where !keep.contains(f.lastPathComponent) { try? fm.removeItem(at: f) }
            if plan != old || defaults.integer(forKey: "memoriesHourScheduled") != hour + 1 {
                notify(plan)
                defaults.set(hour + 1, forKey: "memoriesHourScheduled")
                WidgetCenter.shared.reloadAllTimelines()
            }
            old = plan
        }
        save(days)

        // The thumb is 384 px, soft on any widget: the first days' photos from their originals, 1000 px. Two days on every
        // run — the widget and the notification never show a thumb for today — a week on the charger. One at a time:
        // an original is read whole; the plan is saved again after each day.
        let sizes = Dictionary(picks.flatMap { $0.shots.map { ($0.o, $0.size) } }, uniquingKeysWith: { a, _ in a })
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
            if photos != days[d].photos { days[d] = .init(day: days[d].day, photos: photos); save(days) }
        }
        defaults.set(Date().timeIntervalSince1970, forKey: "memoriesAt")
        Diag.note("memories: \(days.count) days, \(need.count) thumbs fetched, \(days.prefix(sharpen ? sharpDays.charging : sharpDays.always).flatMap(\.photos).filter(\.hd).count) sharp, \(Int(Date().timeIntervalSince(t0))) s, ok=\(ok)") // Settings › Debug
        return ok
    }

    /// One notification per day holding photos taken on that very date in earlier years, at `hour`, the first of them
    /// attached. Replaces whatever the last plan scheduled.
    private static func notify(_ plan: MemoriesPlan) {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { pending in
            center.removePendingNotificationRequests(withIdentifiers: pending.map(\.identifier).filter { $0.hasPrefix("memories-") })
            let cal = Calendar.current
            for day in plan.days {
                guard let p = day.photos.first(where: { $0.exact(on: day.day) }), let date = MemoriesPlan.dayKey.date(from: day.day) else { continue }
                var when = cal.dateComponents([.year, .month, .day], from: date)
                when.hour = hour
                guard let fire = cal.date(from: when), fire > Date() else { continue }
                let c = UNMutableNotificationContent()
                c.title = "\(p.title(on: day.day)) today"
                c.body = p.subtitle
                c.categoryIdentifier = "memories"
                c.threadIdentifier = "memories"
                if let url = p.link(plan.origin) { c.userInfo = ["url": url.absoluteString] }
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

    // MARK: - the draw

    /// A photo of the month: its object, when it was taken, and what says it is worth showing.
    struct Shot {
        let o: String, y: Int, m: Int, d: Int, size: Int, fav: Bool, people: Bool
        var taken: String { String(format: "%04d-%02d-%02d", y, m, d) }
    }
    static let tiny = 100_000 // bytes: below, a photo is a forward, a meme, a thumbnail of something — never shown
    /// How much a photo of the month is worth on `day`: its own date weighs most and fades within a week (1 on the day,
    /// 0.4 three days off, 0.02 far — a month holds many more far days than near ones), a favourite ×3, people tagged
    /// ×1.5, a small file ×0.4.
    static func weight(_ s: Shot, day: Int) -> Double {
        (exp(-Double(abs(s.d - day)) / 3) + 0.02) * (s.fav ? 3 : 1) * (s.people ? 1.5 : 1) * (s.size > 0 && s.size < 300_000 ? 0.4 : 1)
    }
    /// `count` photos of `pool` for `day`: a weighted draw without replacement, the same for the same day on every run
    /// and platform (a key of −ln(u)/w, u from the photo's FNV hash), then a first pass taking one photo per year.
    static func pick(_ pool: [Shot], day: Int, key: String, count: Int) -> [Shot] {
        let drawn = pool.map { s -> (Shot, Double) in
            let u = (Double(hash(key + s.o) >> 11) + 1) / 9_007_199_254_740_993 // 53 bits, in (0, 1]
            return (s, -Foundation.log(u) / weight(s, day: day))
        }.sorted { $0.1 < $1.1 }.map(\.0)
        var years = Set<Int>(), first: [Shot] = [], rest: [Shot] = []
        for s in drawn { if years.insert(s.y).inserted { first.append(s) } else { rest.append(s) } }
        return Array((first + rest).prefix(count))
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
