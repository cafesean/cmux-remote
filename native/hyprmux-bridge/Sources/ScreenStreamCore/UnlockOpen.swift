// p58 U5 sealed transit (specs §§ 5, 13.4, 13.5, 13.16, 13.18-A/E/I). The helper side: opens the iPad's HPKE envelope
// with CryptoKit (base mode, DHKEM X25519 + HKDF-SHA256 + ChaCha20-Poly1305). No handwritten crypto. Node never calls
// this: it relays the envelope as an opaque string. Plaintext leaves only as [UInt8] (never String, never logged).
import Foundation
import CryptoKit

/// Canonical envelope context (HPKE `info`, also the AEAD AAD), § 13.18-I: 1-byte format version, then 2-byte
/// big-endian length-prefixed UTF-8 fields: machineId, deviceId, op, credentialVersion (decimal), keyId, challengeId,
/// then the raw nonce bytes (also length-prefixed). The app (RemoteScreenUnlock.swift) builds the same bytes; the shared
/// vector file `test/fixtures/p58-u5-unlock-vectors.json` pins both.
public struct UnlockContext: Equatable {
  public static let formatVersion: UInt8 = 1
  /// p64: "fill" seals a pane password fill (PaneFill); same bytes, its own op so an unlock envelope never opens as a fill.
  public static let ops: Set<String> = ["setup_verify", "unlock", "fill"]
  public let machineId: String
  public let deviceId: String
  public let op: String
  public let credentialVersion: Int
  public let keyId: String
  public let challengeId: String
  public let nonce: [UInt8]

  public init(machineId: String, deviceId: String, op: String, credentialVersion: Int, keyId: String, challengeId: String, nonce: [UInt8]) {
    self.machineId = machineId; self.deviceId = deviceId; self.op = op
    self.credentialVersion = credentialVersion; self.keyId = keyId; self.challengeId = challengeId; self.nonce = nonce
  }

  /// nil when a field is empty, too long for the 2-byte prefix, the op is unknown or the nonce is not 16 bytes.
  public func encoded() -> [UInt8]? {
    guard Self.ops.contains(op), credentialVersion >= 0, nonce.count == 16 else { return nil }
    var out: [UInt8] = [Self.formatVersion]
    for f in [machineId, deviceId, op, String(credentialVersion), keyId, challengeId] {
      let b = Array(f.utf8)
      guard !b.isEmpty, b.count <= 0xFFFF else { return nil }
      out += [UInt8(b.count >> 8), UInt8(b.count & 0xFF)] + b
    }
    out += [0, UInt8(nonce.count)] + nonce
    return out
  }
}

public enum UnlockKeyId {
  /// keyId = lowercase hex of the first 8 bytes of SHA-256(raw X25519 public key). Carried by `/screen/info`; the
  /// public key itself only travels in the pairing answer and is pinned on the iPad (§ 13.5).
  public static func of(publicKeyRaw: Data) -> String {
    SHA256.hash(data: publicKeyRaw).prefix(8).map { String(format: "%02x", $0) }.joined()
  }
}

public enum UnlockOpenError: Error, Equatable {
  case unsupportedMacOS      // § 13.16: CryptoKit HPKE needs macOS 14; below it the feature is off
  case badContext
  case keyIdMismatch
  case expired
  case replayed
  case malformed             // envelope shape/size
  case openFailed            // wrong key, wrong context, tampered (one code: no oracle)
  case badPlaintext          // § 13.9b: printable ASCII, 1..64 bytes, validated here after open
}

/// One-time nonce ledger in the helper (§ 13.4: "the helper accepts a nonce exactly once"). Node consumes the
/// challenge first; this is the second, independent refusal. Bounded: entries past their expiry are pruned.
public final class UnlockNonceLedger {
  private var seen: [String: Double] = [:]  // challengeId -> expiresAtMs
  public let max: Int
  public init(max: Int = 64) { self.max = max }

  /// Consume before any await/work. nil = consumed; otherwise replayed, expired or the ledger is full of live entries.
  public func consume(challengeId: String, expiresAtMs: Double, nowMs: Double) -> UnlockOpenError? {
    seen = seen.filter { $0.value > nowMs }
    if seen[challengeId] != nil { return .replayed }
    if nowMs >= expiresAtMs { return .expired }
    if seen.count >= max { return .replayed }  // refuse, never evict (§ 13.4)
    seen[challengeId] = expiresAtMs
    return nil
  }
}

public enum UnlockOpen {
  public static let maxEnvelopeBytes = 512
  public static let encLen = 32
  public static let tagLen = 16
  public static let plainMax = 64

  /// § 13.16 / 13.18-A: HPKE availability. The feature also needs a passing U1 row for this macOS (not decided here).
  public static func hpkeAvailable(_ v: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion) -> Bool {
    v.majorVersion >= 14
  }

  /// Envelope = base64(encapsulatedKey(32) || ciphertext||tag). The context is built by the helper from the fields the
  /// Bridge forwards (challenge record + authenticated device), never read from the envelope.
  public static func open(envelopeB64: String, context: UnlockContext, expectedKeyId: String,
                          privateKey: Curve25519.KeyAgreement.PrivateKey,
                          ledger: UnlockNonceLedger, expiresAtMs: Double, nowMs: Double,
                          os: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion) -> Result<[UInt8], UnlockOpenError> {
    guard hpkeAvailable(os) else { return .failure(.unsupportedMacOS) }
    guard let info = context.encoded() else { return .failure(.badContext) }
    guard context.keyId == expectedKeyId,
          UnlockKeyId.of(publicKeyRaw: privateKey.publicKey.rawRepresentation) == expectedKeyId else { return .failure(.keyIdMismatch) }
    guard envelopeB64.utf8.count <= 700, let env = Data(base64Encoded: envelopeB64),
          env.count <= maxEnvelopeBytes, env.count > encLen + tagLen else { return .failure(.malformed) }
    if let e = ledger.consume(challengeId: context.challengeId, expiresAtMs: expiresAtMs, nowMs: nowMs) { return .failure(e) }
    guard #available(macOS 14.0, iOS 17.0, *) else { return .failure(.unsupportedMacOS) }
    guard let plain = hpkeOpen(env, info: Data(info), privateKey: privateKey) else { return .failure(.openFailed) }
    var bytes = [UInt8](plain)
    guard (1...plainMax).contains(bytes.count), bytes.allSatisfy({ $0 >= 0x20 && $0 <= 0x7E }) else {
      for i in bytes.indices { bytes[i] = 0 }
      return .failure(.badPlaintext)
    }
    return .success(bytes)
  }

  @available(macOS 14.0, iOS 17.0, *)
  static let suite = HPKE.Ciphersuite(kem: .Curve25519_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .chaChaPoly)

  @available(macOS 14.0, iOS 17.0, *)
  static func hpkeOpen(_ env: Data, info: Data, privateKey: Curve25519.KeyAgreement.PrivateKey) -> Data? {
    let enc = env.prefix(encLen), ct = env.dropFirst(encLen)
    guard var r = try? HPKE.Recipient(privateKey: privateKey, ciphersuite: suite, info: info, encapsulatedKey: Data(enc)) else { return nil }
    return try? r.open(Data(ct), authenticating: info)
  }
}
