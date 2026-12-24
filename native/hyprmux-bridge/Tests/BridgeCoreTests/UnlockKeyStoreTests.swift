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

  // p58 log fix: the start pass says created (fresh Keychain) vs loaded (kept key), same keyId on the second run.
  func testEnsurePublicReportingSaysCreatedThenLoaded() throws {
    let s = UnlockKeyStore(store: FakeKeychain())
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("u7-\(UUID().uuidString)/unlock-key.pub.json").path
    defer { try? FileManager.default.removeItem(atPath: (path as NSString).deletingLastPathComponent) }
    let first = try s.ensurePublicReporting(path: path)
    XCTAssertTrue(first.created)
    let second = try s.ensurePublicReporting(path: path)
    XCTAssertFalse(second.created)
    XCTAssertEqual(first.keyId, second.keyId)
  }

  // p58 U7 uninstall step: the keypair (Keychain item) and the public record go; the install key stays. Distinct from
  // the enrolment record (Node state file, untouched here) and pending state (Node memory).
  func testRemoveAllDeletesKeypairAndPublicRecordOnly() throws {
    let kc = FakeKeychain()
    kc.items[InstallKeyStore.service + "/" + InstallKeyStore.account] = Data(repeating: 1, count: 32)
    let s = UnlockKeyStore(store: kc)
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("u7-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let pub = dir.appendingPathComponent("unlock-key.pub.json").path
    let enrol = dir.appendingPathComponent("unlock-enrolments.json").path
    _ = try s.ensurePublic(path: pub)
    try Data("{\"v\":1,\"items\":[]}".utf8).write(to: URL(fileURLWithPath: enrol))
    let r = s.removeAll(pubPath: pub)
    XCTAssertEqual(r, UnlockKeyRemoval(keychain: .removed, publicRecord: .removed))
    XCTAssertTrue(r.ok)
    XCTAssertNil(try s.load())
    XCTAssertNil(kc.items[UnlockKeyStore.service + "/" + UnlockKeyStore.account])
    XCTAssertNotNil(kc.items[InstallKeyStore.service + "/" + InstallKeyStore.account], "install key untouched")
    XCTAssertFalse(FileManager.default.fileExists(atPath: pub))
    XCTAssertTrue(FileManager.default.fileExists(atPath: enrol), "enrolment record is not the keypair")
    XCTAssertEqual(r.json, "{\"keychain\":\"removed\",\"outcome\":\"removed\",\"publicRecord\":\"removed\"}")
    XCTAssertEqual(s.removeAll(pubPath: pub), r, "idempotent: absent counts as removed")
    XCTAssertTrue(try s.ensurePublicReporting(path: pub).created, "after uninstall a new install creates a new key")
  }

  func testRemoveAllReportsKeychainFailureNeverClaimsRemoved() {
    let r = UnlockKeyStore(store: DeleteFailsKeychain()).removeAll(pubPath: nil)
    XCTAssertEqual(r.keychain, .failed)
    XCTAssertFalse(r.ok)
    XCTAssertTrue(r.json.contains("\"outcome\":\"failed\""))
    XCTAssertEqual(UnlockKeyStore(store: FakeKeychain()).removeAll(pubPath: "relative/x.json").publicRecord, .failed)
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


/// p58 U7: a Keychain whose delete fails (e.g. ACL refused): removal must say failed.
final class DeleteFailsKeychain: KeychainStore {
  func read(service: String, account: String) throws -> Data? { nil }
  func write(service: String, account: String, data: Data) throws {}
  func delete(service: String, account: String) throws { throw BridgeError.io("keychain delete -25244") }
}
