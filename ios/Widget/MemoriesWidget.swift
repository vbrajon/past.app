import SwiftUI
import WidgetKit

/// Memories on the Home and Lock Screens: the day's photos from MemoriesPlan (planned by the app, Drive/Memories.swift),
/// a new one every three hours. Reads files only: no key, no network, a JPEG at a time within the widget's 30 MB.
@main
struct MemoriesBundle: WidgetBundle {
    var body: some Widget { MemoriesWidget() }
}

struct MemoriesWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "memories", provider: Provider()) { MemoryView(entry: $0) }
            .configurationDisplayName("Memories")
            .description("A photo from this day in past years.")
            .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
            .contentMarginsDisabled()
    }
}

struct MemoryEntry: TimelineEntry {
    let date: Date
    let day: MemoriesPlan.Day?
    let photo: MemoriesPlan.Photo?
    let link: URL?
    let planned: Bool // a plan exists: memories are on
}

struct Provider: TimelineProvider {
    static let step: TimeInterval = 3 * 3600

    func placeholder(in context: Context) -> MemoryEntry { MemoryEntry(date: Date(), day: nil, photo: nil, link: nil, planned: true) }
    func getSnapshot(in context: Context, completion: @escaping (MemoryEntry) -> Void) { completion(entries(MemoriesPlan.load(), from: Date(), count: 1)[0]) }
    /// Today and tomorrow, one entry per three hours; then WidgetKit asks again (the plan holds 30 days).
    func getTimeline(in context: Context, completion: @escaping (Timeline<MemoryEntry>) -> Void) {
        let list = entries(MemoriesPlan.load(), from: Date(), count: 16)
        completion(Timeline(entries: list, policy: .after(list.last!.date)))
    }

    private func entries(_ plan: MemoriesPlan?, from now: Date, count: Int) -> [MemoryEntry] {
        let cal = Calendar.current
        let day0 = cal.startOfDay(for: now)
        let first = Int(now.timeIntervalSince(day0) / Self.step)
        return (0..<count).map { i in
            let slot = first + i
            let date = i == 0 ? now : day0.addingTimeInterval(TimeInterval(slot) * Self.step)
            let day = plan?.day(for: date)
            let photo = day.map { $0.photos[(slot % 8) % $0.photos.count] }
            return MemoryEntry(date: date, day: day, photo: photo, link: photo.flatMap { day?.link(plan!.origin, $0) }, planned: plan != nil)
        }
    }
}

struct MemoryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: MemoryEntry

    private var title: String { entry.photo.flatMap { entry.day?.title($0) } ?? "Memories" }
    private var subtitle: String {
        entry.photo.flatMap { entry.day?.subtitle($0) } ?? (entry.planned ? "None today" : "Turn on in Settings › Photos")
    }

    var body: some View {
        Group {
            if family == .accessoryRectangular {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline).widgetAccentable()
                    Text(subtitle).font(.caption)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .containerBackground(.clear, for: .widget)
            } else {
                ZStack(alignment: .bottomLeading) {
                    if let photo = entry.photo, let img = UIImage(contentsOfFile: MemoriesPlan.image(photo).path) {
                        Color.clear.overlay(Image(uiImage: img).resizable().widgetAccentedRenderingMode(.fullColor).scaledToFill()).clipped().privacySensitive()
                        LinearGradient(colors: [.clear, .black.opacity(0.6)], startPoint: .center, endPoint: .bottom)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title).font(.headline)
                        Text(subtitle).font(.caption).opacity(0.85).lineLimit(1).minimumScaleFactor(0.7)
                    }
                    .foregroundStyle(.white)
                    .padding(14)
                }
                .containerBackground(Color(white: 0.11), for: .widget)
            }
        }
        .widgetURL(entry.link)
    }
}
