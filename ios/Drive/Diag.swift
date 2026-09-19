import Foundation
import MetricKit
import UIKit
import WebKit
import os

// What the Settings screen shows about this device, and what is left behind when the app dies:
//   diag.log      — one line per event, the shell's and the page's (launch, scene phase, memory warning, WebContent
//                   gone, publishDisk origin change, page errors). The lines before a "launch" with no "background"
//                   before it are where a foreground death happened.
//   crashes/*.json — MetricKit's crash and hang diagnostics: signal, exception, termination reason, the call stack
//                   tree; the system hands them over at the next launch.
//   metrics.json  — MetricKit's last daily payload: exits by cause (memory limit, bad access, watchdog), peak memory,
//                   CPU and GPU time.
// Live figures (`report`): this process's CPU share, the device's CPU load since the last report, the app's footprint
// and what iOS still lets it take, the thermal state. The WebContent process is not this process: its memory is
// invisible from here, and its deaths are the "webcontent" lines.
enum Diag {
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "diag")
    private static let lock = NSLock()
    private static var dir: URL { DiskSession.dir.appendingPathComponent("diag") }
    private static var logFile: URL { dir.appendingPathComponent("diag.log") }
    private static var crashDir: URL { dir.appendingPathComponent("crashes") }
    private static var metricsFile: URL { dir.appendingPathComponent("metrics.json") }
    private static let LOG_MAX = 128 * 1024
    private static let CRASHES_MAX = 10
    private static let metrics = Metrics()
    private static var lastTicks: (user: UInt32, system: UInt32, idle: UInt32, nice: UInt32)?
    private static let stamp: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()

    static func start() {
        try? FileManager.default.createDirectory(at: crashDir, withIntermediateDirectories: true)
        let v = Bundle.main.infoDictionary.map { "\($0["CFBundleShortVersionString"] ?? "?") (\($0["CFBundleVersion"] ?? "?"))" } ?? "?"
        note("launch \(v) iOS \(UIDevice.current.systemVersion) \(model())")
        MXMetricManager.shared.add(metrics)
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { _ in note("memory warning footprint=\(footprintMB())MB available=\(availableMB())MB") }
        NotificationCenter.default.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: nil) { _ in note("thermal \(thermal())") }
        NotificationCenter.default.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: nil) { _ in note("terminate") }
    }

    static func note(_ line: String) {
        log.notice("\(line, privacy: .public)")
        let row = "\(stamp.string(from: Date())) \(line)\n"
        lock.lock(); defer { lock.unlock() }
        guard let h = try? FileHandle(forWritingTo: logFile) else { try? row.write(to: logFile, atomically: true, encoding: .utf8); return }
        defer { try? h.close() }
        _ = try? h.seekToEnd()
        try? h.write(contentsOf: Data(row.utf8))
        // Over the cap: keep the newest half, at a line boundary.
        if let size = try? h.offset(), size > LOG_MAX, let all = try? Data(contentsOf: logFile) {
            let tail = all.suffix(LOG_MAX / 2)
            let cut = tail.firstIndex(of: 0x0A).map { tail.suffix(from: $0 + 1) } ?? tail
            try? cut.write(to: logFile, options: .atomic)
        }
    }

    // The page's Settings row and its Crashes page, in one call.
    static func report() -> [String: Any] {
        var crashes: [[String: Any]] = []
        for f in ((try? FileManager.default.contentsOfDirectory(at: crashDir, includingPropertiesForKeys: nil)) ?? []).sorted(by: { $0.lastPathComponent > $1.lastPathComponent }) {
            guard let data = try? Data(contentsOf: f), let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            crashes.append(j)
        }
        let exits = (try? Data(contentsOf: metricsFile)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let lines = (try? String(contentsOf: logFile, encoding: .utf8))?.split(separator: "\n").suffix(200).map(String.init) ?? []
        return [
            "cpu": ["app": appCPU(), "device": deviceCPU().map { $0 as Any } ?? NSNull(), "cores": ProcessInfo.processInfo.activeProcessorCount],
            "ram": ["app": footprintMB(), "available": availableMB(), "device": Int(ProcessInfo.processInfo.physicalMemory / 1_048_576)],
            "thermal": thermal(),
            "lowPower": ProcessInfo.processInfo.isLowPowerModeEnabled,
            "crashes": crashes,
            "metrics": exits.map { $0 as Any } ?? NSNull(),
            "log": lines,
        ]
    }

    static func footprintMB() -> Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let ok = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return ok == KERN_SUCCESS ? Int(info.phys_footprint) / 1_048_576 : -1
    }
    static func availableMB() -> Int { Int(os_proc_available_memory() / 1_048_576) }

    // This process, as a share of one core: the sum of its threads' recent usage.
    private static func appCPU() -> Int {
        var threads: thread_act_array_t?
        var n: mach_msg_type_number_t = 0
        guard task_threads(mach_task_self_, &threads, &n) == KERN_SUCCESS, let threads else { return -1 }
        defer { vm_deallocate(mach_task_self_, vm_address_t(bitPattern: threads), vm_size_t(n) * vm_size_t(MemoryLayout<thread_t>.size)) }
        var total = 0
        for i in 0..<Int(n) {
            var info = thread_basic_info()
            var count = mach_msg_type_number_t(THREAD_INFO_MAX)
            let ok = withUnsafeMutablePointer(to: &info) {
                $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { thread_info(threads[i], thread_flavor_t(THREAD_BASIC_INFO), $0, &count) }
            }
            if ok == KERN_SUCCESS, info.flags & TH_FLAGS_IDLE == 0 { total += Int(info.cpu_usage) * 100 / Int(TH_USAGE_SCALE) }
        }
        return total
    }

    // The whole device (WebContent included), as a share of all cores, over the interval since the last report.
    private static func deviceCPU() -> Int? {
        var count: natural_t = 0
        var info: processor_info_array_t?
        var infoCount: mach_msg_type_number_t = 0
        guard host_processor_info(mach_host_self(), PROCESSOR_CPU_LOAD_INFO, &count, &info, &infoCount) == KERN_SUCCESS, let info else { return nil }
        defer { vm_deallocate(mach_task_self_, vm_address_t(bitPattern: info), vm_size_t(infoCount) * vm_size_t(MemoryLayout<integer_t>.size)) }
        var t = (user: UInt32(0), system: UInt32(0), idle: UInt32(0), nice: UInt32(0))
        for c in 0..<Int(count) {
            let base = c * Int(CPU_STATE_MAX)
            t.user &+= UInt32(bitPattern: info[base + Int(CPU_STATE_USER)])
            t.system &+= UInt32(bitPattern: info[base + Int(CPU_STATE_SYSTEM)])
            t.idle &+= UInt32(bitPattern: info[base + Int(CPU_STATE_IDLE)])
            t.nice &+= UInt32(bitPattern: info[base + Int(CPU_STATE_NICE)])
        }
        lock.lock(); let last = lastTicks; lastTicks = t; lock.unlock()
        guard let last else { return nil }
        let busy = Int(t.user &- last.user) + Int(t.system &- last.system) + Int(t.nice &- last.nice)
        let all = busy + Int(t.idle &- last.idle)
        return all > 0 ? busy * 100 / all : nil
    }

    private static func thermal() -> String {
        switch ProcessInfo.processInfo.thermalState { case .nominal: "nominal"; case .fair: "fair"; case .serious: "serious"; case .critical: "critical"; @unknown default: "?" }
    }
    private static func model() -> String {
        var s = utsname(); uname(&s)
        return withUnsafePointer(to: &s.machine) { $0.withMemoryRebound(to: CChar.self, capacity: 256) { String(cString: $0) } }
    }

    private final class Metrics: NSObject, MXMetricManagerSubscriber {
        func didReceive(_ payloads: [MXDiagnosticPayload]) {
            for p in payloads {
                for c in p.crashDiagnostics ?? [] { keep(c, kind: "crash", at: p.timeStampEnd) }
                for h in p.hangDiagnostics ?? [] { keep(h, kind: "hang", at: p.timeStampEnd) }
            }
        }
        func didReceive(_ payloads: [MXMetricPayload]) {
            guard let last = payloads.last else { return }
            try? last.jsonRepresentation().write(to: metricsFile, options: .atomic)
            let exits = last.applicationExitMetrics?.foregroundExitData
            note("metrics \(stamp.string(from: last.timeStampBegin))…\(stamp.string(from: last.timeStampEnd)) fg exits: memory=\(exits?.cumulativeMemoryResourceLimitExitCount ?? 0) badAccess=\(exits?.cumulativeBadAccessExitCount ?? 0) abnormal=\(exits?.cumulativeAbnormalExitCount ?? 0) watchdog=\(exits?.cumulativeAppWatchdogExitCount ?? 0) illegal=\(exits?.cumulativeIllegalInstructionExitCount ?? 0) peak=\(last.memoryMetrics?.peakMemoryUsage.converted(to: .megabytes).value.rounded() ?? 0)MB")
        }
        private func keep(_ d: MXDiagnostic, kind: String, at: Date) {
            guard var j = try? JSONSerialization.jsonObject(with: d.jsonRepresentation()) as? [String: Any] else { return }
            j["kind"] = kind
            j["at"] = stamp.string(from: at)
            if let c = d as? MXCrashDiagnostic {
                note("crash \(c.terminationReason ?? "?") signal=\(c.signal ?? 0) exception=\(c.exceptionType ?? 0) code=\(c.exceptionCode ?? 0) \(c.virtualMemoryRegionInfo ?? "")")
            } else { note("hang \(d.metaData.applicationBuildVersion)") }
            guard let data = try? JSONSerialization.data(withJSONObject: j) else { return }
            try? data.write(to: crashDir.appendingPathComponent("\(Int(at.timeIntervalSince1970 * 1000))-\(kind).json"), options: .atomic)
            let files = ((try? FileManager.default.contentsOfDirectory(at: crashDir, includingPropertiesForKeys: nil)) ?? []).sorted { $0.lastPathComponent < $1.lastPathComponent }
            for old in files.dropLast(CRASHES_MAX) { try? FileManager.default.removeItem(at: old) }
        }
    }
}
