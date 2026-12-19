import XCTest
import CryptoKit
@testable import ScreenStreamCore

/// p58 U9 (specs § 13.18-M, cases.md): helper-surface failure ids, one test per id, named `testFnn_...`.
/// test/p58-unlock-cases-guard.test.js fails when a listed id has no test here or in the Node files. A row the helper does
/// not meet yet is wrapped in XCTExpectFailure with the gap named (it turns red the day the gap closes: remove the wrapper).
/// Example values and made-up passwords only.
final class UnlockCasesTests: XCTestCase {
  final class Verifier: UnlockVerifier {
    var answer: UnlockVerifyResult = .ok
    var calls = 0
    func verify(user: String, password: [UInt8]) -> UnlockVerifyResult { calls += 1; return answer }
  }
  final class Target: UnlockTarget {
    var userOK = "example-user"
    var lockedSeq: [Bool?] = [true, true, false]
    var lockedCalls = 0
    var secureSeq: [Bool] = [true]
    var fieldCalls = 0
    func ready(user: String) -> Bool { user == userOK }
    func locked() -> Bool? { let i = min(lockedCalls, lockedSeq.count - 1); lockedCalls += 1; return lockedSeq[i] }
    func fieldReady() -> Bool { let i = min(fieldCalls, secureSeq.count - 1); fieldCalls += 1; return secureSeq[i] }
  }
  final class Poster: UnlockKeyPoster {
    var keys: [(UInt16, Bool)] = []
    var wakes = 0
    var wakeOK = true
    func wake() -> Bool { wakes += 1; return wakeOK }
    func clearField() {}
    func key(_ code: UInt16, shift: Bool) { keys.append((code, shift)) }
    func releaseModifiers() {}
  }
  func make() -> (UnlockRunner, Verifier, Target, Poster) {
    let v = Verifier(), t = Target(), p = Poster()
    return (UnlockRunner(verifier: v, target: t, poster: p, sleepMs: { _ in }), v, t, p)
  }
  func pw(_ s: String) -> [UInt8] { Array(s.utf8) }
  func nothingTyped(_ o: UnlockOutcome, _ p: Poster, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(o.charsPosted, 0, file: file, line: line); XCTAssertFalse(o.returnPosted, file: file, line: line)
    XCTAssertTrue(p.keys.isEmpty, "no key, no Return", file: file, line: line)
  }

  /// F03 not locked: refused, nothing verified, nothing typed, not charged.
  func testF03_notLockedNothingVerifiedNothingTyped() {
    let (r, v, t, p) = make()
    t.lockedSeq = [false]
    var b = pw("example-pass-1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "not_locked"); XCTAssertFalse(o.verified, "not charged")
    XCTAssertEqual(v.calls, 0); nothingTyped(o, p)
    XCTAssertTrue(b.allSatisfy { $0 == 0 })
  }

  /// F04 wake fails: wake_failed, nothing typed. GAP: the runner verifies with OpenDirectory BEFORE it wakes, so the outcome says
  /// verified=true and the Bridge charges it; cases.md says refunded (stopped before verification).
  func testF04_wakeFailedTypesNothingAndIsRefunded() {
    let (r, _, _, p) = make()
    p.wakeOK = false
    var b = pw("example-pass-1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "wake_failed"); nothingTyped(o, p)
    XCTAssertTrue(b.allSatisfy { $0 == 0 })
    XCTExpectFailure("gap F04: UnlockRunner.run verifies (verified=true) before the wake, so wake_failed is charged by the Bridge; cases.md wants refunded") {
      XCTAssertFalse(o.verified)
    }
  }

  /// F05 field never ready: after rewakeMax wakes field_not_ready, nothing typed, no Return (the Bridge refunds it).
  func testF05_fieldNotReadyTypesNothing() {
    let (r, _, t, p) = make()
    t.secureSeq = [false]
    var b = pw("example-pass-1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "field_not_ready")
    nothingTyped(o, p)
    XCTAssertEqual(p.wakes, UnlockTiming().rewakeMax, "re-woke up to rewakeMax, no more")
    XCTAssertTrue(UnlockResults.all.contains("field_not_ready"))
  }

  /// F07 typed, still locked: unknown, Return was posted, charged (verified), exactly one bounded reconcile.
  func testF07_typedStillLockedIsUnknownAfterOneBoundedReconcile() {
    let (r, _, t, p) = make()
    t.lockedSeq = [true]
    var b = pw("example-pass-1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "unknown"); XCTAssertTrue(o.verified, "charged when OD was reached"); XCTAssertTrue(o.returnPosted)
    XCTAssertEqual(p.keys.last?.0, UnlockKeyMap.returnKey)
    let tm = UnlockTiming()
    let bound = 1 + (tm.resultWaitMs / tm.pollMs + 1) + (tm.reconcileMs / tm.pollMs + 1)   // gate + first poll + one reconcile
    XCTAssertLessThanOrEqual(t.lockedCalls, bound, "no open-ended wait")
    XCTAssertEqual(p.keys.filter { $0.0 == UnlockKeyMap.returnKey }.count, 1, "Return posted once; no retry")
  }

  /// F12 untypable or too-short: 1..5 too_short, 6 and 64 ok, 65 and any byte outside 0x20..0x7E bad_chars; nothing verified, nothing typed.
  func testF12_badCharsAndTooShortBoundariesAndMap() {
    for n in 1...5 { XCTAssertEqual(UnlockPlan.validate(Array(repeating: 0x61, count: n)), "too_short", "n=\(n)") }
    XCTAssertNil(UnlockPlan.validate(Array(repeating: 0x61, count: 6)))
    XCTAssertNil(UnlockPlan.validate(Array(repeating: 0x61, count: 64)))
    XCTAssertEqual(UnlockPlan.validate(Array(repeating: 0x61, count: 65)), "bad_chars")
    for b in UInt8(0)...UInt8(255) {
      let r = UnlockPlan.validate(Array("abcde".utf8) + [b])
      if b >= 0x20 && b <= 0x7E { XCTAssertNil(r, "0x\(String(b, radix: 16)) typable") } else { XCTAssertEqual(r, "bad_chars", "0x\(String(b, radix: 16))") }
    }
    for bad in ["abcdeé", "abcde\u{1F600}", "abcde\t", "abcde\n"] {
      let (r, v, _, p) = make()
      var b = pw(bad)
      let o = r.run(user: "example-user", password: &b)
      XCTAssertEqual(o.result, "bad_chars"); XCTAssertFalse(o.verified); XCTAssertEqual(v.calls, 0); nothingTyped(o, p)
      XCTAssertTrue(b.allSatisfy { $0 == 0 })
    }
    var codes = Set<String>()
    for b in UInt8(0x20)...UInt8(0x7E) { let k = UnlockKeyMap.key(b)!; codes.insert("\(k.code)-\(k.shift)") }
    XCTAssertEqual(codes.count, 95, "every printable ASCII char maps to a distinct key+shift")
  }

  /// F15 expired or replayed: the ledger spends an id once and refuses an expired one; both map to challenge_invalid.
  func testF15_expiredOrReplayedChallengeInvalid() {
    XCTAssertEqual(UnlockWire.code(.expired), "challenge_invalid")
    XCTAssertEqual(UnlockWire.code(.replayed), "challenge_invalid")
    let ledger = UnlockNonceLedger()
    XCTAssertNil(ledger.consume(challengeId: "ch-1", expiresAtMs: 15000, nowMs: 1000))
    XCTAssertEqual(ledger.consume(challengeId: "ch-1", expiresAtMs: 15000, nowMs: 1001), .replayed)
    XCTAssertEqual(ledger.consume(challengeId: "ch-2", expiresAtMs: 15000, nowMs: 15000), .expired)
    XCTAssertTrue(UnlockResults.all.contains("challenge_invalid"))
  }

  /// F16 lid closed / display asleep: the § 13.2 target check fails closed on an asleep or unreadable display.
  func testF16_displayAsleepFailsTheTargetCheck() {
    let sess: [String: Any] = ["CGSSessionScreenIsLocked": true, "kCGSSessionOnConsoleKey": true, "kCGSSessionUserNameKey": "example-user"]
    let us = "com.apple.keylayout.US"
    XCTAssertTrue(UnlockTargetCheck.ready(session: sess, user: "example-user", displayAsleep: false, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: sess, user: "example-user", displayAsleep: true, inputSource: us, layout: us))
    XCTAssertFalse(UnlockTargetCheck.ready(session: sess, user: "example-user", displayAsleep: nil, inputSource: us, layout: us))
    XCTAssertTrue(UnlockResults.all.contains("display_off"))
    // The runner has no display_off path of its own: see test/p58-unlock-cases-run.test.js F16 (todo).
  }

  /// F17 other user at the window: the target check refuses; the runner types nothing. GAP: it answers field_not_ready, not wrong_user.
  func testF17_otherUserAtTheWindow() {
    let sess: [String: Any] = ["CGSSessionScreenIsLocked": true, "kCGSSessionOnConsoleKey": true, "kCGSSessionUserNameKey": "someone-else"]
    let us = "com.apple.keylayout.US"
    XCTAssertFalse(UnlockTargetCheck.ready(session: sess, user: "example-user", displayAsleep: false, inputSource: us, layout: us))
    let (r, _, _, p) = make()
    var b = pw("example-pass-1")
    let o = r.run(user: "someone-else", password: &b)
    nothingTyped(o, p)
    XCTExpectFailure("gap F17: UnlockRunner answers field_not_ready for a wrong console user; cases.md wants wrong_user, refunded before verification") {
      XCTAssertEqual(o.result, "wrong_user")
      XCTAssertFalse(o.verified)
    }
  }

  /// F20 verification service unavailable: verify_unavailable, not charged, nothing typed, buffer zeroed.
  func testF20_verifyUnavailableIsRefundedAndTypesNothing() {
    let (r, v, _, p) = make()
    v.answer = .unavailable
    var b = pw("example-pass-1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "verify_unavailable"); XCTAssertFalse(o.verified); XCTAssertEqual(v.calls, 1); nothingTyped(o, p)
    XCTAssertTrue(b.allSatisfy { $0 == 0 })
    var s = pw("example-pass-1")
    let so = UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: "com.apple.keylayout.US", password: &s)
    XCTAssertEqual(so.result, "verify_unavailable"); XCTAssertFalse(so.verified); XCTAssertTrue(s.allSatisfy { $0 == 0 })
  }

  /// F23 unsupported macOS (13): nothing is opened, the challenge is not spent, code unsupported_mac_os.
  func testF23_unsupportedMacOSOpensNothing() {
    let key = Curve25519.KeyAgreement.PrivateKey()
    let kid = UnlockKeyId.of(publicKeyRaw: key.publicKey.rawRepresentation)
    let ctx = UnlockContext(machineId: "example-mac-1", deviceId: "example-ipad-1", op: "unlock", credentialVersion: 1, keyId: kid, challengeId: "ch-f23", nonce: Array(0..<16))
    let ledger = UnlockNonceLedger()
    for major in [12, 13] {
      let os = OperatingSystemVersion(majorVersion: major, minorVersion: 6, patchVersion: 0)
      XCTAssertFalse(UnlockOpen.hpkeAvailable(os))
      let res = UnlockOpen.open(envelopeB64: "AAAA", context: ctx, expectedKeyId: kid, privateKey: key, ledger: ledger, expiresAtMs: 15000, nowMs: 1000, os: os)
      XCTAssertEqual(res, .failure(.unsupportedMacOS))
    }
    XCTAssertEqual(UnlockWire.code(.unsupportedMacOS), "unsupported_mac_os")
    XCTAssertNil(ledger.consume(challengeId: "ch-f23", expiresAtMs: 15000, nowMs: 1000), "challenge untouched")
  }

  /// F28 key gone / keyId not the one sealed to / does not open: key_changed, refused before verification (verified false).
  func testF28_keyChangedMapsAndRefusesBeforeOpen() {
    XCTAssertEqual(UnlockWire.code(.keyIdMismatch), "key_changed")
    XCTAssertEqual(UnlockWire.code(.openFailed), "key_changed")
    let key = Curve25519.KeyAgreement.PrivateKey(), other = Curve25519.KeyAgreement.PrivateKey()
    let kid = UnlockKeyId.of(publicKeyRaw: key.publicKey.rawRepresentation)
    let ctx = UnlockContext(machineId: "example-mac-1", deviceId: "example-ipad-1", op: "unlock", credentialVersion: 1, keyId: kid, challengeId: "ch-f28", nonce: Array(0..<16))
    let os = OperatingSystemVersion(majorVersion: 14, minorVersion: 0, patchVersion: 0)
    // the helper's key is not the one the challenge named
    XCTAssertEqual(UnlockOpen.open(envelopeB64: "AAAA", context: ctx, expectedKeyId: kid, privateKey: other, ledger: UnlockNonceLedger(), expiresAtMs: 15000, nowMs: 1000, os: os), .failure(.keyIdMismatch))
    let o = UnlockOutcome.refused(UnlockWire.code(.keyIdMismatch))
    XCTAssertEqual(o.result, "key_changed"); XCTAssertFalse(o.verified); XCTAssertEqual(o.charsPosted, 0); XCTAssertFalse(o.returnPosted)
    XCTAssertTrue(UnlockResults.all.contains("key_changed"))
  }

  /// F34 input source not supported (or unreadable) at setup: layout_unsupported before OpenDirectory, not charged, no layout returned.
  func testF34_unsupportedInputSourceRefusedBeforeVerify() {
    for src in ["com.apple.keylayout.Dvorak", "com.apple.keylayout.German", "", nil] as [String?] {
      let v = Verifier()
      var b = pw("example-pass-1")
      let o = UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: src, password: &b)
      XCTAssertEqual(o.result, "layout_unsupported", String(describing: src)); XCTAssertFalse(o.verified)
      XCTAssertEqual(v.calls, 0, "OpenDirectory never reached"); XCTAssertNil(o.layout)
      XCTAssertTrue(b.allSatisfy { $0 == 0 })
    }
    for src in UnlockKeyMap.inputSources {
      var b = pw("example-pass-1")
      let o = UnlockRunner.verifyOnly(verifier: Verifier(), user: "example-user", inputSource: src, password: &b)
      XCTAssertEqual(o.result, "verified"); XCTAssertEqual(o.layout, src); XCTAssertTrue(o.verified)
    }
  }
}
