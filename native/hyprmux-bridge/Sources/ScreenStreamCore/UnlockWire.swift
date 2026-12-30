import Foundation

// p58 U6c (specs §§ 3, 13.2, 13.6, 13.18-B/G/I): the helper's OWN parse of the two unlock stdin lines that
// lib/screen-stream.js writes (`unlock_open`, `unlock_cancel`). Separate from ControlOp / InputItem: neither is
// widened, and an unlock line never reaches the input engine. Nothing here logs a line, a field or the password.

/// One parsed `unlock_open`. Carries the sealed envelope (ciphertext only) and the context fields the helper uses to
/// rebuild the HPKE info (§ 13.18-I). `description` is fixed so no print/interpolation can leak a field.
public struct UnlockItem: CustomStringConvertible, CustomDebugStringConvertible {
  public let opId: String
  public let unlockOp: String          // "unlock" | "setup_verify"
  public let accountId: String         // enrolled account short name (the console user to verify and match)
  public let envelope: String          // base64, opened only by UnlockOpen.open
  public let expiresAtMs: Double
  public let context: UnlockContext
  /// `unlock`: the input source id captured at setup (enrolment `layout`); the target check requires the live input
  /// source to equal it (§ 13.2). nil for `setup_verify` (the helper captures the live one and returns it).
  public let layout: String?
  /// RD-LOCKWAKE: the Bridge ran mac-screen lockWake before this frame and its lockState then read the lock UI up
  /// (notify key com.apple.sessionagent.screenLockUIIsShowing live on this macOS). Only then does the field-ready
  /// check also require that key = 1; false (key never seen) keeps the U1-proved rule (secure input AND locked).
  public var lockUiLive: Bool = false
  public var description: String { "UnlockItem" }
  public var debugDescription: String { "UnlockItem" }
}

public enum UnlockLine: Equatable {
  case open(opId: String)              // the item itself comes from UnlockWire.parseOpen
  case cancel(opId: String)
  case malformed(opId: String?)        // an unlock op that failed the parse: answered `bad_request`, never echoed
  public static func == (a: UnlockLine, b: UnlockLine) -> Bool {
    switch (a, b) {
    case let (.open(x), .open(y)), let (.cancel(x), .cancel(y)): return x == y
    case let (.malformed(x), .malformed(y)): return x == y
    default: return false
    }
  }
}

public enum UnlockWire {
  public static let ops: Set<String> = ["unlock_open", "unlock_cancel"]
  /// The unlockOp values unlock_open takes: never "fill" (p64), whose envelope only the --pane-fill pass opens.
  public static let openOps: Set<String> = ["setup_verify", "unlock"]

  /// nil = not an unlock line (falls through to ControlOp.parse). Otherwise the line kind; for `.open` call parseOpen.
  public static func classify(_ line: String) -> UnlockLine? {
    guard let o = object(line), let op = o["op"] as? String, ops.contains(op) else { return nil }
    let opId = nonEmpty(o["opId"])
    if op == "unlock_cancel" { return opId.map { .cancel(opId: $0) } ?? .malformed(opId: nil) }
    return parseOpen(line) != nil ? .open(opId: opId!) : .malformed(opId: opId)
  }

  /// The literal frame of lib/screen-stream.js unlockOpen: op, machineId, deviceId, credentialVersion, keyId,
  /// challengeId, nonce (base64, 16 bytes), expiresAtMs, envelope, opId, accountId, unlockOp. nil on any bad field.
  public static func parseOpen(_ line: String) -> UnlockItem? {
    guard let o = object(line), o["op"] as? String == "unlock_open",
          let opId = nonEmpty(o["opId"]), let unlockOp = nonEmpty(o["unlockOp"]), openOps.contains(unlockOp),
          let accountId = nonEmpty(o["accountId"]), let envelope = nonEmpty(o["envelope"]),
          let machineId = nonEmpty(o["machineId"]), let deviceId = nonEmpty(o["deviceId"]),
          let keyId = nonEmpty(o["keyId"]), let challengeId = nonEmpty(o["challengeId"]),
          let cv = integer(o["credentialVersion"]), cv >= 0,
          let exp = number(o["expiresAtMs"]), exp.doubleValue > 0,
          let nb64 = o["nonce"] as? String, let nonce = Data(base64Encoded: nb64) else { return nil }
    let layout = nonEmpty(o["layout"])
    if unlockOp == "unlock", layout == nil { return nil }       // an unlock without the enrolled layout fails closed
    if unlockOp == "setup_verify", o["layout"] != nil { return nil }
    let ctx = UnlockContext(machineId: machineId, deviceId: deviceId, op: unlockOp, credentialVersion: cv,
                            keyId: keyId, challengeId: challengeId, nonce: [UInt8](nonce))
    guard ctx.encoded() != nil else { return nil }
    var item = UnlockItem(opId: opId, unlockOp: unlockOp, accountId: accountId, envelope: envelope,
                          expiresAtMs: exp.doubleValue, context: ctx, layout: layout)
    item.lockUiLive = unlockOp == "unlock" && (o["lockUiLive"] as? Bool) == true
    return item
  }

  /// Type-5 meta body, exactly what lib/screen-stream.js onUnlockResult reads.
  public static func result(opId: String?, _ o: UnlockOutcome) -> [String: Any] {
    var m: [String: Any] = ["kind": "unlock_result", "result": o.result, "verified": o.verified,
                            "charsPosted": o.charsPosted, "returnPosted": o.returnPosted]
    if let opId { m["opId"] = opId }
    if let layout = o.layout { m["layout"] = layout }
    return m
  }

  /// UnlockOpen failures -> result codes of UnlockResults.all (never counted: verified false; nothing reached
  /// OpenDirectory). Expired/replayed = cases F15; a key that does not match or does not open the envelope = F28.
  public static func code(_ e: UnlockOpenError) -> String {
    switch e {
    case .unsupportedMacOS: return "unsupported_mac_os"
    case .badContext, .malformed: return "bad_request"
    case .keyIdMismatch, .openFailed: return "key_changed"
    case .expired, .replayed: return "challenge_invalid"
    case .badPlaintext: return "bad_chars"
    }
  }

  static func object(_ line: String) -> [String: Any]? {
    guard let d = line.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
  }
  static func nonEmpty(_ v: Any?) -> String? { (v as? String).flatMap { $0.isEmpty ? nil : $0 } }
  /// A JSON number that is not a JSON boolean (`is Bool` is true for every bridged NSNumber, so check the CF type).
  static func number(_ v: Any?) -> NSNumber? {
    guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    return n
  }
  static func integer(_ v: Any?) -> Int? {
    guard let n = number(v), n.doubleValue == n.doubleValue.rounded(), abs(n.doubleValue) < 1e15 else { return nil }
    return n.intValue
  }
}

/// Every result code the helper may answer (config/unlock-results.json `results[].code`; UnlockWireTests asserts the
/// two are equal, and test/p58-u6-unlock-results.test.js checks every literal code in the sources is in the JSON).
public enum UnlockResults {
  public static let all: Set<String> = [
    "ok", "verified", "rejected", "restricted", "target_changed", "cancelled", "too_late", "mismatch", "unknown_op",
    "not_locked", "wake_failed", "field_not_ready", "unknown", "not_controller", "unlock_off_on_mac", "bad_chars",
    "too_short", "bridge_too_old", "challenge_invalid", "wrong_user", "bad_request", "verify_unavailable",
    "helper_crashed", "unsupported_mac_os", "rate_limited", "route_permission_missing", "key_changed",
    "helper_unavailable", "busy", "not_enrolled", "running", "layout_unsupported", "committed", "setup_unknown", "revoked",
  ]
}

/// § 13.2 positive target check from values the helper reads (pure; main.swift passes the live reads). ALL must hold:
/// display awake, session dictionary readable, on console, locked, console user == enrolled account, live input
/// source == the enrolled layout (and that layout is one UnlockKeyMap supports). Anything unknown fails closed.
public enum UnlockTargetCheck {
  public static func ready(session: [String: Any]?, user: String, displayAsleep: Bool?, inputSource: String?,
                           layout: String?) -> Bool {
    guard let d = session, displayAsleep == false, let src = inputSource, let want = layout,
          UnlockKeyMap.inputSources.contains(want), src == want else { return false }
    guard flag(d["CGSSessionScreenIsLocked"]) == true, flag(d["kCGSSessionOnConsoleKey"]) == true else { return false }
    return (d["kCGSSessionUserNameKey"] as? String) == user
  }
  /// Ruling 6 (U6e): lock field ready for keys = secure input ON (IsSecureEventInputEnabled, the Bridge info
  /// `secureInput`; ioreg root kCGSSessionSecureInputPID) AND locked. Unknown = not ready (fail closed).
  /// RD-LOCKWAKE lesson (macOS 15.7.7 VM): a key on a CLOSED lock UI turns secure input on and is still lost, so when
  /// the Bridge saw the lock-UI notify key live (`lockUiLive`), the UI must also be showing (`lockUi == true`).
  public static func fieldReady(secureInput: Bool?, locked: Bool?, lockUi: Bool? = nil, lockUiLive: Bool = false) -> Bool {
    guard secureInput == true && locked == true else { return false }
    return !lockUiLive || lockUi == true
  }
  /// Secure input from the IORegistry root `IOConsoleUsers` (what `ioreg -l -d1` shows): ON when an entry carries
  /// kCGSSessionSecureInputPID > 0. nil = unreadable (fail closed in fieldReady).
  public static func secureInputOn(consoleUsers: [[String: Any]]?) -> Bool? {
    guard let us = consoleUsers else { return nil }
    return us.contains { (($0["kCGSSessionSecureInputPID"] as? NSNumber)?.intValue ?? 0) > 0 }
  }
  /// F17: the console user from the IORegistry root `IOConsoleUsers` (the entry with kCGSSessionOnConsoleKey true).
  /// nil = unreadable or nobody on the console.
  public static func consoleUser(consoleUsers: [[String: Any]]?) -> String? {
    guard let us = consoleUsers else { return nil }
    return us.first { flag($0["kCGSSessionOnConsoleKey"]) == true }?["kCGSSessionUserNameKey"] as? String
  }
  /// nil = unreadable. A readable dictionary without the key = unlocked (macOS sets it only while locked).
  public static func locked(session: [String: Any]?) -> Bool? {
    guard let d = session else { return nil }
    guard let v = d["CGSSessionScreenIsLocked"] else { return false }
    return flag(v)
  }
  static func flag(_ v: Any?) -> Bool? {
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
  }
}

extension UnlockRunner {
  /// setup_verify (§ 13.7a): OpenDirectory only, nothing typed, no lock needed. Zeroes the buffer on every exit.
  /// `inputSource` = the live input source id; it becomes the enrolment `layout`. A layout UnlockKeyMap does not
  /// support (or an unreadable one) is refused before OpenDirectory: `layout_unsupported` (cases F34), not charged.
  public static func verifyOnly(verifier: UnlockVerifier, user: String, inputSource: String?,
                                password: inout [UInt8]) -> UnlockOutcome {
    defer { zero(&password) }
    var out = UnlockOutcome(result: "unknown", verified: false, charsPosted: 0, returnPosted: false)
    if let bad = UnlockPlan.validate(password) { out.result = bad; return out }
    guard let src = inputSource, UnlockKeyMap.inputSources.contains(src) else { out.result = "layout_unsupported"; return out }
    out.verified = true
    switch verifier.verify(user: user, password: password) {
    case .ok: out.result = "verified"; out.layout = src
    case .rejected: out.result = "rejected"
    case .restricted: out.result = "restricted"
    case .unavailable: out.verified = false; out.result = "verify_unavailable"
    }
    return out
  }
}

extension UnlockOutcome {
  /// The helper's own refusals (no OpenDirectory call, nothing typed).
  public static func refused(_ result: String) -> UnlockOutcome {
    UnlockOutcome(result: result, verified: false, charsPosted: 0, returnPosted: false)
  }
}
