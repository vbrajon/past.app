import Foundation
import CryptoKit

enum DriveCrypto {
    static let chunk = 65536

    static func nonce(_ i: UInt64, final: Bool) -> Data {
        var n = Data(count: 12)
        n.withUnsafeMutableBytes { raw in
            raw.storeBytes(of: i.littleEndian, as: UInt64.self)
        }
        n[11] = final ? 1 : 0
        return n
    }

    static func decrypt(mk: Data, input: Data) throws -> Data {
        guard input.count >= 64, String(data: input.prefix(4), encoding: .utf8) == "DRV1" else {
            throw NSError(domain: "drive", code: 1, userInfo: [NSLocalizedDescriptionKey: "not a DRV1 object"])
        }
        let wrapNonce = input.subdata(in: 4..<16)
        let wrapped = input.subdata(in: 16..<64)
        let fileKey = try AES.GCM.open(AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: wrapNonce), ciphertext: wrapped.prefix(32), tag: wrapped.suffix(16)), using: SymmetricKey(data: mk))
        var out = Data()
        var o = 64
        var i: UInt64 = 0
        let key = SymmetricKey(data: fileKey)
        while o < input.count {
            let size = min(chunk + 16, input.count - o)
            let final = o + size >= input.count
            let part = input.subdata(in: o..<(o + size))
            let plain = try AES.GCM.open(AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce(i, final: final)), ciphertext: part.prefix(part.count - 16), tag: part.suffix(16)), using: key)
            out.append(plain)
            o += size
            i += 1
        }
        return out
    }

    static func encrypt(mk: Data, plain: Data) throws -> Data {
        let fileKey = SymmetricKey(size: .bits256)
        let fileKeyRaw = fileKey.withUnsafeBytes { Data($0) }
        let wrapNonce = AES.GCM.Nonce()
        let wrapped = try AES.GCM.seal(fileKeyRaw, using: SymmetricKey(data: mk), nonce: wrapNonce)
        var out = Data("DRV1".utf8)
        out.append(Data(wrapNonce))
        out.append(wrapped.ciphertext)
        out.append(wrapped.tag)
        let n = max(1, Int(ceil(Double(plain.count) / Double(chunk))))
        for i in 0..<n {
            let o = i * chunk
            let slice = plain.subdata(in: o..<min(o + chunk, plain.count))
            let sealed = try AES.GCM.seal(slice, using: fileKey, nonce: AES.GCM.Nonce(data: nonce(UInt64(i), final: i == n - 1)))
            out.append(sealed.ciphertext)
            out.append(sealed.tag)
        }
        return out
    }

    /// sha-256 of the plaintext, base64url without padding — the `h` of a put record, what drive.js writes.
    static func b64u(_ digest: SHA256Digest) -> String {
        Data(digest).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    static func hash(_ plain: Data) -> String { b64u(SHA256.hash(data: plain)) }

    /// Stream → file seal, 64 KiB chunks as the bytes arrive: a whole video never sits in memory nor on disk twice.
    /// The chunk that closes the file is the one the last `write` completes, so `finish` seals whatever is left —
    /// or the empty chunk of an empty file. Same format as encrypt(). `h` is the plain sha-256 (a put record's `h`).
    final class Sealer {
        private let key: SymmetricKey
        private let out: FileHandle
        private var pending = Data()
        private var hasher = SHA256()
        private var i: UInt64 = 0
        private(set) var size = 0
        init(mk: Data, dst: URL) throws {
            key = SymmetricKey(size: .bits256)
            let wrapNonce = AES.GCM.Nonce()
            let wrapped = try AES.GCM.seal(key.withUnsafeBytes { Data($0) }, using: SymmetricKey(data: mk), nonce: wrapNonce)
            var header = Data("DRV1".utf8)
            header.append(Data(wrapNonce))
            header.append(wrapped.ciphertext)
            header.append(wrapped.tag)
            FileManager.default.createFile(atPath: dst.path, contents: nil)
            out = try FileHandle(forWritingTo: dst)
            try out.write(contentsOf: header)
        }
        func write(_ data: Data) throws {
            hasher.update(data: data)
            size += data.count
            pending.append(data)
            var off = 0
            while pending.count - off > chunk { // strictly more: a full chunk may be the final one
                try seal(pending.subdata(in: off..<off + chunk), final: false)
                off += chunk
            }
            if off > 0 { pending = pending.subdata(in: off..<pending.count) }
        }
        func finish() throws -> String {
            try seal(pending, final: true)
            try out.close()
            return b64u(hasher.finalize())
        }
        private func seal(_ plain: Data, final: Bool) throws {
            let sealed = try AES.GCM.seal(plain, using: key, nonce: AES.GCM.Nonce(data: nonce(i, final: final)))
            try out.write(contentsOf: sealed.ciphertext)
            try out.write(contentsOf: sealed.tag)
            i += 1
        }
    }

    /// File → file seal. Returns the plain size and its sha-256 (`h`).
    static func encryptFile(mk: Data, src: URL, dst: URL) throws -> (size: Int, h: String) {
        let sealer = try Sealer(mk: mk, dst: dst)
        let inp = try FileHandle(forReadingFrom: src)
        defer { try? inp.close() }
        while case let slice = inp.readData(ofLength: 1 << 20), !slice.isEmpty { try sealer.write(slice) }
        return (sealer.size, try sealer.finish())
    }
}
