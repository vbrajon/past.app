import BackgroundTasks
import Foundation
import Photos
import Security

/// Background photo backup: a BGProcessingTask mirrors doBackup (www/apps/backup.js) natively —
/// diff the library against the published session entries, seal, PUT o/, journal.
/// iOS runs it at its own discretion (typically overnight, on power); the foreground
/// JS pipeline stays primary. A race with it is harmless: path replay is last-put-wins.
enum Backup {
    static let taskId = "com.vbrajon.drive.backup"

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskId, using: nil) { task in
            schedule() // chain the next run before doing work
            guard let task = task as? BGProcessingTask else { return }
            var cancelled = false
            task.expirationHandler = { cancelled = true }
            DispatchQueue.global().async {
                let ok = backupMissing { cancelled }
                Memories.plan { cancelled } // the run's leftover time tops the memories up
                task.setTaskCompleted(success: ok)
            }
        }
    }

    static func schedule() {
        let req = BGProcessingTaskRequest(identifier: taskId)
        req.requiresNetworkConnectivity = true
        try? BGTaskScheduler.shared.submit(req) // duplicate/simulator submits: fine to ignore
    }

    @discardableResult
    static func backupMissing(shouldStop: @escaping () -> Bool = { false }) -> Bool {
        guard let session = DiskSession.load(), let mkB64 = session["mk"] as? String else { return true }
        let mk = DriveStore.b64u(mkB64)
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard status == .authorized || status == .limited else { return true }
        var ses = session
        var have = Set<String>()
        for (_, raw) in (ses["entries"] as? [String: Any] ?? [:]) {
            if let e = raw as? [String: Any], let p = e["path"] as? String { have.insert(p) }
        }
        let tomb = ses["tomb"] as? [String: Any] ?? [:] // path → deleted-at ms, published by the page
        let lib = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumUserLibrary, options: nil).firstObject
        let fetched = lib.map { PHAsset.fetchAssets(in: $0, options: nil) } ?? PHAsset.fetchAssets(with: nil)
        var ok = true
        fetched.enumerateObjects { asset, _, stop in
            if shouldStop() { stop.pointee = true; ok = false; return }
            guard asset.mediaType == .image || asset.mediaType == .video else { return }
            guard let res = PHAssetResource.assetResources(for: asset).first(where: { $0.type == .photo || $0.type == .video }) ?? PHAssetResource.assetResources(for: asset).first else { return }
            let when = asset.creationDate ?? Date()
            let mtime = Int(when.timeIntervalSince1970 * 1000)
            // Same shape as photoPath (www/apps/backup.js): /photos/<local year>/<original name>.
            let path = "/photos/\(Calendar.current.component(.year, from: when))/\(res.originalFilename)"
            guard !have.contains(path) else { return }
            if let t = (tomb[path] as? NSNumber)?.doubleValue, t > Double(mtime) { return } // deleted on the drive: stay deleted
            let raw = FileManager.default.temporaryDirectory.appendingPathComponent("bg-\(UUID().uuidString)")
            let sealed = FileManager.default.temporaryDirectory.appendingPathComponent("bg-\(UUID().uuidString).drv")
            defer {
                try? FileManager.default.removeItem(at: raw)
                try? FileManager.default.removeItem(at: sealed)
            }
            do {
                let opts = PHAssetResourceRequestOptions()
                opts.isNetworkAccessAllowed = true
                let sem = DispatchSemaphore(value: 0)
                var werr: Error?
                PHAssetResourceManager.default().writeData(for: res, toFile: raw, options: opts) { e in werr = e; sem.signal() }
                sem.wait()
                if let werr { throw werr }
                let (size, h) = try DriveCrypto.encryptFile(mk: mk, src: raw, dst: sealed)
                var rand = Data(count: 16)
                _ = rand.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
                let oid = rand.map { String(format: "%02x", $0) }.joined()
                try DriveStore.putFile(ses, path: "/o/\(oid)", file: sealed)
                let rec = DriveStore.putRec(ses, id: oid, path: path, size: size, h: h, mtime: mtime)
                try DriveStore.journal(ses, mk: mk, rec: rec)
                var entries = ses["entries"] as? [String: Any] ?? [:]
                DriveStore.apply(&entries, rec)
                ses["entries"] = entries
                DiskSession.save(ses) // per item: a killed task resumes where it left off
                have.insert(path)
            } catch { ok = false } // flaky network: skip, next run retries
        }
        return ok
    }
}