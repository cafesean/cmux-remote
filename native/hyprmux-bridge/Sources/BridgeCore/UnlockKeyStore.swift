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

  /// Only a definite not-found (read returns nil) creates. A throwing read (KeychainUnknown: UI needed, locked,
  /// refused) is rethrown, and a present item of the wrong size is an error too: never minted over (§ 13.5).
  public func loadOrCreate() throws -> Curve25519.KeyAgreement.PrivateKey { try loadOrCreateReporting().key }

  /// Same as loadOrCreate, and says whether this call created the key (true) or loaded an existing one (false), so
  /// the start log reads `unlock-key: created` or `unlock-key: loaded` (a VM proof tells a fresh key from a kept one).
  public func loadOrCreateReporting() throws -> (key: Curve25519.KeyAgreement.PrivateKey, created: Bool) {
    if let raw = try store.read(service: Self.service, account: Self.account) {
      guard raw.count == 32 else { throw BridgeError.io("unlock-key size \(raw.count)") }
      return (try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw), false)
    }
    let key = Curve25519.KeyAgreement.PrivateKey()
    try store.write(service: Self.service, account: Self.account, data: key.rawRepresentation)
    guard let back = try store.read(service: Self.service, account: Self.account), back == key.rawRepresentation else {
      throw BridgeError.io("unlock-key readback")
    }
    return (key, true)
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

  /// The pairing-record field: `{ v: 1, keyId, publicKey (standard base64 with padding, 32 raw bytes) }`. No private
  /// material. Standard base64 because Node (lib/unlock.js) and the wire use it (p58-U6g R3).
  public static func publicRecord(_ key: Curve25519.KeyAgreement.PrivateKey) -> [String: Any] {
    let pub = key.publicKey.rawRepresentation
    return ["v": 1, "keyId": keyId(pub), "publicKey": pub.base64EncodedString()]
  }

  /// Same rule as ScreenStreamCore.UnlockKeyId (BridgeCore does not link ScreenStreamCore): first 8 bytes of SHA-256, hex.
  public static func keyId(_ publicKeyRaw: Data) -> String {
    SHA256.hash(data: publicKeyRaw).prefix(8).map { String(format: "%02x", $0) }.joined()
  }

  /// Writes the public record at `path`, which Node owns and passes in (p58-U6g R2: one home, no Swift-side folder
  /// guess). The path must be absolute; its parent folder is created 0700 when missing (clean install).
  public static func writePublicRecord(_ key: Curve25519.KeyAgreement.PrivateKey, path: String) throws {
    guard path.hasPrefix("/") else { throw BridgeError.io("unlock-key pub path not absolute") }
    let url = URL(fileURLWithPath: path)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    let data = try JSONSerialization.data(withJSONObject: publicRecord(key), options: [.sortedKeys])
    try data.write(to: url, options: .atomic)
  }

  /// p58-U6g R1: the helper's `--unlock-key <pubPath>` pass, run by the Bridge at start. Load the key, create it only on
  /// a definite not-found, then write the public record at the path Node gave. Returns the keyId; throws when the
  /// Keychain answer is unknown (nothing created, nothing written).
  public func ensurePublic(path: String) throws -> String { try ensurePublicReporting(path: path).keyId }

  /// ensurePublic plus whether the key was created now or loaded (the `--unlock-key` pass prints it as `key`).
  public func ensurePublicReporting(path: String) throws -> (keyId: String, created: Bool) {
    let made = try loadOrCreateReporting()
    try Self.writePublicRecord(made.key, path: path)
    return (Self.keyId(made.key.publicKey.rawRepresentation), made.created)
  }

  /// p58 U7 Bridge uninstall (specs § 6 "Bridge uninstall", § 13.10): delete the unlock keypair (Keychain item, no UI)
  /// and the public record at `pubPath`. Only the unlock key: the install key and the enrolments are not touched here
  /// (enrolments go with the state folder; they hold no password). Each half is reported on its own; a Keychain delete
  /// that fails is `failed`, never claimed as removed. Absent counts as removed (idempotent).
  public func removeAll(pubPath: String?) -> UnlockKeyRemoval {
    var keychain = UnlockKeyRemoval.Part.removed
    do { try store.delete(service: Self.service, account: Self.account) } catch { keychain = .failed }
    var pub = UnlockKeyRemoval.Part.removed
    if let p = pubPath {
      if !p.hasPrefix("/") { pub = .failed }
      else if FileManager.default.fileExists(atPath: p) {
        do { try FileManager.default.removeItem(atPath: p) } catch { pub = .failed }
      }
    }
    return UnlockKeyRemoval(keychain: keychain, publicRecord: pub)
  }
}

/// What `UnlockKeyStore.removeAll` did, per half (keypair in the Keychain, public record file).
public struct UnlockKeyRemoval: Equatable {
  public enum Part: String { case removed, failed }
  public let keychain: Part
  public let publicRecord: Part
  public var ok: Bool { keychain == .removed && publicRecord == .removed }
  /// One JSON line for the helper's `--unlock-key-remove` pass (no key material).
  public var json: String {
    "{\"keychain\":\"\(keychain.rawValue)\",\"outcome\":\"\(ok ? "removed" : "failed")\",\"publicRecord\":\"\(publicRecord.rawValue)\"}"
  }
}
