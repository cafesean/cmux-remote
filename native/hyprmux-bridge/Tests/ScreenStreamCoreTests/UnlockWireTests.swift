import XCTest
@testable import ScreenStreamCore

/// p58 U6c: the helper parse of the literal stdin lines lib/screen-stream.js writes (test/fixtures/
/// p58-u6-helper-stdin.json, asserted byte-equal to the live relay by test/p58-u6-unlock-ascii.test.js), the result
/// meta shape the Bridge reads, the § 13.2 target check, and the shared ASCII map (config/unlock-ascii.json).
final class UnlockWireTests: XCTestCase {
  static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  func json(_ rel: String) throws -> [String: Any] {
    let d = try Data(contentsOf: Self.root.appendingPathComponent(rel))
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }
  func fixture() throws -> [String: Any] { try json("test/fixtures/p58-u6-helper-stdin.json") }

  func testBridgeOpenLineParsesToUnlockItem() throws {
    let line = try XCTUnwrap(try fixture()["open"] as? String)
    XCTAssertEqual(UnlockWire.classify(line), .open(opId: "op-1"))
    let it = try XCTUnwrap(UnlockWire.parseOpen(line))
    let raw = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    XCTAssertEqual(it.opId, "op-1"); XCTAssertEqual(it.unlockOp, "unlock"); XCTAssertEqual(it.accountId, "example-user")
    XCTAssertEqual(it.layout, "com.apple.keylayout.US"); XCTAssertEqual(it.layout, raw["layout"] as? String)
    XCTAssertEqual(it.envelope, raw["envelope"] as? String)
    XCTAssertEqual(it.expiresAtMs, (raw["expiresAtMs"] as! NSNumber).doubleValue)
    XCTAssertEqual(it.context.machineId, "example-mac-1"); XCTAssertEqual(it.context.deviceId, "example-ipad-1")
    XCTAssertEqual(it.context.op, "unlock"); XCTAssertEqual(it.context.credentialVersion, 1)
    XCTAssertEqual(it.context.keyId, raw["keyId"] as? String); XCTAssertEqual(it.context.challengeId, raw["challengeId"] as? String)
    XCTAssertEqual(it.context.nonce, [UInt8](Data(base64Encoded: raw["nonce"] as! String)!))
    XCTAssertNotNil(it.context.encoded())
    // fixed description: no field, no envelope in any interpolation
    XCTAssertEqual("\(it)", "UnlockItem"); XCTAssertEqual(String(reflecting: it), "UnlockItem")
    // never a ControlOp / InputItem
    XCTAssertNil(ControlOp.parse(line))
  }

  func testCancelLineAndMalformedLinesRefusedWithoutEcho() throws {
    let f = try fixture()
    XCTAssertEqual(UnlockWire.classify(try XCTUnwrap(f["cancel"] as? String)), .cancel(opId: "op-1"))
    let bad = try XCTUnwrap(f["malformed"] as? [String])
    XCTAssertEqual(UnlockWire.classify(bad[0]), .malformed(opId: "op-9"))   // envelope not a string
    XCTAssertEqual(UnlockWire.classify(bad[1]), .malformed(opId: "op-9"))   // unknown unlockOp
    XCTAssertEqual(UnlockWire.classify(bad[2]), .malformed(opId: nil))      // cancel without opId
    XCTAssertNil(UnlockWire.classify(bad[3]))                                // not JSON: not an unlock line at all
    for l in bad { XCTAssertNil(UnlockWire.parseOpen(l)) }
    // the refusal body carries only fixed fields: no input text comes back
    let body = UnlockWire.result(opId: "op-9", .refused("bad_request"))
    let s = String(data: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), encoding: .utf8)!
    XCTAssertEqual(s, #"{"charsPosted":0,"kind":"unlock_result","opId":"op-9","result":"bad_request","returnPosted":false,"verified":false}"#)
    for l in bad { XCTAssertFalse(s.contains("example-secret-text") || s.contains("format_disk") || s.contains(l)) }
    // non-unlock control ops fall through
    XCTAssertNil(UnlockWire.classify(#"{"op":"input","gen":1,"epoch":1,"items":[]}"#))
  }

  func testResultMetaIsWhatTheBridgeReads() {
    let m = UnlockWire.result(opId: "op-1", UnlockOutcome(result: "ok", verified: true, charsPosted: 8, returnPosted: true))
    XCTAssertEqual(m["kind"] as? String, "unlock_result"); XCTAssertEqual(m["opId"] as? String, "op-1")
    XCTAssertEqual(m["result"] as? String, "ok"); XCTAssertEqual(m["verified"] as? Bool, true)
    XCTAssertEqual(m["charsPosted"] as? Int, 8); XCTAssertEqual(m["returnPosted"] as? Bool, true)
    XCTAssertEqual(UnlockWire.code(.openFailed), "key_changed"); XCTAssertEqual(UnlockWire.code(.malformed), "bad_request")
    XCTAssertEqual(UnlockWire.code(.expired), "challenge_invalid"); XCTAssertEqual(UnlockWire.code(.replayed), "challenge_invalid")
    XCTAssertEqual(UnlockWire.code(.keyIdMismatch), "key_changed")
  }

  func testTargetCheckFailsClosed() {
    let ok: [String: Any] = ["CGSSessionScreenIsLocked": true, "kCGSSessionOnConsoleKey": true, "kCGSSessionUserNameKey": "example-user"]
    let us = "com.apple.keylayout.US"
    XCTAssertTrue(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: nil, user: "example-user", displayAsleep: false, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "other-user", displayAsleep: false, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: true, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: nil, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: "com.apple.keylayout.German", layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: nil, layout: us))
    var unlocked = ok; unlocked["CGSSessionScreenIsLocked"] = nil
    XCTAssertFalse(UnlockTargetCheck.ready(session: unlocked, user: "example-user", displayAsleep: false, inputSource: us, layout: us))
    var off = ok; off["kCGSSessionOnConsoleKey"] = false
    XCTAssertFalse(UnlockTargetCheck.ready(session: off, user: "example-user", displayAsleep: false, inputSource: us, layout: us))
    XCTAssertEqual(UnlockTargetCheck.locked(session: ok), true)
    XCTAssertEqual(UnlockTargetCheck.locked(session: unlocked), false)
    XCTAssertNil(UnlockTargetCheck.locked(session: nil))
  }

  final class V: UnlockVerifier {
    var answer: UnlockVerifyResult = .ok
    func verify(user: String, password: [UInt8]) -> UnlockVerifyResult { answer }
  }
  func testSetupVerifyOnlyVerifiesAndZeroes() {
    let v = V(), us = "com.apple.keylayout.US"
    var p = Array("example-pass-1".utf8)
    XCTAssertEqual(UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: us, password: &p),
                   UnlockOutcome(result: "verified", verified: true, charsPosted: 0, returnPosted: false, layout: us))
    XCTAssertTrue(p.allSatisfy { $0 == 0 })
    v.answer = .unavailable; var q = Array("example-pass-1".utf8)
    XCTAssertEqual(UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: us, password: &q).verified, false)
    var short = Array("abc".utf8)
    XCTAssertEqual(UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: us, password: &short).result, "too_short")
    XCTAssertTrue(short.allSatisfy { $0 == 0 })
  }

  /// One shared map: config/unlock-ascii.json == UnlockKeyMap (key names resolved through KeyTable.keycodes).
  func testAsciiMapParityWithSharedJson() throws {
    let j = try json("config/unlock-ascii.json")
    XCTAssertEqual(Set(try XCTUnwrap(j["inputSources"] as? [String])), UnlockKeyMap.inputSources)
    let chars = try XCTUnwrap(j["chars"] as? [[String: Any]])
    XCTAssertEqual(chars.map { ($0["byte"] as! NSNumber).intValue }, Array(0x20...0x7E))
    for c in chars {
      let b = UInt8((c["byte"] as! NSNumber).intValue)
      let code = try XCTUnwrap(KeyTable.keycodes[c["key"] as! String], "\(b)")
      let shift = (c["mods"] as! [String]) == ["shift"]
      XCTAssertTrue((c["mods"] as! [String]).isEmpty || shift, "\(b)")
      let k = try XCTUnwrap(UnlockKeyMap.key(b), "\(b)")
      XCTAssertEqual(k.code, code, "\(b)"); XCTAssertEqual(k.shift, shift, "\(b)")
    }
    for b in [UInt8](0...0x1F) + [0x7F, 0x80, 0xFF] { XCTAssertNil(UnlockKeyMap.key(b)) }
  }

  /// RD-LOCKWAKE: `lockUiLive` (set by the Bridge after lockWake, never forwarded from the server) parses for unlock
  /// only; absent or non-bool = false; setup_verify never carries it.
  func testLockUiLiveFlag() throws {
    let line = try XCTUnwrap(try fixture()["open"] as? String)
    XCTAssertEqual(try XCTUnwrap(UnlockWire.parseOpen(line)).lockUiLive, false, "the literal relay frame has no flag")
    var o = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    o["lockUiLive"] = true
    let on = String(decoding: try JSONSerialization.data(withJSONObject: o), as: UTF8.self)
    XCTAssertEqual(try XCTUnwrap(UnlockWire.parseOpen(on)).lockUiLive, true)
    o["lockUiLive"] = "true"
    let str = String(decoding: try JSONSerialization.data(withJSONObject: o), as: UTF8.self)
    XCTAssertEqual(try XCTUnwrap(UnlockWire.parseOpen(str)).lockUiLive, false)
  }

  /// Ruling 1: unlock needs the enrolled layout; live source must equal it; setup refuses a layout the map lacks.
  func testEnrolledLayoutIsRequiredAndCompared() throws {
    let line = try XCTUnwrap(try fixture()["open"] as? String)
    var o = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    o.removeValue(forKey: "layout")
    let noLayout = String(decoding: try JSONSerialization.data(withJSONObject: o), as: UTF8.self)
    XCTAssertNil(UnlockWire.parseOpen(noLayout), "unlock without the enrolled layout fails closed")
    XCTAssertEqual(UnlockWire.classify(noLayout), .malformed(opId: "op-1"))
    let ok: [String: Any] = ["CGSSessionScreenIsLocked": true, "kCGSSessionOnConsoleKey": true, "kCGSSessionUserNameKey": "example-user"]
    let us = "com.apple.keylayout.US", abc = "com.apple.keylayout.ABC"
    XCTAssertTrue(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: abc, layout: abc))
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: abc, layout: us),
                   "a different (even supported) live source than the enrolled one = target changed")
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: us, layout: nil))
    let fr = "com.apple.keylayout.French"
    XCTAssertFalse(UnlockTargetCheck.ready(session: ok, user: "example-user", displayAsleep: false, inputSource: fr, layout: fr),
                   "an enrolled layout the map does not support never passes")
    let v = V(); var p = Array("example-pass-1".utf8)
    let out = UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: fr, password: &p)
    XCTAssertEqual(out, UnlockOutcome(result: "layout_unsupported", verified: false, charsPosted: 0, returnPosted: false))
    XCTAssertTrue(p.allSatisfy { $0 == 0 })
    var q = Array("example-pass-1".utf8)
    XCTAssertEqual(UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: nil, password: &q).result, "layout_unsupported")
    let meta = UnlockWire.result(opId: "op-1", UnlockOutcome(result: "verified", verified: true, charsPosted: 0, returnPosted: false, layout: us))
    XCTAssertEqual(meta["layout"] as? String, us)
  }

  /// Ruling 2: the Swift result union equals config/unlock-results.json, and every UnlockOpen failure maps into it.
  func testResultUnionEqualsSharedJson() throws {
    let j = try json("config/unlock-results.json")
    let codes = try XCTUnwrap(j["results"] as? [[String: Any]]).compactMap { $0["code"] as? String }
    XCTAssertEqual(codes.count, Set(codes).count, "no duplicate codes")
    XCTAssertEqual(Set(codes), UnlockResults.all)
    let errs: [UnlockOpenError] = [.unsupportedMacOS, .badContext, .malformed, .keyIdMismatch, .expired, .replayed, .openFailed, .badPlaintext]
    for e in errs { XCTAssertTrue(UnlockResults.all.contains(UnlockWire.code(e)), "\(e)") }
  }
}
