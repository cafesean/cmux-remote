import XCTest
@testable import BridgeCore
#if canImport(Security)
import Security
#endif

/// p58-U6h: a Keychain store where the item is absent on read, but write and delete answer "interaction not allowed"
/// (the legacy-keychain ACL prompt, with UI off). Nothing may be created or written.
final class WriteRefusedKeychain: KeychainStore {
  var writes = 0, deletes = 0
  func read(service: String, account: String) throws -> Data? { nil }
  func write(service: String, account: String, data: Data) throws { writes += 1; throw KeychainUnknown(status: -25308) }
  func delete(service: String, account: String) throws { deletes += 1; throw KeychainUnknown(status: -25308) }
}

final class UnlockKeyNoUIU6hTests: XCTestCase {
  func testUnlockInteractionNotAllowedReadIsUnknownNothingWritten() {
    let kc = InteractionNotAllowedKeychain()
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("u6h-\(UUID().uuidString)/unlock-key.pub.json").path
    XCTAssertThrowsError(try UnlockKeyStore(store: kc).ensurePublicReporting(path: path)) {
      XCTAssertEqual($0 as? KeychainUnknown, KeychainUnknown(status: -25308))
    }
    XCTAssertEqual(kc.writes, 0, "never minted")
    XCTAssertFalse(FileManager.default.fileExists(atPath: path))
  }

  func testUnlockRefusedWriteIsUnknownNoPublicRecord() {
    let kc = WriteRefusedKeychain()
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("u6h-\(UUID().uuidString)/unlock-key.pub.json").path
    XCTAssertThrowsError(try UnlockKeyStore(store: kc).ensurePublicReporting(path: path)) { XCTAssertTrue($0 is KeychainUnknown) }
    XCTAssertEqual(kc.writes, 1)
    XCTAssertFalse(FileManager.default.fileExists(atPath: path), "no public record for a key that was never stored")
  }

  func testUnlockRotateWithRefusedDeleteNeverMints() {
    let kc = WriteRefusedKeychain()
    XCTAssertThrowsError(try UnlockKeyStore(store: kc).rotate()) { XCTAssertTrue($0 is KeychainUnknown) }
    XCTAssertEqual(kc.deletes, 1)
    XCTAssertEqual(kc.writes, 0)
  }

  #if canImport(Security)
  func testUnlockLoginKeychainStatusRuleSameForEveryOp() {
    for op in ["read", "write", "delete"] {
      XCTAssertNoThrow(try LoginKeychain.check(errSecSuccess, op))
      for st in [errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled] {
        XCTAssertThrowsError(try LoginKeychain.check(st, op)) { XCTAssertEqual($0 as? KeychainUnknown, KeychainUnknown(status: st)) }
      }
      XCTAssertThrowsError(try LoginKeychain.check(errSecDuplicateItem, op)) { XCTAssertFalse($0 is KeychainUnknown) }
    }
  }

  func testUnlockNoUITurnsLegacyKeychainUIOffAndSetsQueryKeys() {
    var q: [String: Any] = [:]
    LoginKeychain.noUI(&q)
    XCTAssertEqual(LoginKeychain.legacyUIOff, errSecSuccess)
    var allowed: DarwinBoolean = true
    XCTAssertEqual(SecKeychainGetUserInteractionAllowed(&allowed), errSecSuccess)
    XCTAssertFalse(allowed.boolValue, "legacy keychain UI is off for the process")
    XCTAssertEqual(q[kSecUseAuthenticationUI as String] as? String, kSecUseAuthenticationUIFail as String)
    XCTAssertNotNil(q[kSecUseAuthenticationContext as String])
  }
  #endif
}
