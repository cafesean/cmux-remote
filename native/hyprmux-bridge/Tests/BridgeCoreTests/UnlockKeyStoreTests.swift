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

  // p58-U6g: fresh start, empty fake Keychain -> key created -> public file written at the passed path (parent made 0700).
  func testEnsurePublicCreatesKeyAndWritesAtPassedPath() throws {
    let kc = FakeKeychain()
    let s = UnlockKeyStore(store: kc)
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("u6g-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let path = root.appendingPathComponent("state/unlock-key.pub.json").path
    let keyId = try s.ensurePublic(path: path)
    XCTAssertEqual(kc.items.count, 1)
    let mode = try FileManager.default.attributesOfItem(atPath: root.appendingPathComponent("state").path)[.posixPermissions] as? Int
    XCTAssertEqual(mode, 0o700)
    let j = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any]
    XCTAssertEqual(j?["v"] as? Int, 1)
    XCTAssertEqual(j?["keyId"] as? String, keyId)
    let pub = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(j?["publicKey"] as? String)))
    XCTAssertEqual(pub, try s.load()?.publicKey.rawRepresentation)
    XCTAssertEqual(try s.ensurePublic(path: path), keyId)   // second start: same key, no re-mint
  }

  func testEnsurePublicUnknownReadCreatesAndWritesNothing() {
    let s = UnlockKeyStore(store: InteractionNotAllowedKeychain())
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("u6g-\(UUID().uuidString)/unlock-key.pub.json").path
    XCTAssertThrowsError(try s.ensurePublic(path: path)) { XCTAssertTrue($0 is KeychainUnknown) }
    XCTAssertFalse(FileManager.default.fileExists(atPath: path))
  }

  func testWrongSizeItemIsNeverMintedOver() {
    let kc = FakeKeychain()
    kc.items[UnlockKeyStore.service + "/" + UnlockKeyStore.account] = Data(repeating: 7, count: 31)
    XCTAssertThrowsError(try UnlockKeyStore(store: kc).loadOrCreate())
    XCTAssertEqual(kc.items[UnlockKeyStore.service + "/" + UnlockKeyStore.account], Data(repeating: 7, count: 31))
  }

  func testRelativePathRefused() throws {
    let k = Curve25519.KeyAgreement.PrivateKey()
    XCTAssertThrowsError(try UnlockKeyStore.writePublicRecord(k, path: "state/unlock-key.pub.json"))
  }

  // R3: standard base64 (with + and /, padded), never base64url.
  func testPublicKeyIsStandardBase64WithPlusAndSlash() throws {
    var found: (String, Data)?
    for _ in 0..<500 {
      let k = Curve25519.KeyAgreement.PrivateKey()
      let rec = UnlockKeyStore.publicRecord(k)
      let b = try XCTUnwrap(rec["publicKey"] as? String)
      if b.contains("+") && b.contains("/") { found = (b, k.publicKey.rawRepresentation); break }
    }
    let (b, raw) = try XCTUnwrap(found)
    XCTAssertFalse(b.contains("-") || b.contains("_"))
    XCTAssertTrue(b.hasSuffix("="))
    XCTAssertEqual(Data(base64Encoded: b), raw)
  }
}

