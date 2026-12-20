import XCTest
@testable import ScreenStreamCore

// p58 U6 helper unlock run with fakes (specs §§ 13.2, 13.7b, 13.18-B/G; cases.md F03 F05 F06 F08 F12 F20).
final class UnlockRunTests: XCTestCase {
  final class Verifier: UnlockVerifier {
    var answer: UnlockVerifyResult = .ok
    var calls = 0
    var typedBeforeVerify = -1
    weak var poster: Poster?
    func verify(user: String, password: [UInt8]) -> UnlockVerifyResult {
      calls += 1; typedBeforeVerify = poster?.keys.count ?? 0; return answer
    }
  }
  final class Target: UnlockTarget {
    var readyChecks = 0
    var failAfterChecks = Int.max     // ready() turns false from this check on
    var lockedSeq: [Bool?] = [true]   // locked() answers, last one repeats
    var lockedCalls = 0
    func ready(user: String) -> Bool { readyChecks += 1; return user == "example-user" && readyChecks < failAfterChecks }
    func locked() -> Bool? { let i = min(lockedCalls, lockedSeq.count - 1); lockedCalls += 1; return lockedSeq[i] }
    var secureSeq: [Bool] = [true]    // fieldReady() answers (ruling 6), last one repeats
    var fieldCalls = 0
    func fieldReady() -> Bool { let i = min(fieldCalls, secureSeq.count - 1); fieldCalls += 1; return secureSeq[i] }
    var console: String? = nil        // consoleUser() (F17); nil = unreadable
    func consoleUser() -> String? { console }
  }
  final class Poster: UnlockKeyPoster {
    var keys: [(UInt16, Bool)] = []
    var released = 0, cleared = 0
    var wakeOK = true
    var wakes = 0
    var wakeHook: (() -> Bool)?
    var onKey: (() -> Void)?
    func wake() -> Bool { wakes += 1; if let h = wakeHook { return h() }; return wakeOK }
    func clearField() { cleared += 1 }
    func key(_ code: UInt16, shift: Bool) { keys.append((code, shift)); onKey?() }
    func releaseModifiers() { released += 1 }
  }

  func make() -> (UnlockRunner, Verifier, Target, Poster) {
    let v = Verifier(), t = Target(), p = Poster()
    v.poster = p
    t.lockedSeq = [true, true, false]
    return (UnlockRunner(verifier: v, target: t, poster: p, sleepMs: { _ in }), v, t, p)
  }
  func pw(_ s: String) -> [UInt8] { Array(s.utf8) }

  func testOkTypesEachCharThenReturnAndZeroes() {
    let (r, v, _, p) = make()
    var b = pw("Ex4mple!")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "ok")
    XCTAssertTrue(o.verified)
    XCTAssertEqual(o.charsPosted, 8)
    XCTAssertTrue(o.returnPosted)
    XCTAssertEqual(v.typedBeforeVerify, 0, "OpenDirectory verify runs before any key")
    XCTAssertEqual(p.keys.count, 9)
    XCTAssertEqual(p.keys.last!.0, UnlockKeyMap.returnKey)
    XCTAssertEqual(p.cleared, 1)
    XCTAssertTrue(b.allSatisfy { $0 == 0 }, "password bytes zeroed")
  }

  func testRejectedAndRestrictedTypeNothing() {
    for (ans, want) in [(UnlockVerifyResult.rejected, "rejected"), (.restricted, "restricted")] {
      let (r, v, _, p) = make()
      v.answer = ans
      var b = pw("example1")
      let o = r.run(user: "example-user", password: &b)
      XCTAssertEqual(o.result, want); XCTAssertTrue(o.verified)
      XCTAssertEqual(p.keys.count, 0)
      XCTAssertTrue(b.allSatisfy { $0 == 0 })
    }
  }

  func testVerifyUnavailableIsNotCharged() {
    let (r, v, _, p) = make()
    v.answer = .unavailable
    var b = pw("example1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "verify_unavailable"); XCTAssertFalse(o.verified); XCTAssertEqual(p.keys.count, 0)
  }

  func testNotLockedNothingVerifiedNothingTyped() {
    let (r, v, t, p) = make()
    t.lockedSeq = [false]
    var b = pw("example1")
    XCTAssertEqual(r.run(user: "example-user", password: &b).result, "not_locked")
    XCTAssertEqual(v.calls, 0); XCTAssertEqual(p.keys.count, 0)
  }

  /// N = 1: the target changes after key k; at most one key reaches the new target, no Return.
  func testTargetChangeAfterKeyKPostsAtMostOneMore() {
    for k in 0..<8 {
      let (r, _, t, p) = make()
      var changedAt: Int? = nil
      // check #1 is the field-ready check, check #(i+2) precedes key i. Fail the check before key k+1.
      t.failAfterChecks = k + 3
      p.onKey = { if p.keys.count == k + 1 && changedAt == nil { changedAt = p.keys.count } }
      var b = pw("Example1")
      let o = r.run(user: "example-user", password: &b)
      XCTAssertEqual(o.result, "target_changed")
      XCTAssertFalse(o.returnPosted)
      XCTAssertFalse(p.keys.contains { $0.0 == UnlockKeyMap.returnKey && !$0.1 })
      XCTAssertLessThanOrEqual(p.keys.count - (changedAt ?? p.keys.count), 1, "k=\(k)")
      XCTAssertEqual(o.charsPosted, k + 1)
      XCTAssertGreaterThanOrEqual(p.released, 1, "modifiers released on stop")
      XCTAssertTrue(b.allSatisfy { $0 == 0 })
    }
  }

  func testFieldNotReadyAndWakeFailed() {
    var (r, _, t, p) = make()
    t.failAfterChecks = 1
    var b = pw("example1")
    XCTAssertEqual(r.run(user: "example-user", password: &b).result, "field_not_ready")
    XCTAssertEqual(p.keys.count, 0)
    (r, _, _, p) = make()
    p.wakeOK = false
    b = pw("example1")
    XCTAssertEqual(r.run(user: "example-user", password: &b).result, "wake_failed")
  }

  func testWrongUserIsTargetFailure() {
    // console user unreadable: a failed target check is field_not_ready
    let (r, _, _, p) = make()
    var b = pw("example1")
    XCTAssertEqual(r.run(user: "someone-else", password: &b).result, "field_not_ready")
    XCTAssertEqual(p.keys.count, 0)
    // U9b F17: another user on the console = wrong_user, before OpenDirectory (not charged)
    let (r2, v2, t2, p2) = make()
    t2.console = "example-user"
    var b2 = pw("example1")
    let o = r2.run(user: "someone-else", password: &b2)
    XCTAssertEqual(o.result, "wrong_user"); XCTAssertFalse(o.verified); XCTAssertEqual(v2.calls, 0); XCTAssertEqual(p2.keys.count, 0)
  }

  func testStillLockedAfterReturnIsUnknown() {
    let (r, _, t, _) = make()
    t.lockedSeq = [true]
    var b = pw("example1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "unknown"); XCTAssertTrue(o.returnPosted)
  }

  func testCancelMidBurstAndTooLate() {
    let (r, _, _, p) = make()
    p.onKey = { if p.keys.count == 2 { _ = r.cancel() } }
    var b = pw("example1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "cancelled"); XCTAssertEqual(o.charsPosted, 2); XCTAssertFalse(o.returnPosted)
    let (r2, _, _, p2) = make()
    var late = ""
    p2.onKey = { if p2.keys.last?.0 == UnlockKeyMap.returnKey { late = r2.cancel() } }
    var b2 = pw("example1")
    XCTAssertEqual(r2.run(user: "example-user", password: &b2).result, "ok")
    XCTAssertEqual(late, "too_late")
  }

  /// Ruling 3 (§ 13.18-B/G): cancel after typing started releases modifiers and empties the field (clearField =
  /// delete x clearDeletes) ONLY while the target check passes; on a failed check zero deletes, no Return.
  func testCancelAfterTypingClearsOnlyWhenTargetHolds() {
    let (r, _, t, p) = make()
    p.onKey = { if p.keys.count == 3 { _ = r.cancel() } }
    var b = pw("example1")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "cancelled"); XCTAssertEqual(o.charsPosted, 3); XCTAssertFalse(o.returnPosted)
    XCTAssertEqual(p.released, 1, "modifiers released on cancel")
    XCTAssertEqual(p.cleared, 2, "field preparation + one abort clear")
    XCTAssertFalse(p.keys.contains { $0.0 == UnlockKeyMap.returnKey })
    XCTAssertGreaterThan(t.readyChecks, 3, "the abort clear ran only after a passing check")
    XCTAssertTrue(b.allSatisfy { $0 == 0 })

    // Same cancel, but the target check fails at the abort: modifiers released, zero further clears or keys.
    let (r2, _, t2, p2) = make()
    p2.onKey = { if p2.keys.count == 3 { _ = r2.cancel(); t2.failAfterChecks = t2.readyChecks + 1 } }
    var b2 = pw("example1")
    let o2 = r2.run(user: "example-user", password: &b2)
    XCTAssertEqual(o2.result, "cancelled"); XCTAssertEqual(o2.charsPosted, 3)
    XCTAssertEqual(p2.released, 1)
    XCTAssertEqual(p2.cleared, 1, "only the field preparation; no deletes to an unverified target")
    XCTAssertEqual(p2.keys.count, 3)

    // target_changed mid-burst: zero deletes after the stop (only the preparation clear), no Return.
    let (r3, _, t3, p3) = make()
    t3.failAfterChecks = 4
    var b3 = pw("example1")
    let o3 = r3.run(user: "example-user", password: &b3)
    XCTAssertEqual(o3.result, "target_changed")
    XCTAssertEqual(p3.cleared, 1); XCTAssertEqual(p3.released, 1)
    XCTAssertFalse(p3.keys.contains { $0.0 == UnlockKeyMap.returnKey })
  }

  /// The live clear posts exactly clearDeletes `delete` keys and never Return.
  func testClearKeysIsDeleteTimesClearDeletes() {
    var timing = UnlockTiming()
    let keys = UnlockRunner.clearKeys(timing)
    XCTAssertEqual(keys.count, timing.clearDeletes)
    XCTAssertEqual(Set(keys), [KeyTable.keycodes["delete"]!])
    XCTAssertFalse(keys.contains(UnlockKeyMap.returnKey))
    timing.clearDeletes = 0
    XCTAssertEqual(UnlockRunner.clearKeys(timing), [])
  }

  func testValidationBoundariesAndMap() {
    XCTAssertEqual(UnlockPlan.validate(pw("abcde")), "too_short")
    XCTAssertNil(UnlockPlan.validate(pw("abcdef")))
    XCTAssertNil(UnlockPlan.validate(Array(repeating: 0x61, count: 64)))
    XCTAssertEqual(UnlockPlan.validate(Array(repeating: 0x61, count: 65)), "bad_chars")
    XCTAssertEqual(UnlockPlan.validate(pw("abcdef\t")), "bad_chars")
    XCTAssertEqual(UnlockPlan.validate(Array("abcdeé".utf8)), "bad_chars")
    var codes = Set<String>()
    for b in UInt8(0x20)...UInt8(0x7E) {
      guard let k = UnlockKeyMap.key(b) else { return XCTFail("unmapped \(b)") }
      codes.insert("\(k.code)-\(k.shift)")
    }
    XCTAssertEqual(codes.count, 95, "every printable ASCII char maps to a distinct key+shift")
    XCTAssertEqual(UnlockKeyMap.key(0x41)!.shift, true)
    XCTAssertEqual(UnlockKeyMap.key(0x61)!.shift, false)
    XCTAssertNil(UnlockKeyMap.key(0x7F)); XCTAssertNil(UnlockKeyMap.key(0x1F))
  }

  /// p58 U8 (§ 13.6): the plaintext buffer is zero after EVERY exit of run() and verifyOnly(): success, every error
  /// and the cancel path. One table, one assertion per path; `S3ntinel-p58-XYZ` is the U8 example sentinel.
  func testU8BufferZeroedOnEveryExitPath() {
    typealias Setup = (UnlockRunner, Verifier, Target, Poster) -> Void
    let paths: [(String, String, Setup)] = [
      ("ok", "ok", { _, _, _, _ in }),
      ("rejected", "rejected", { _, v, _, _ in v.answer = .rejected }),
      ("restricted", "restricted", { _, v, _, _ in v.answer = .restricted }),
      ("verify_unavailable", "verify_unavailable", { _, v, _, _ in v.answer = .unavailable }),
      ("not_locked", "not_locked", { _, _, t, _ in t.lockedSeq = [false] }),
      ("wake_failed", "wake_failed", { _, _, _, p in p.wakeOK = false }),
      ("cancel", "cancelled", { r, _, _, p in p.onKey = { if p.keys.count == 2 { _ = r.cancel() } } }),
      ("target_changed", "target_changed", { _, _, t, _ in t.failAfterChecks = 4 }),
    ]
    for (name, want, setup) in paths {
      let (r, v, t, p) = make()
      setup(r, v, t, p)
      var b = pw("S3ntinel-p58-XYZ")
      let o = r.run(user: "example-user", password: &b)
      if name != "target_changed" { XCTAssertEqual(o.result, want, name) }
      XCTAssertEqual(b.count, 16, name)
      XCTAssertTrue(b.allSatisfy { $0 == 0 }, "buffer zeroed on the \(name) path")
    }
    var bad = pw("S3n\u{7f}tinel-p58")   // bad_chars: refused by validate before any verify
    _ = make().0.run(user: "example-user", password: &bad)
    XCTAssertTrue(bad.allSatisfy { $0 == 0 }, "buffer zeroed on the bad_chars path")
    for (ans, src) in [(UnlockVerifyResult.ok, "com.apple.keylayout.US"), (.rejected, "com.apple.keylayout.US"), (.ok, "example.unsupported")] {
      let v = Verifier(); v.answer = ans
      var b = pw("S3ntinel-p58-XYZ")
      _ = UnlockRunner.verifyOnly(verifier: v, user: "example-user", inputSource: src, password: &b)
      XCTAssertTrue(b.allSatisfy { $0 == 0 }, "verifyOnly zeroed (\(ans), \(src))")
    }
  }

  func testBadCharsZeroedAndNothingVerified() {
    let (r, v, _, _) = make()
    var b = pw("abc")
    XCTAssertEqual(r.run(user: "example-user", password: &b).result, "too_short")
    XCTAssertEqual(v.calls, 0)
    XCTAssertTrue(b.allSatisfy { $0 == 0 })
  }

  #if canImport(OpenDirectory)
  func testODErrorClassification() {
    XCTAssertEqual(ODUnlockVerifier.classify(code: 5000), .rejected)
    XCTAssertEqual(ODUnlockVerifier.classify(code: 5301), .restricted)
    XCTAssertEqual(ODUnlockVerifier.classify(code: 2000), .unavailable)
  }
  #endif

  // Ruling 6 (U6e): field-ready = secure input ON and locked, after the field prep and before the first key.
  func testRuling6SecureInputOffTypesNothingFieldNotReady() {
    let (r, v, t, p) = make()
    t.secureSeq = [false]
    var b = pw("Ex4mple!")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "field_not_ready")
    XCTAssertEqual(v.calls, 1)
    XCTAssertEqual(o.charsPosted, 0)
    XCTAssertFalse(o.returnPosted)
    XCTAssertTrue(p.keys.isEmpty, "no key posted, no Return")
    XCTAssertEqual(p.cleared, UnlockTiming().rewakeMax, "field prep once per wake")
    XCTAssertEqual(p.wakes, UnlockTiming().rewakeMax, "re-woke up to rewakeMax, no more")
    XCTAssertEqual(p.released, 1)
    XCTAssertEqual(t.fieldCalls, UnlockTiming().rewakeMax, "one check per wake")
    XCTAssertTrue(b.allSatisfy { $0 == 0 })
  }

  func testRuling6SecureInputComesOnWithinWakeMsThenTypes() {
    let (r, _, t, p) = make()
    t.secureSeq = [false, false, true]   // not ready for 2 tries, ready on the 3rd
    var b = pw("Ex4mple!")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "ok")
    XCTAssertEqual(p.wakes, 3, "wake, re-wake, re-wake")
    XCTAssertEqual(p.cleared, 3, "field prep re-run after each wake")
    XCTAssertEqual(p.keys.count, 9)
  }

  /// p58-u6f: never ready = field_not_ready after rewakeMax wakes; the only key traffic is the prep, never a password key.
  func testRewakeNeverReadyPostsNoPasswordKeys() {
    let (r, _, t, p) = make()
    t.secureSeq = [false]
    p.onKey = { XCTFail("no key may be posted by the fake poster (clearField is a counter here)") }
    var b = pw("Ex4mple!")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "field_not_ready")
    XCTAssertEqual(p.wakes, 4)
    XCTAssertEqual(o.charsPosted, 0)
    XCTAssertFalse(o.returnPosted)
    XCTAssertTrue(p.keys.isEmpty)
  }

  /// A re-wake that finds the lock UI gone (ready false) or the wake failing stops with nothing typed.
  func testRewakeStopsWhenTargetLostOrWakeFails() {
    do {
      let (r, _, t, p) = make()
      t.secureSeq = [false]; t.failAfterChecks = 2   // first ready() ok, second (after re-wake) fails
      var b = pw("Ex4mple!")
      let o = r.run(user: "example-user", password: &b)
      XCTAssertEqual(o.result, "field_not_ready"); XCTAssertEqual(p.wakes, 2); XCTAssertTrue(p.keys.isEmpty)
    }
    do {
      let (r, _, t, p) = make()
      t.secureSeq = [false]
      p.onKey = nil
      var b = pw("Ex4mple!")
      p.wakeOK = true
      var n = 0
      p.wakeHook = { n += 1; return n < 2 }   // second wake fails
      let o = r.run(user: "example-user", password: &b)
      XCTAssertEqual(o.result, "wake_failed"); XCTAssertEqual(p.wakes, 2); XCTAssertTrue(p.keys.isEmpty)
    }
  }

  func testRuling6SecureInputLostMidTypingStops() {
    let (r, _, t, p) = make()
    t.secureSeq = [true, true, false]   // first wait ok, key 2 recheck ok, key 3 recheck waits wakeMs then fails
    var b = pw("Ex4mple!")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "target_changed")
    XCTAssertEqual(o.charsPosted, 2)
    XCTAssertFalse(o.returnPosted)
    XCTAssertFalse(p.keys.contains { $0.0 == UnlockKeyMap.returnKey })
  }

  func testRuling6SecureInputBlipMidTypingWaitsThenContinues() {
    let (r, _, t, p) = make()
    t.secureSeq = [true, true, false, false, true]
    var b = pw("Ex4mple!")
    let o = r.run(user: "example-user", password: &b)
    XCTAssertEqual(o.result, "ok")
    XCTAssertEqual(p.keys.count, 9)
  }

  func testRuling6SecureInputFromConsoleUsers() {
    XCTAssertNil(UnlockTargetCheck.secureInputOn(consoleUsers: nil))
    XCTAssertEqual(UnlockTargetCheck.secureInputOn(consoleUsers: [["kCGSSessionUserNameKey": "example-user"]]), false)
    XCTAssertEqual(UnlockTargetCheck.secureInputOn(consoleUsers: [["kCGSSessionSecureInputPID": NSNumber(value: 432)]]), true)
    XCTAssertEqual(UnlockTargetCheck.secureInputOn(consoleUsers: [["kCGSSessionSecureInputPID": NSNumber(value: 0)]]), false)
  }

  func testRuling6FieldReadyPure() {
    XCTAssertTrue(UnlockTargetCheck.fieldReady(secureInput: true, locked: true))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: false, locked: true))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: true, locked: false))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: nil, locked: true))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: true, locked: nil))
  }

  /// RD-LOCKWAKE: secure input on + locked is not enough when the Bridge saw the lock-UI key live: a key on a closed
  /// lock UI turns secure input on and is still lost. Key not live (never seen) = the U1-proved rule, unchanged.
  func testLockUiLiveFieldReady() {
    XCTAssertTrue(UnlockTargetCheck.fieldReady(secureInput: true, locked: true, lockUi: true, lockUiLive: true))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: true, locked: true, lockUi: false, lockUiLive: true))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: true, locked: true, lockUi: nil, lockUiLive: true))
    XCTAssertFalse(UnlockTargetCheck.fieldReady(secureInput: false, locked: true, lockUi: true, lockUiLive: true))
    XCTAssertTrue(UnlockTargetCheck.fieldReady(secureInput: true, locked: true, lockUi: false, lockUiLive: false))
    XCTAssertTrue(UnlockTargetCheck.fieldReady(secureInput: true, locked: true, lockUi: nil, lockUiLive: false))
  }
}
