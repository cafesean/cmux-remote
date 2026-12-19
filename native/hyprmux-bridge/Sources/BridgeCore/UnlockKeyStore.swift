import Foundation
import CryptoKit

/// p58 U5 (specs §§ 5, 13.5): the Bridge's X25519 unlock key, separate from the Ed25519 install key (D7). Same login
/// Keychain pattern and service as InstallKeyStore (`AfterFirstUnlockThisDeviceOnly`, read with no UI, an unknown read
/// is rethrown and never re-minted over). The private key stays on the Swift side: the helper opens envelopes, Node
/// only ever sees `publicRecord()` (public key + keyId), which goes into the pairing answer.
public final class UnlockKeyStore {
  public static let service = InstallKeyStore.service
  public static let account = "unlock-key"   // service com.hyprmux.bridge, beside "install-key"
  let store: KeychainStore

  public init(store: KeychainStore) { self.store = store }

  public func loadOrCreate() throws -> Curve25519.KeyAgreement.PrivateKey {
    if let raw = try store.read(service: Self.service, account: Self.account), raw.count == 32 {
      return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
    }
    let key = Curve25519.KeyAgreement.PrivateKey()
    try store.write(service: Self.service, account: Self.account, data: key.rawRepresentation)
    guard let back = try store.read(service: Self.service, account: Self.account), back == key.rawRepresentation else {
      throw BridgeError.io("unlock-key readback")
    }
    return key
  }

  /// Read only (the helper path): nil when absent, throws when unknown. Never creates.
  public func load() throws -> Curve25519.KeyAgreement.PrivateKey? {
    guard let raw = try store.read(service: Self.service, account: Self.account), raw.count == 32 else { return nil }
    return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
  }

  /// Key loss / rotation (§ 13.5): new key, new keyId; every iPad sets up again.
  public func rotate() throws -> Curve25519.KeyAgreement.PrivateKey {
    try store.delete(service: Self.service, account: Self.account)
    return try loadOrCreate()
  }

  /// The pairing-record field: `{ v: 1, keyId, publicKey (base64url, 32 raw bytes) }`. No private material.
  public static func publicRecord(_ key: Curve25519.KeyAgreement.PrivateKey) -> [String: Any] {
    let pub = key.publicKey.rawRepresentation
    return ["v": 1, "keyId": keyId(pub), "publicKey": base64url(pub)]
  }

  /// Same rule as ScreenStreamCore.UnlockKeyId (BridgeCore does not link ScreenStreamCore): first 8 bytes of SHA-256, hex.
  public static func keyId(_ publicKeyRaw: Data) -> String {
    SHA256.hash(data: publicKeyRaw).prefix(8).map { String(format: "%02x", $0) }.joined()
  }

  static func base64url(_ d: Data) -> String {
    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  /// Written to the Bridge state dir for Node (`lib/unlock.js` reads it for the pairing answer and `/screen/info` keyId).
  public static let publicFileName = "unlock-key.pub.json"
  public static func writePublicRecord(_ key: Curve25519.KeyAgreement.PrivateKey, stateDir: URL) throws {
    let data = try JSONSerialization.data(withJSONObject: publicRecord(key), options: [.sortedKeys])
    try data.write(to: stateDir.appendingPathComponent(publicFileName), options: .atomic)
  }
}
