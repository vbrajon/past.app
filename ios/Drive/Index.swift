import BackgroundTasks
import CoreML
import Foundation
import ImageIO
import Security
import Vision
import os.log

/// Background photo indexing: the seek index (www/apps/photos/seek.js) built natively by the shell. A WKWebView cannot hold
/// the vision tower plus the thumb decode loop, so the shell does it as a BGProcessingTask (on power, at iOS's
/// discretion — typically overnight) or on demand (`Index.kick`, the palette's "Index photos now"). Same bytes as the page would write: per photo five
/// SigLIP2 views (full + quadrants, SeekVision.mlpackage, tools/seek-vision-coreml.py) quantized to per-row int8
/// into gzip+DRV1 `s/<key>` chunks, and Apple Vision's recognized text into `ocr/<key>` chunks; the page folds both
/// at its next sync. Desktop browsers keep building the same index through seek.js: two writers, one format,
/// chunk keys never collide.
enum Index {
    static let taskId = "com.vbrajon.drive.index"
    static let model = "onnx-community/siglip2-base-patch16-384-ONNX" // seek.js MODEL and VIS: the page refuses chunks from any other
    static let vis = "f32"
    static let dim = 768
    static let vpp = 5
    static let flushVectors = 32 // photos per s/ chunk (seek.js FLUSH_N)
    static let flushText = 64
    static let image = try! NSRegularExpression(pattern: "\\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp|mov|mp4|m4v|avi)$", options: .caseInsensitive)
    private static let log = Logger(subsystem: "com.vbrajon.drive", category: "index")
    private static let lock = NSLock()
    private static var current: [String: Any] = [:]
    static var state: [String: Any] { lock.lock(); defer { lock.unlock() }; return current } // { indexed, pending, ocrPending, running, note } for the page — read on the bridge queue while the worker writes it
    private static var running = false
    // The app in front: a Core ML pass over the library (gigabytes next to the gallery's WebContent) must never run
    // beside it — the task stops, and the next charge resumes it. App.swift keeps this current.
    private static var onScreen = false
    static func screen(_ on: Bool) { lock.lock(); onScreen = on; lock.unlock() }
    static var inFront: Bool { lock.lock(); defer { lock.unlock() }; return onScreen } // the background passes' stop, Memories' too

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskId, using: nil) { task in
            schedule()
            guard let task = task as? BGProcessingTask else { return }
            var cancelled = false
            task.expirationHandler = { cancelled = true }
            DispatchQueue.global(qos: .utility).async {
                let stop = { cancelled || inFront }
                let ok = run(shouldStop: stop)
                Memories.plan(sharpen: true, shouldStop: stop) // on the charger: a week of the memories' photos from their originals
                task.setTaskCompleted(success: ok)
            }
        }
    }

    static func schedule() {
        let req = BGProcessingTaskRequest(identifier: taskId)
        req.requiresNetworkConnectivity = true
        req.requiresExternalPower = true // a model over the whole library: on the charger, never the battery
        try? BGTaskScheduler.shared.submit(req)
    }

    /// A run outside the task (the page asked): one at a time, on a utility queue.
    static func kick(shouldStop: @escaping () -> Bool = { false }, finished: @escaping () -> Void = {}) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if running { return false }
        running = true
        DispatchQueue.global(qos: .utility).async { _ = run(shouldStop: shouldStop); lock.lock(); running = false; lock.unlock(); finished() }
        return true
    }

    // MARK: - the run

    @discardableResult
    static func run(shouldStop: @escaping () -> Bool) -> Bool {
        guard let ses = DiskSession.load(), let mkB64 = ses["mk"] as? String else { return true }
        Diag.note("index: run") // Settings › History › Debug: the pass beside the page's own lines
        let t0 = Date()
        let mk = DriveStore.b64u(mkB64)
        // Every image entry the page owns (the session carries no trash): id → thumb object.
        var photos: [(id: String, o: String)] = []
        for (id, raw) in (ses["entries"] as? [String: Any] ?? [:]) {
            guard let e = raw as? [String: Any], let path = e["path"] as? String, let o = e["o"] as? String else { continue }
            let name = String(path.split(separator: "/").last ?? "")
            if image.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)) != nil { photos.append((id, o)) }
        }
        var indexed = Set<String>()
        var read = Set<String>()
        do {
            indexed = try ids(ses, mk: mk, folded: "/.seek", prefix: "/s")
            read = try ids(ses, mk: mk, folded: "/.seek-ocr", prefix: "/ocr")
        } catch { note("index: cannot read the store: \(error.localizedDescription)"); return false }
        // Opt-in as seek.js sees it: this page enabled search, or some device already wrote chunks.
        guard ses["seek"] as? Bool == true || !indexed.isEmpty else { publish(indexed: 0, pending: photos.count, ocrPending: 0, running: false); return true }
        let todo = photos.filter { !indexed.contains($0.id) }
        var vectors = 0, texts = 0, ok = true
        let ocrTodo = { photos.filter { indexed.contains($0.id) && !read.contains($0.id) } }
        publish(indexed: indexed.count, pending: todo.count, ocrPending: ocrTodo().count, running: true)
        let thumb = { (o: String) -> CGImage? in
            guard let sealed = try? DriveStore.get(ses, path: "/t/\(o)"), let plain = try? DriveCrypto.decrypt(mk: mk, input: sealed),
                  let src = CGImageSourceCreateWithData(plain as CFData, nil) else { return nil } // no thumb yet: the page mints them, a later run picks it up
            return CGImageSourceCreateImageAtIndex(src, 0, nil)
        }

        // ---- vectors ----
        if !todo.isEmpty, let tower = tower() {
            var staged: [(id: String, rows: [[Int8]], scales: [Float])] = []
            let flush = {
                guard !staged.isEmpty else { return }
                let chunk = staged; staged = []
                do {
                    try DriveStore.put(ses, path: "/s/\(key())", body: try DriveCrypto.encrypt(mk: mk, plain: DriveStore.gzip(packIndex(chunk))))
                    vectors += chunk.count
                    for c in chunk { indexed.insert(c.id) }
                    publish(indexed: indexed.count, pending: todo.count - vectors, ocrPending: ocrTodo().count, running: true)
                } catch { ok = false; log.error("s/ put failed: \(error.localizedDescription, privacy: .public)") }
            }
            for p in todo {
                if shouldStop() { ok = false; break }
                autoreleasepool { // a whole library in one GCD block: without a pool per photo the thumbs, crops and Vision results pile up until the run ends — gigabytes, and iOS kills the app
                    guard let img = thumb(p.o), let group = embed(img, tower) else { return }
                    staged.append((p.id, group.map { $0.row }, group.map { $0.s }))
                }
                if staged.count >= flushVectors { flush() }
            }
            flush()
        }

        // ---- text: Apple Vision on the thumbs of every photo that has vectors and no text yet ----
        var ostaged: [(id: String, txt: String)] = []
        let oflush = {
            guard !ostaged.isEmpty else { return }
            let chunk = ostaged; ostaged = []
            do {
                try DriveStore.put(ses, path: "/ocr/\(key())", body: try DriveCrypto.encrypt(mk: mk, plain: DriveStore.gzip(packText(chunk))))
                texts += chunk.count
                for c in chunk { read.insert(c.id) }
                publish(indexed: indexed.count, pending: todo.count - vectors, ocrPending: ocrTodo().count, running: true)
            } catch { ok = false; log.error("ocr/ put failed: \(error.localizedDescription, privacy: .public)") }
        }
        for p in ocrTodo() {
            if shouldStop() { ok = false; break }
            autoreleasepool {
                guard let img = thumb(p.o) else { return }
                ostaged.append((p.id, recognize(img)))
            }
            if ostaged.count >= flushText { oflush() }
        }
        oflush()
        publish(indexed: indexed.count, pending: todo.count - vectors, ocrPending: ocrTodo().count, running: false)
        Diag.note("index: +\(vectors) vectors, +\(texts) texts, \(indexed.count) indexed, \(Int(Date().timeIntervalSince(t0))) s, ok=\(ok)\(shouldStop() ? " (stopped)" : "")")
        towerCache = nil // the tower is hundreds of MB resident: it lives for the run, never for the process beside the gallery
        return ok
    }

    // MARK: - what is already there: ids of the folded index plus every chunk after it

    private static func ids(_ ses: [String: Any], mk: Data, folded: String, prefix: String) throws -> Set<String> {
        var out = Set<String>()
        // A chunk's header: v1 is JSON whole (the rows in base64 inside); v2 (seek.js packIndex) is "SEK2", the
        // header's length, the header, then the rows — the ids are in the header, the rows are never parsed.
        let read = { (path: String) -> [String: Any]? in
            guard let sealed = try? DriveStore.get(ses, path: path), let plain = try? DriveCrypto.decrypt(mk: mk, input: sealed),
                  let gz = try? DriveStore.gunzip(plain) else { return nil }
            if gz.count >= 8, gz.prefix(4) == Data("SEK2".utf8) {
                let b = [UInt8](gz.prefix(8)), len = Int(b[4]) | Int(b[5]) << 8 | Int(b[6]) << 16 | Int(b[7]) << 24
                guard gz.count >= 8 + len else { return nil }
                return try? JSONSerialization.jsonObject(with: gz.dropFirst(8).prefix(len)) as? [String: Any]
            }
            return try? JSONSerialization.jsonObject(with: gz) as? [String: Any]
        }
        // seek.js unpackIndex's gate: a foreign tower's or fidelity's vectors are not indexed, the page re-embeds them
        let accepted = { (j: [String: Any]) -> Bool in prefix != "/s" || (j["model"] as? String == model && j["vis"] as? String == vis) }
        for path in [folded] + (try DriveStore.list(ses, prefix: prefix)) {
            guard let j = read(path), accepted(j), let ids = j["ids"] as? [String] else { continue }
            out.formUnion(ids)
        }
        return out
    }

    // MARK: - SigLIP2 on Core ML: five views, one forward each, quantized like seek.js quantize8

    private static var towerCache: VNCoreMLModel?
    private static func tower() -> VNCoreMLModel? {
        if let towerCache { return towerCache }
        guard let url = Bundle.main.url(forResource: "SeekVision", withExtension: "mlmodelc") else { log.error("SeekVision.mlmodelc missing from the bundle"); return nil }
        let cfg = MLModelConfiguration()
        #if targetEnvironment(simulator)
        cfg.computeUnits = .cpuOnly // the simulator's GPU path answers zeros for this fp16 program
        #else
        cfg.computeUnits = .all
        #endif
        guard let ml = try? MLModel(contentsOf: url, configuration: cfg), let vn = try? VNCoreMLModel(for: ml) else { log.error("SeekVision failed to load"); return nil }
        towerCache = vn
        return vn
    }

    private static func embed(_ img: CGImage, _ vn: VNCoreMLModel) -> [(row: [Int8], s: Float)]? {
        let w = img.width, h = img.height, hw = w / 2, hh = h / 2
        let views = [CGRect(x: 0, y: 0, width: w, height: h), CGRect(x: 0, y: 0, width: hw, height: hh), CGRect(x: hw, y: 0, width: w - hw, height: hh),
                     CGRect(x: 0, y: hh, width: hw, height: h - hh), CGRect(x: hw, y: hh, width: w - hw, height: h - hh)]
        var out: [(row: [Int8], s: Float)] = []
        for r in views {
            guard let crop = img.cropping(to: r) else { return nil }
            let req = VNCoreMLRequest(model: vn)
            req.imageCropAndScaleOption = .scaleFill // SigLIP squashes to 384×384, no crop
            guard (try? VNImageRequestHandler(cgImage: crop, options: [:]).perform([req])) != nil,
                  let arr = (req.results?.first as? VNCoreMLFeatureValueObservation)?.featureValue.multiArrayValue, arr.count == dim else { return nil }
            var v = [Float](repeating: 0, count: dim)
            for i in 0..<dim { v[i] = arr[i].floatValue }
            out.append(quantize8(v))
        }
        return out
    }

    static func quantize8(_ v: [Float]) -> (row: [Int8], s: Float) {
        var n: Float = 0
        for x in v { n += x * x }
        n = n.squareRoot()
        if n == 0 { n = 1 }
        var m: Float = 0
        for x in v { m = max(m, abs(x) / n) }
        let s = (m == 0 ? 1e-8 : m) / 127
        return (v.map { Int8(max(-127, min(127, (($0 / n) / s).rounded()))) }, s)
    }

    // MARK: - Apple Vision text, folded like seek.js normTxt: lowercase, no diacritics, word chars only, ≤ 500

    private static func recognize(_ img: CGImage) -> String {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = true
        req.recognitionLanguages = ["fr-FR", "en-US"]
        guard (try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])) != nil else { return "" }
        let words = (req.results ?? []).compactMap { $0.topCandidates(1).first }.filter { $0.confidence >= 0.3 }.map(\.string).joined(separator: " ")
        return String(normTxt(words).prefix(500))
    }

    static func normTxt(_ s: String) -> String {
        let folded = s.lowercased().folding(options: .diacriticInsensitive, locale: nil)
        var out = "", space = false
        for ch in folded {
            if ch.isLetter || ch.isNumber { out.append(ch); space = false }
            else if !space, !out.isEmpty { out.append(" "); space = true }
        }
        return out.trimmingCharacters(in: .whitespaces)
    }

    // MARK: - chunk bytes, seek.js packIndex / packText twins

    static func packIndex(_ chunk: [(id: String, rows: [[Int8]], scales: [Float])]) -> Data {
        var flat = Data(capacity: chunk.count * vpp * dim)
        var sc = Data(capacity: chunk.count * vpp * 4)
        for c in chunk {
            for row in c.rows { flat.append(contentsOf: row.map { UInt8(bitPattern: $0) }) }
            for s in c.scales { var le = s.bitPattern.littleEndian; sc.append(Data(bytes: &le, count: 4)) }
        }
        let j: [String: Any] = ["model": model, "dim": dim, "quant": "i8", "vis": vis, "vpp": vpp, "version": "", "ids": chunk.map(\.id),
                                "bits": flat.base64EncodedString(), "scales": sc.base64EncodedString()]
        return try! JSONSerialization.data(withJSONObject: j)
    }

    static func packText(_ chunk: [(id: String, txt: String)]) -> Data {
        try! JSONSerialization.data(withJSONObject: ["kind": "ocr1", "version": "", "ids": chunk.map(\.id), "txt": chunk.map(\.txt)])
    }

    private static func key() -> String {
        "\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(6).lowercased())"
    }

    private static func publish(indexed: Int, pending: Int, ocrPending: Int, running: Bool) {
        lock.lock(); current = ["indexed": indexed, "pending": pending, "ocrPending": ocrPending, "running": running]; lock.unlock()
    }
    private static func note(_ s: String) { log.error("\(s, privacy: .public)"); lock.lock(); current["note"] = s; lock.unlock() }
}
