import Foundation
#if canImport(OpenDirectory)
import OpenDirectory
#endif

// p58 U6 unlock run, helper side (specs §§ 3, 7, 13.2, 13.6, 13.7b, 13.9b, 13.18-B/E/G/J, cases.md).
// Order: validate bytes -> OpenDirectory verify (rejected/restricted stop here, nothing typed) -> wake -> clear field
// -> per key (N = 1): cancel? target check, one down/up pair, keyGap -> settle -> target check -> Return -> poll
// locked. Never logs the password, its length or any key code. The password buffer is zeroed on every exit.
// UnlockItem uses only UnlockKeyMap (printable ASCII 0x20..0x7E, US layout); never KeyTable, never a Unicode path.

/// One explicit map for 0x20..0x7E: macOS ANSI virtual key code + shift. Anything else fails closed.
public enum UnlockKeyMap {
  static let plain: [Character: UInt16] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
    "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50, " ": 49,
  ]
  static let shifted: [Character: Character] = [
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
  ]
  public static let returnKey: UInt16 = 36
  /// Input sources the map is valid for (config/unlock-ascii.json `inputSources`; UnlockAsciiTests asserts equality).
  /// Setup refuses any other live layout (`layout_unsupported`); unlock requires live == the enrolled one.
  public static let inputSources: Set<String> = ["com.apple.keylayout.US", "com.apple.keylayout.ABC"]
  public static func key(_ b: UInt8) -> (code: UInt16, shift: Bool)? {
    guard b >= 0x20, b <= 0x7E else { return nil }
    let c = Character(Unicode.Scalar(b))
    if let k = plain[c] { return (k, false) }
    if let base = shifted[c], let k = plain[base] { return (k, true) }
    let lower = Character(Unicode.Scalar(b | 0x20))
    if b >= 0x41, b <= 0x5A, let k = plain[lower] { return (k, true) }
    return nil
  }
}

public enum UnlockPlan {
  public static let minChars = 6
  public static let maxChars = 64
  /// nil = typable. Reason codes of cases.md F12.
  public static func validate(_ p: [UInt8]) -> String? {
    if p.count < minChars { return "too_short" }
    if p.count > maxChars { return "bad_chars" }
    for b in p where UnlockKeyMap.key(b) == nil { return "bad_chars" }
    return nil
  }
}

public enum UnlockVerifyResult: Equatable { case ok, rejected, restricted, unavailable }

/// Seams (tests fake them; the helper passes the real ones).
public protocol UnlockVerifier { func verify(user: String, password: [UInt8]) -> UnlockVerifyResult }
public protocol UnlockTarget {
  /// § 13.2 positive check, ALL true: display on, session locked, console user == user, lock UI active, layout ok.
  func ready(user: String) -> Bool
  /// IOConsoleLocked now; nil = unreadable.
  func locked() -> Bool?
  /// Ruling 6 (U6e, U1-ext macOS 26): the lock field has keyboard focus = secure input ON AND locked
  /// (UnlockTargetCheck.fieldReady). Every failed U1 cycle had secure input off before typing (keys took the unicode
  /// path and never reached the field); every unlock had it on.
  func fieldReady() -> Bool
  /// F17 (U9b): the user name on the console now (IOConsoleUsers entry with kCGSSessionOnConsoleKey); nil = unreadable
  /// or nobody. Only used to NAME a failed target check (wrong_user vs field_not_ready); it never passes one.
  func consoleUser() -> String?
}
public extension UnlockTarget {
  func consoleUser() -> String? { nil }
}
public protocol UnlockKeyPoster {
  func wake() -> Bool
  func clearField()
  /// One key-down/key-up pair (with shift around it when asked), posted synchronously.
  func key(_ code: UInt16, shift: Bool)
  func releaseModifiers()
}

public struct UnlockOutcome: Equatable {
  public var result: String
  public var verified: Bool          // the password reached OpenDirectory (attempt charged, § 13.18-F)
  public var charsPosted: Int
  public var returnPosted: Bool
  /// setup_verify `verified` only: the live input source id the Bridge stores as the enrolment `layout`.
  public var layout: String? = nil
}

/// Defaults equal config/limits.js `unlock` (keyGapMs, settleMs, resultWaitMs, reconcileMs, clearDeletes, wakeMs, rewakeMax);
/// test/p58-u6-unlock-ascii.test.js reads this source and asserts it. pollMs is helper-only.
public struct UnlockTiming {
  /// Display-awake re-check cadence while the unlock wake waits (HMScreenStream LiveUnlockPoster.wake). Swift only, not
  /// sent by the Bridge. LIMITS.md row: cmux-remote UnlockTiming.pollMs.
  public static let defaultPollMs = 100
  public var keyGapMs = 20, settleMs = 1000, resultWaitMs = 4000, reconcileMs = 2000, pollMs = UnlockTiming.defaultPollMs
  public var clearDeletes = 40, wakeMs = 1500, rewakeMax = 4
  public init() {}
}

public final class UnlockRunner {
  let verifier: UnlockVerifier, target: UnlockTarget, poster: UnlockKeyPoster
  let sleepMs: (Int) -> Void
  let timing: UnlockTiming
  private let lock = NSLock()
  private var cancelled = false
  private var returnPosted = false

  public init(verifier: UnlockVerifier, target: UnlockTarget, poster: UnlockKeyPoster,
              timing: UnlockTiming = UnlockTiming(), sleepMs: @escaping (Int) -> Void = { usleep(useconds_t($0 * 1000)) }) {
    self.verifier = verifier; self.target = target; self.poster = poster; self.timing = timing; self.sleepMs = sleepMs
  }

  /// `cancel {opId}` from the Bridge. Returns "too_late" once Return was posted (§ 13.18-G).
  public func cancel() -> String {
    lock.lock(); defer { lock.unlock() }
    if returnPosted { return "too_late" }
    cancelled = true
    return "cancelled"
  }
  private var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelled }

  public func run(user: String, password: inout [UInt8]) -> UnlockOutcome {
    defer { UnlockRunner.zero(&password) }
    var out = UnlockOutcome(result: "unknown", verified: false, charsPosted: 0, returnPosted: false)
    if let bad = UnlockPlan.validate(password) { out.result = bad; return out }
    if isCancelled { out.result = "cancelled"; return out }
    guard target.locked() == true else { out.result = "not_locked"; return out }
    // F17: another user on the console = wrong_user before OpenDirectory (not charged).
    if otherUser(user) { out.result = "wrong_user"; return out }
    out.verified = true
    switch verifier.verify(user: user, password: password) {
    case .ok: break
    case .rejected: out.result = "rejected"; return out
    case .restricted: out.result = "restricted"; return out
    case .unavailable: out.verified = false; out.result = "verify_unavailable"; return out
    }
    if isCancelled { out.result = "cancelled"; return out }
    // Ruling 6 + p58-u6f re-wake loop (U1-ext macOS 26.6.2): the first wake or first keys can take focus from the lock
    // field (secure input 1 -> 0); a later wake gets it back. So: wake, field prep, check the field-ready signal; not
    // ready -> wake again and redo the prep, at most rewakeMax wakes in all. Still not ready = field_not_ready (F05),
    // nothing typed, no Return, not charged (the Bridge refunds field_not_ready). The password is never typed before
    // the check passes; the prep (delete only) is the only key traffic in the loop.
    var tries = 0
    while true {
      if isCancelled { poster.releaseModifiers(); out.result = "cancelled"; return out }
      guard poster.wake() else { poster.releaseModifiers(); out.result = "wake_failed"; return out }
      tries += 1
      // F17: the user switched after OpenDirectory = wrong_user (charged: OD reached; never a strike).
      guard target.ready(user: user) else { poster.releaseModifiers(); out.result = otherUser(user) ? "wrong_user" : "field_not_ready"; return out }
      poster.clearField()
      if target.fieldReady() { break }
      if tries >= timing.rewakeMax { poster.releaseModifiers(); out.result = "field_not_ready"; return out }
    }
    for b in password {
      if isCancelled { abort(user, out.charsPosted); out.result = "cancelled"; return out }
      // Ruling 6 at every recheck: wait up to wakeMs for the field-ready signal (no key is posted while waiting).
      let fw = out.charsPosted == 0 ? FieldWait.ready : waitFieldReady()
      if fw == .cancelled { abort(user, out.charsPosted); out.result = "cancelled"; return out }
      guard fw == .ready, target.ready(user: user), let k = UnlockKeyMap.key(b) else {
        poster.releaseModifiers(); out.result = "target_changed"; return out
      }
      poster.key(k.code, shift: k.shift)
      out.charsPosted += 1
      sleepMs(timing.keyGapMs)
    }
    sleepMs(timing.settleMs)
    if isCancelled { abort(user, out.charsPosted); out.result = "cancelled"; return out }
    let fr = waitFieldReady()
    if fr == .cancelled { abort(user, out.charsPosted); out.result = "cancelled"; return out }
    guard fr == .ready, target.ready(user: user) else { poster.releaseModifiers(); out.result = "target_changed"; return out }
    lock.lock(); returnPosted = true; lock.unlock()
    poster.key(UnlockKeyMap.returnKey, shift: false)
    out.returnPosted = true
    if poll(timing.resultWaitMs) || poll(timing.reconcileMs) { out.result = "ok" } else { out.result = "unknown" }
    return out
  }

  private func otherUser(_ user: String) -> Bool {
    guard let cu = target.consoleUser(), !cu.isEmpty else { return false }
    return cu != user
  }

  /// Cancel after typing started: release modifiers, then empty the field ONLY when the § 13.2 check still passes
  /// (otherwise the deletes would go to an unknown target; § 13.18-B "posts nothing more"). Never Return.
  private func abort(_ user: String, _ posted: Int) {
    poster.releaseModifiers()
    if posted > 0, target.ready(user: user), target.fieldReady() { poster.clearField() }
  }

  enum FieldWait { case ready, timedOut, cancelled }
  /// Ruling 6 (mid-typing rechecks and before Return only; the first check is the re-wake loop in run): poll the
  /// field-ready signal every pollMs for at most timing.wakeMs (unlock.wakeMs).
  func waitFieldReady() -> FieldWait {
    var waited = 0
    while true {
      if isCancelled { return .cancelled }
      if target.fieldReady() { return .ready }
      if waited >= timing.wakeMs { return .timedOut }
      sleepMs(timing.pollMs); waited += timing.pollMs
    }
  }

  private func poll(_ ms: Int) -> Bool {
    var waited = 0
    while waited <= ms {
      if target.locked() == false { return true }
      sleepMs(timing.pollMs); waited += timing.pollMs
    }
    return false
  }

  /// The abort / field-preparation clear sequence the live poster posts: `delete` x clearDeletes, never Return.
  public static func clearKeys(_ timing: UnlockTiming) -> [UInt16] {
    guard let del = KeyTable.keycodes["delete"], timing.clearDeletes > 0 else { return [] }
    return Array(repeating: del, count: timing.clearDeletes)
  }

  public static func zero(_ b: inout [UInt8]) {
    b.withUnsafeMutableBytes { p in if let base = p.baseAddress { memset_s(base, p.count, 0, p.count) } }
  }
}

#if canImport(OpenDirectory)
/// Real verifier: OpenDirectory for the local console user, in-process (never dscl, never argv). The transient
/// String lives only inside this function (§ 13.18-E).
public struct ODUnlockVerifier: UnlockVerifier {
  public init() {}
  public func verify(user: String, password: [UInt8]) -> UnlockVerifyResult {
    do {
      let node = try ODNode(session: ODSession.default(), type: ODNodeType(kODNodeTypeLocalNodes))
      let rec = try node.record(withRecordType: kODRecordTypeUsers, name: user, attributes: nil)
      return ODUnlockVerifier.check(rec, password)
    } catch {
      return .unavailable
    }
  }
  private static func check(_ rec: ODRecord, _ password: [UInt8]) -> UnlockVerifyResult {
    let s = String(decoding: password, as: UTF8.self)
    do { try rec.verifyPassword(s); return .ok } catch let e as NSError {
      return classify(code: e.code)
    }
  }
  /// ODFrameworkErrors: 5000 credentials invalid = rejected; 5300..5399 account/password policy = restricted.
  public static func classify(code: Int) -> UnlockVerifyResult {
    if code == 5000 { return .rejected }
    if (5300...5399).contains(code) { return .restricted }
    return .unavailable
  }
}
#endif
