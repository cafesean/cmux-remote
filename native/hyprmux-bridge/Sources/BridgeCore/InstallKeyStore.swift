import Foundation
import CryptoKit
#if canImport(Security)
import Security
#endif
#if canImport(LocalAuthentication)
import LocalAuthentication
#endif

/// Generic-password store seam (login Keychain in the app, a dictionary in tests).
public protocol KeychainStore: AnyObject {
  func read(service: String, account: String) throws -> Data?
  func write(service: String, account: String, data: Data) throws
  func delete(service: String, account: String) throws
}

/// RD2-h: a Keychain read that would have needed UI (SecurityAgent prompt: item ACL made by another build, or a locked
/// keychain) or that was refused. The value is UNKNOWN, never absent: callers must not mint a new key on it.
public struct KeychainUnknown: Error, Equatable {
  public let status: Int32
  public init(status: Int32) { self.status = status }
}

/// The Bridge's own per-install Ed25519 key. Lives only in the Keychain; any key file left by
/// another host in the state dir is never read or touched.
public final class InstallKeyStore {
  public static let service = BridgeAgent.bundleIdentifier
  public static let account = "install-key"
  let store: KeychainStore

  public init(store: KeychainStore) { self.store = store }

  /// A read that throws (KeychainUnknown included) is rethrown: the key is unknown, never re-minted over.
  public func loadOrCreate() throws -> Curve25519.Signing.PrivateKey {
    if let raw = try store.read(service: Self.service, account: Self.account), raw.count == 32 {
      return try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
    }
    let key = Curve25519.Signing.PrivateKey()
    try store.write(service: Self.service, account: Self.account, data: key.rawRepresentation)
    guard let back = try store.read(service: Self.service, account: Self.account), back == key.rawRepresentation else {
      throw BridgeError.io("install-key readback")
    }
    return key
  }
}

#if canImport(Security)
public final class LoginKeychain: KeychainStore {
  public init() {}

  private func base(_ service: String, _ account: String) -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
  }

  public func read(service: String, account: String) throws -> Data? {
    var q = base(service, account)
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    Self.noUI(&q)
    var out: CFTypeRef?
    let st = SecItemCopyMatching(q as CFDictionary, &out)
    if st == errSecItemNotFound { return nil }
    try Self.check(st, "read")
    return out as? Data
  }

  /// One status rule for read, write and delete: a status that means "UI needed / refused" is KeychainUnknown (the
  /// caller never mints over it), any other failure is an io error.
  static func check(_ st: OSStatus, _ op: String) throws {
    if st == errSecSuccess { return }
    if unknownStatuses.contains(st) { throw KeychainUnknown(status: st) }
    throw BridgeError.io("keychain \(op) \(st)")
  }

  /// RD2-h: never show UI on a read. A headless agent (core, `--reconcile`) blocked forever on a SecurityAgent
  /// prompt when the item was made by another signing identity; with UI off the read fails at once instead.
  static let unknownStatuses: Set<OSStatus> = [errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled]

  /// p58-U6h: the two query keys below are not enough. SecItem.h says of kSecUseNoAuthenticationUI (the key
  /// kSecUseAuthenticationUI replaced): "on macOS, this attribute only applies to items stored in the Data Protection
  /// keychain. Legacy keychain items will still activate UI if needed." Our items are in the legacy login keychain, so
  /// the ACL prompt "<helper> wants to use ... com.hyprmux.bridge" (item made by another build) still showed on the VM
  /// and the `--unlock-key` pass hung to its timeout. The legacy keychain's own switch,
  /// SecKeychainSetUserInteractionAllowed(false), turns that prompt off for the whole process: the call then fails at
  /// once (errSecAuthFailed / errSecInteractionNotAllowed, both unknown). Every LoginKeychain call runs it first.
  static func noUI(_ q: inout [String: Any]) {
    _ = legacyUIOff
    q[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
    #if canImport(LocalAuthentication)
    let ctx = LAContext()
    ctx.interactionNotAllowed = true
    q[kSecUseAuthenticationContext as String] = ctx
    #endif
  }

  /// Process-wide, set once (Bridge processes never want Keychain UI). Deprecated API, still the only switch the legacy
  /// keychain honours. Its status is kept for the test that proves it ran.
  static let legacyUIOff: OSStatus = SecKeychainSetUserInteractionAllowed(false)

  public func write(service: String, account: String, data: Data) throws {
    var q = base(service, account)
    Self.noUI(&q)
    let attrs: [String: Any] = [kSecValueData as String: data,
                                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
    var st = SecItemUpdate(q as CFDictionary, attrs as CFDictionary)
    if st == errSecItemNotFound {
      var add = q
      add.merge(attrs) { $1 }
      st = SecItemAdd(add as CFDictionary, nil)
    }
    try Self.check(st, "write")
  }

  public func delete(service: String, account: String) throws {
    var q = base(service, account)
    Self.noUI(&q)
    let st = SecItemDelete(q as CFDictionary)
    if st == errSecItemNotFound { return }
    try Self.check(st, "delete")
  }
}
#endif
