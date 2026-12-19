import XCTest
import CryptoKit
@testable import BridgeCore

final class UnlockKeyStoreTests: XCTestCase {
  func testCreatesOnceSeparateFromInstallKeyAndPublishesPublicOnly() throws {
    let kc = FakeKeychain()
    let s = UnlockKeyStore(store: kc)
    XCTAssertNil(try s.load())
    let k = try s.loadOrCreate()
    XCTAssertEqual(try s.loadOrCreate().rawRepresentation, k.rawRepresentation)
    XCTAssertNotEqual(UnlockKeyStore.account, InstallKeyStore.account)
    XCTAssertEqual(UnlockKeyStore.service, "com.hyprmux.bridge")
    XCTAssertEqual(UnlockKeyStore.account, "unlock-key")
    let rec = UnlockKeyStore.publicRecord(k)
    XCTAssertEqual(rec["keyId"] as? String, UnlockKeyStore.keyId(k.publicKey.rawRepresentation))
    XCTAssertEqual((rec["keyId"] as? String)?.count, 16)
    let json = String(decoding: try JSONSerialization.data(withJSONObject: rec), as: UTF8.self)
    let privB64 = k.rawRepresentation.base64EncodedString()
    XCTAssertFalse(json.contains(String(privB64.prefix(20))))
  }

  func testUnknownReadNeverReMints() {
    let s = UnlockKeyStore(store: InteractionNotAllowedKeychain())
    XCTAssertThrowsError(try s.loadOrCreate())
  }

  func testRotateGivesNewKeyId() throws {
    let s = UnlockKeyStore(store: FakeKeychain())
    let a = try s.loadOrCreate(), b = try s.rotate()
    XCTAssertNotEqual(UnlockKeyStore.keyId(a.publicKey.rawRepresentation), UnlockKeyStore.keyId(b.publicKey.rawRepresentation))
  }
}
