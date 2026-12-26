import CryptoKit
import Foundation

extension Data {
    func base64URL() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    init?(base64URL text: String) {
        guard !text.contains("+"), !text.contains("/") else { return nil }
        let plain = text.replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        self.init(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
    }
}

/// The phone's half of a push subscription.
struct PushKeys: Codable, Equatable {
    let privateKey: Data
    let publicKey: Data
    let auth: Data

    init(privateKey: Data, publicKey: Data, auth: Data) {
        self.privateKey = privateKey
        self.publicKey = publicKey
        self.auth = auth
    }

    /// New keys for one subscription.
    init() {
        let key = P256.KeyAgreement.PrivateKey()
        self.init(
            privateKey: key.rawRepresentation,
            publicKey: key.publicKey.x963Representation,
            auth: SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
        )
    }
}

/// Web Push message encryption (RFC 8291 over RFC 8188), the receiving side.
enum WebPush {
    private static let point = 65
    private static let header = 16 + 4 + 1 + point
    private static let tag = 16

    /// True for an uncompressed point that lies on P-256.
    static func isPublicKey(_ bytes: Data?) -> Bool {
        guard let bytes, bytes.count == point, bytes.first == 4 else { return false }
        return (try? P256.KeyAgreement.PublicKey(x963Representation: bytes)) != nil
    }

    /// The plain text, or nil for anything that was not encrypted, whole and unchanged, for these keys.
    static func decrypt(_ message: Data, keys: PushKeys) -> Data? {
        let body = Data(message) // So that it starts at index 0, whatever it was cut from.
        guard body.count > header + tag, body[20] == UInt8(point) else { return nil }
        let salt = body[0..<16]
        let recordSize = body[16..<20].reduce(0) { $0 << 8 | Int($1) }
        let sender = Data(body[21..<header])
        let sealed = body[header...]
        // RFC 8291, section 4: one record only.
        guard recordSize >= 18, sealed.count <= recordSize, isPublicKey(sender) else { return nil }
        do {
            let secret = try P256.KeyAgreement.PrivateKey(rawRepresentation: keys.privateKey)
                .sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: sender))
            let input = secret.hkdfDerivedSymmetricKey(
                using: SHA256.self, salt: keys.auth,
                sharedInfo: Data("WebPush: info\0".utf8) + keys.publicKey + sender, outputByteCount: 32
            )
            func derive(_ name: String, _ length: Int) -> SymmetricKey {
                HKDF<SHA256>.deriveKey(inputKeyMaterial: input, salt: salt, info: Data("Content-Encoding: \(name)\0".utf8), outputByteCount: length)
            }
            let nonce = try AES.GCM.Nonce(data: derive("nonce", 12).withUnsafeBytes { Data($0) })
            let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: sealed.dropLast(tag), tag: sealed.suffix(tag))
            let padded = try AES.GCM.open(box, using: derive("aes128gcm", 16))
            // The last record ends in 2 and then any number of zeros.
            guard let end = padded.lastIndex(where: { $0 != 0 }), padded[end] == 2 else { return nil }
            return Data(padded[padded.startIndex..<end])
        } catch {
            return nil
        }
    }
}
