import Foundation

/// The memories ahead, as Drive/Memories.swift planned them: plan.json and one JPEG per photo in the app group, read by
/// the widget (its own process, no key) and attached to the day's notification. Plain on purpose: a widget cannot
/// decrypt within its 30 MB, and iOS copies a notification's image into its own store anyway. The files carry the
/// keychain item's protection (readable after the first unlock) and go with it when background is turned off.
struct MemoriesPlan: Codable, Equatable {
    /// A photo: its object (`o`, its file name too), the day it was taken (yyyy-MM-dd), how many photos that day holds,
    /// and whether a sharper copy from the original is beside the thumb.
    struct Photo: Codable, Equatable { let o: String; let taken: String; let count: Int; var hd = false }
    /// A day ahead: photos of its month in earlier years, the ones nearest its date weighing most, in the order the
    /// widget shows them — the switch button turns to the next.
    struct Day: Codable, Equatable { let day: String; let photos: [Photo] }
    let origin: String // the drive's page (publishDisk `origin`): a tap opens its photos, searched for the photo's day
    let days: [Day]

    static var dir: URL { DiskSession.dir.appendingPathComponent("memories") }
    static var file: URL { dir.appendingPathComponent("plan.json") }
    static func load() -> MemoriesPlan? { (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(MemoriesPlan.self, from: $0) } }
    static func image(_ p: Photo) -> URL { dir.appendingPathComponent(p.hd ? "\(p.o)-hd.jpg" : "\(p.o).jpg") } // the sharp copy when there is one
    static let dayKey: DateFormatter = {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()
    func day(for date: Date) -> Day? { let k = Self.dayKey.string(from: date); return days.first { $0.day == k } }

    /// The widget's switch: how many photos of `day` were turned past, shared by the app and the widget.
    private static let skips = UserDefaults(suiteName: DiskSession.group)
    static func skipped(_ day: String) -> Int { skips?.dictionary(forKey: "memoriesSkip")?[day] as? Int ?? 0 }
    static func skip(_ day: String) { skips?.set([day: skipped(day) + 1], forKey: "memoriesSkip") } // today's only: yesterday's count goes
}

extension MemoriesPlan.Photo {
    private static let en = Locale(identifier: "en_US")
    private var date: Date { MemoriesPlan.dayKey.date(from: taken) ?? Date() }
    private func ymd(_ s: String) -> [Int] { s.split(separator: "-").compactMap { Int($0) } }
    /// Taken on this very date in an earlier year: the day's notification.
    func exact(on day: String) -> Bool { ymd(taken).dropFirst().elementsEqual(ymd(day).dropFirst()) }
    /// "5 years ago".
    func title(on day: String) -> String {
        let n = (ymd(day).first ?? 0) - (ymd(taken).first ?? 0)
        return n == 1 ? "1 year ago" : "\(n) years ago"
    }
    /// "Sep 26, 2021 · 12 photos".
    var subtitle: String { "\(date.formatted(.dateTime.month(.abbreviated).day().year().locale(Self.en))) · \(count == 1 ? "1 photo" : "\(count) photos")" }
    /// The page's metadata search for its day (photos.js metaHits): "sep 26 2021".
    func link(_ origin: String) -> URL? {
        let d = ymd(taken)
        guard d.count == 3 else { return nil }
        var c = URLComponents(string: origin + "/photos")
        c?.queryItems = [URLQueryItem(name: "q", value: "\(date.formatted(.dateTime.month(.abbreviated).locale(Self.en)).lowercased()) \(d[2]) \(d[0])")]
        return c?.url
    }
}
