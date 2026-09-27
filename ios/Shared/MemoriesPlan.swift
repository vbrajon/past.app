import Foundation

/// The memories ahead, as Drive/Memories.swift planned them: plan.json and one JPEG per photo in the app group, read by
/// the widget (its own process, no key) and attached to the day's notification. Plain on purpose: a widget cannot
/// decrypt within its 30 MB, and iOS copies a notification's image into its own store anyway. The files carry the
/// keychain item's protection (readable after the first unlock) and go with it when background is turned off.
struct MemoriesPlan: Codable, Equatable {
    /// A photo of the day: its object (`o`, its file name too), the year it was taken, how many that year holds, and
    /// whether a sharper copy from the original is beside the thumb.
    struct Photo: Codable, Equatable { let o: String; let year: Int; let count: Int; var hd = false }
    /// A day ahead. `exact`: photos taken on this very day in earlier years, the day's notification. Otherwise the same
    /// month of one earlier year, for the widget alone.
    struct Day: Codable, Equatable { let day: String; let exact: Bool; let photos: [Photo] }
    let origin: String // the drive's page (publishDisk `origin`): a tap opens its photos, searched for the day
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
}

extension MemoriesPlan.Day {
    private static let en = Locale(identifier: "en_US")
    private var ymd: [Int] { day.split(separator: "-").compactMap { Int($0) } }
    /// This day's month and day in the photo's year; the month's first for a day that only has the month.
    private func date(_ year: Int) -> Date { Calendar.current.date(from: DateComponents(year: year, month: ymd[1], day: exact ? ymd[2] : 1)) ?? Date() }
    /// "5 years ago", or "September 2019".
    func title(_ p: MemoriesPlan.Photo) -> String {
        guard exact else { return date(p.year).formatted(.dateTime.month(.wide).year().locale(Self.en)) }
        let n = ymd[0] - p.year
        return n == 1 ? "1 year ago" : "\(n) years ago"
    }
    /// "Sep 26, 2021 · 12 photos", or "12 photos".
    func subtitle(_ p: MemoriesPlan.Photo) -> String {
        let n = p.count == 1 ? "1 photo" : "\(p.count) photos"
        return exact ? "\(date(p.year).formatted(.dateTime.month(.abbreviated).day().year().locale(Self.en))) · \(n)" : n
    }
    /// The page's metadata search for it (photos.js metaHits): "sep 26" is that day in every year, "2019-09" the month.
    func link(_ origin: String, _ p: MemoriesPlan.Photo) -> URL? {
        let q = exact ? "\(date(p.year).formatted(.dateTime.month(.abbreviated).locale(Self.en)).lowercased()) \(ymd[2])" : String(format: "%04d-%02d", p.year, ymd[1])
        var c = URLComponents(string: origin + "/photos")
        c?.queryItems = [URLQueryItem(name: "q", value: q)]
        return c?.url
    }
}
