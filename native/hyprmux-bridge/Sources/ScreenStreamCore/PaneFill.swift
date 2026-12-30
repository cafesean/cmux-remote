import Foundation
import CryptoKit
import Darwin

// p64 PF4 (specs §§ 2.3, 2.4, Part 3): the one-shot `hm-screen-stream --pane-fill` run. One JSON line on stdin
// (the Node frame, numbers and lists from config/limits.js LIMITS.fill), one JSON line on stdout. Order, all fail closed:
// parse -> open the sealed password (op "fill") -> plan check -> helper user == accountId -> native pane check (tty is
// the pane's, echo off, every foreground process allowed, fresh prompt line) -> OpenDirectory verify -> the pane check
// again -> tmux load-buffer from STDIN, paste-buffer -d, ONE Enter -> poll for the prompt line to go. Never retried.
// A cmux pane (lane owner ruling 2026-12-31) gets the same checks; its terminal is the one whose cmux session leader
// (pid and start time, named in the frame) still owns it (CmuxSurfaceTTY.verify). It is read and typed over the cmux
// socket (one connection per call, `auth <socket password>` first when set), never through the cmux CLI (its argv would
// hold the text).
// The password lives only as [UInt8], zeroed on every exit; it is never in an argv, a log line or its length.

public struct PaneFillTarget: Equatable {
  public let tmuxBin: String
  public let socket: String
  public let pane: String
  public let tty: String
  public let promptHash: String
  public init(tmuxBin: String, socket: String, pane: String, tty: String, promptHash: String) {
    self.tmuxBin = tmuxBin; self.socket = socket; self.pane = pane; self.tty = tty; self.promptHash = promptHash
  }
}

/// A secret held as bytes: zeroed by PaneFill.run when it ends and on deinit; never printed.
public final class PaneFillSecret: Equatable, CustomStringConvertible, CustomDebugStringConvertible {
  public private(set) var bytes: [UInt8]
  public init(_ bytes: [UInt8]) { self.bytes = bytes }
  deinit { zero() }
  public func zero() { UnlockRunner.zero(&bytes) }
  public static func == (a: PaneFillSecret, b: PaneFillSecret) -> Bool { a.bytes == b.bytes }
  public var description: String { "PaneFillSecret" }
  public var debugDescription: String { "PaneFillSecret" }
}

/// A cmux surface: its UUID, its terminal device, the session leader cmux started on it ("pid:startUs", see
/// CmuxSurfaceTTY), the prompt hash, the cmux socket and that socket's password.
public struct PaneFillCmuxTarget: Equatable, CustomStringConvertible, CustomDebugStringConvertible {
  public let surface: String
  public let tty: String
  public let leader: String
  public let promptHash: String
  public let socketPath: String
  public let socketPassword: PaneFillSecret
  public init(surface: String, tty: String, leader: String, promptHash: String, socketPath: String, socketPassword: [UInt8]) {
    self.surface = surface; self.tty = tty; self.leader = leader; self.promptHash = promptHash; self.socketPath = socketPath
    self.socketPassword = PaneFillSecret(socketPassword)
  }
  public var description: String { "PaneFillCmuxTarget" }
  public var debugDescription: String { "PaneFillCmuxTarget" }
}

/// Where the fill types: a tmux pane or a cmux surface.
public enum PaneFillPane: Equatable, CustomStringConvertible, CustomDebugStringConvertible {
  case tmux(PaneFillTarget)
  case cmux(PaneFillCmuxTarget)
  public var tty: String { switch self { case let .tmux(t): return t.tty; case let .cmux(c): return c.tty } }
  public var promptHash: String { switch self { case let .tmux(t): return t.promptHash; case let .cmux(c): return c.promptHash } }
  public var kind: String { switch self { case .tmux: return "tmux"; case .cmux: return "cmux" } }
  public var description: String { "PaneFillPane(\(kind))" }
  public var debugDescription: String { description }
}

/// One parsed fill frame. `description` is fixed so no print or interpolation can show a field.
public struct PaneFillRequest: CustomStringConvertible, CustomDebugStringConvertible {
  public let opId: String
  public let context: UnlockContext
  public let expiresAtMs: Double
  public let envelope: String
  public let accountId: String
  public let allow: Set<String>
  public let resultWaitMs: Int
  public let pollMs: Int
  public let target: PaneFillPane
  public init(opId: String, context: UnlockContext, expiresAtMs: Double, envelope: String, accountId: String,
              allow: Set<String>, resultWaitMs: Int, pollMs: Int, target: PaneFillPane) {
    self.opId = opId; self.context = context; self.expiresAtMs = expiresAtMs; self.envelope = envelope
    self.accountId = accountId; self.allow = allow; self.resultWaitMs = resultWaitMs; self.pollMs = pollMs; self.target = target
  }
  public init(opId: String, context: UnlockContext, expiresAtMs: Double, envelope: String, accountId: String,
              allow: Set<String>, resultWaitMs: Int, pollMs: Int, target: PaneFillTarget) {
    self.init(opId: opId, context: context, expiresAtMs: expiresAtMs, envelope: envelope, accountId: accountId, allow: allow,
              resultWaitMs: resultWaitMs, pollMs: pollMs, target: .tmux(target))
  }
  public var description: String { "PaneFillRequest" }
  public var debugDescription: String { "PaneFillRequest" }
}

public struct PaneFillOutcome: Equatable {
  public var result: String
  /// The password reached OpenDirectory (same rule as UnlockRunner: verify_unavailable is not counted).
  public var verified: Bool
  public var returnPosted: Bool
  public init(result: String, verified: Bool, returnPosted: Bool) {
    self.result = result; self.verified = verified; self.returnPosted = returnPosted
  }
  public static func refused(_ r: String) -> PaneFillOutcome { PaneFillOutcome(result: r, verified: false, returnPosted: false) }
  /// The one stdout line (sorted keys).
  public var json: String {
    let d = try? JSONSerialization.data(withJSONObject: ["result": result, "verified": verified, "returnPosted": returnPosted],
                                        options: [.sortedKeys])
    return d.map { String(decoding: $0, as: UTF8.self) } ?? #"{"result":"bad_request","returnPosted":false,"verified":false}"#
  }
}

public enum PaneFillParse { case request(PaneFillRequest), notOffered, bad }

public enum PaneFillWire {
  /// stdin cap: the helper reads at most this many bytes (one frame; the envelope is at most 700 base64 chars). More = bad_request.
  public static let maxLineBytes = 4096
  public static let op = "fill"

  public static func parse(_ data: Data) -> PaneFillParse {
    guard data.count <= maxLineBytes,
          let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          UnlockWire.integer(o["v"]) == 1,
          let opId = UnlockWire.nonEmpty(o["opId"]), let machineId = UnlockWire.nonEmpty(o["machineId"]),
          let deviceId = UnlockWire.nonEmpty(o["deviceId"]), let keyId = UnlockWire.nonEmpty(o["keyId"]),
          let challengeId = UnlockWire.nonEmpty(o["challengeId"]),
          let cv = UnlockWire.integer(o["credentialVersion"]), cv >= 0,
          let exp = UnlockWire.number(o["expiresAtMs"]), exp.doubleValue > 0,
          let nb64 = o["nonce"] as? String, let nonce = Data(base64Encoded: nb64),
          let envelope = UnlockWire.nonEmpty(o["envelope"]), let accountId = UnlockWire.nonEmpty(o["accountId"]),
          let allowList = o["allow"] as? [Any], !allowList.isEmpty,
          let resultWaitMs = UnlockWire.integer(o["resultWaitMs"]), resultWaitMs >= 0,
          let pollMs = UnlockWire.integer(o["pollMs"]), pollMs > 0,
          let t = o["target"] as? [String: Any], let kind = UnlockWire.nonEmpty(t["kind"]) else { return .bad }
    var allow = Set<String>()
    for a in allowList {
      guard let s = UnlockWire.nonEmpty(a) else { return .bad }
      allow.insert(s)
    }
    let ctx = UnlockContext(machineId: machineId, deviceId: deviceId, op: op, credentialVersion: cv, keyId: keyId,
                            challengeId: challengeId, nonce: [UInt8](nonce))
    guard ctx.encoded() != nil else { return .bad }
    func request(_ target: PaneFillPane) -> PaneFillParse {
      .request(PaneFillRequest(opId: opId, context: ctx, expiresAtMs: exp.doubleValue, envelope: envelope, accountId: accountId,
                               allow: allow, resultWaitMs: resultWaitMs, pollMs: pollMs, target: target))
    }
    if kind == "cmux" {
      // The socket password may be empty (no auth line); it must be a string with no line break (it is sent as one line).
      guard let surface = UnlockWire.nonEmpty(t["surface"]), UUID(uuidString: surface) != nil,
            let tty = UnlockWire.nonEmpty(t["tty"]), isTtyPath(tty),
            let leader = UnlockWire.nonEmpty(t["leader"]), isLeaderToken(leader),
            let hash = UnlockWire.nonEmpty(t["promptHash"]), isPromptHash(hash),
            let path = UnlockWire.nonEmpty(t["socketPath"]), isSocketPath(path),
            let pw = t["socketPassword"] as? String, !pw.utf8.contains(0x0A), !pw.utf8.contains(0x0D) else { return .bad }
      return request(.cmux(PaneFillCmuxTarget(surface: surface, tty: tty, leader: leader, promptHash: hash, socketPath: path,
                                              socketPassword: Array(pw.utf8))))
    }
    // The screen target is a later story: no fill route yet = no offer.
    guard kind == "tmux" else { return .notOffered }
    guard let bin = UnlockWire.nonEmpty(t["tmuxBin"]), bin.hasPrefix("/"),
          let socket = UnlockWire.nonEmpty(t["socket"]), socket.hasPrefix("/"),
          let pane = UnlockWire.nonEmpty(t["pane"]), isPaneId(pane),
          let tty = UnlockWire.nonEmpty(t["tty"]), isTtyPath(tty),
          let hash = UnlockWire.nonEmpty(t["promptHash"]), isPromptHash(hash) else { return .bad }
    return request(.tmux(PaneFillTarget(tmuxBin: bin, socket: socket, pane: pane, tty: tty, promptHash: hash)))
  }

  /// A cmux session leader token: decimal pid ":" decimal start time in microseconds.
  static func isLeaderToken(_ s: String) -> Bool {
    let parts = s.split(separator: ":", omittingEmptySubsequences: false)
    return parts.count == 2 && parts.allSatisfy { !$0.isEmpty && $0.count <= 20 && $0.utf8.allSatisfy { $0 >= 0x30 && $0 <= 0x39 } }
  }
  /// An absolute unix socket path that fits sockaddr_un.sun_path with its NUL, no NUL inside.
  static func isSocketPath(_ s: String) -> Bool {
    s.hasPrefix("/") && !s.utf8.contains(0) && s.utf8.count < LiveCmuxSocket.pathCapacity
  }

  /// tmux pane id: "%" then digits.
  static func isPaneId(_ s: String) -> Bool {
    let u = Array(s.utf8)
    return u.count >= 2 && u[0] == UInt8(ascii: "%") && u.dropFirst().allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
  }
  /// A terminal device: /dev/tty followed by letters and digits only (no "/", no "..").
  static func isTtyPath(_ s: String) -> Bool {
    let p = "/dev/tty"
    guard s.hasPrefix(p), s.count > p.count else { return false }
    return s.dropFirst(p.count).utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x7A) }
  }
  static func isPromptHash(_ s: String) -> Bool {
    s.utf8.count == 16 && s.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
  }
}

/// The prompt-line rule shared with the app and Node (test/fixtures/p64-prompt-hash.json): trailing whitespace (JS /\s/)
/// off the whole screen, the last non-blank line, its trailing whitespace off; promptHash = first 16 lowercase hex of
/// SHA-256 over its UTF-8 bytes. The password-prompt regex is the app's.
public enum PanePrompt {
  public static let pattern = #"\b(password|passphrase|passcode|pin)\b[^\n]{0,40}:\s*$"#
  static let regex = try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])

  /// JS /\s/ (ECMAScript WhiteSpace + LineTerminator).
  static func isSpace(_ s: Unicode.Scalar) -> Bool {
    switch s.value {
    case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
    default: return false
    }
  }
  static func trimEnd(_ a: ArraySlice<Unicode.Scalar>) -> ArraySlice<Unicode.Scalar> {
    var e = a.endIndex
    while e > a.startIndex, isSpace(a[e - 1]) { e -= 1 }
    return a[a.startIndex..<e]
  }

  public static func lastLine(_ screen: String) -> String? {
    let all = trimEnd(ArraySlice(Array(screen.unicodeScalars)))
    let lines = all.split(separator: "\n", omittingEmptySubsequences: false)
    guard let last = lines.last(where: { $0.contains { !isSpace($0) } }) else { return nil }
    var out = String.UnicodeScalarView()
    out.append(contentsOf: trimEnd(last))
    return String(out)
  }

  public static func hash(line: String) -> String {
    SHA256.hash(data: Data(line.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
  }
  public static func hash(screen: String) -> String? { lastLine(screen).map { hash(line: $0) } }

  public static func isPasswordPrompt(_ line: String) -> Bool {
    regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil
  }
}

// MARK: seams (tests fake them; main.swift and the rig pass the live ones)

public enum PaneFillOpenFailure: Error, Equatable {
  case helperUnavailable, keyChanged, challengeInvalid, badChars
  public var code: String {
    switch self {
    case .helperUnavailable: return "helper_unavailable"
    case .keyChanged: return "key_changed"
    case .challengeInvalid: return "challenge_invalid"
    case .badChars: return "bad_chars"
    }
  }
}
public protocol PaneFillOpener { func open(_ r: PaneFillRequest, nowMs: Double) -> Result<[UInt8], PaneFillOpenFailure> }

/// The terminal's own settings, read without sending anything to the pane.
public struct PaneTTYState: Equatable {
  public var echo: Bool
  /// p_comm of every process in the terminal's foreground process group.
  public var foreground: [String]
  public init(echo: Bool, foreground: [String]) { self.echo = echo; self.foreground = foreground }
}
public protocol PaneTTYInspector { func inspect(tty: String) -> PaneTTYState? }

public struct TmuxResult { public var status: Int32; public var out: Data
  public init(status: Int32, out: Data) { self.status = status; self.out = out } }
public protocol PaneTmuxRunner {
  /// One tmux child: `bin args…`, the bytes (if any) written to its stdin, then stdin closed. nil = could not start.
  func run(bin: String, args: [String], stdin: UnsafeRawBufferPointer?) -> TmuxResult?
}

/// One connection to the cmux socket (newline-delimited JSON). Every call on it is bounded by the timeout given to
/// connect (the whole connection: connect, auth, request, reply).
public protocol PaneCmuxConnection: AnyObject {
  /// Writes all the bytes straight from the caller's buffer (one line, its newline included). false = failed or timed out.
  func send(_ bytes: UnsafeRawBufferPointer) -> Bool
  /// The next non-blank line without its newline; nil = closed, failed or timed out.
  func readLine() -> [UInt8]?
  func close()
}
public protocol PaneCmuxSocket {
  /// nil = could not connect in time.
  func connect(path: String, timeoutMs: Int) -> PaneCmuxConnection?
}

/// Real opener: the unlock key from the login Keychain (loadKey: UnlockKeyStore.load in main.swift), a fresh nonce
/// ledger per run (Node consumed the challenge first), HPKE open with context op "fill".
public struct UnlockKeyFillOpener: PaneFillOpener {
  let loadKey: () throws -> Curve25519.KeyAgreement.PrivateKey?
  let os: OperatingSystemVersion
  public init(loadKey: @escaping () throws -> Curve25519.KeyAgreement.PrivateKey?,
              os: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion) {
    self.loadKey = loadKey; self.os = os
  }
  public func open(_ r: PaneFillRequest, nowMs: Double) -> Result<[UInt8], PaneFillOpenFailure> {
    let loaded: Curve25519.KeyAgreement.PrivateKey?
    do { loaded = try loadKey() } catch { return .failure(.helperUnavailable) }
    guard let agreement = loaded else { return .failure(.helperUnavailable) }
    guard UnlockKeyId.of(publicKeyRaw: agreement.publicKey.rawRepresentation) == r.context.keyId else { return .failure(.keyChanged) }
    switch UnlockOpen.open(envelopeB64: r.envelope, context: r.context, expectedKeyId: r.context.keyId, privateKey: agreement,
                           ledger: UnlockNonceLedger(), expiresAtMs: r.expiresAtMs, nowMs: nowMs, os: os) {
    case let .success(b): return .success(b)
    case .failure(.keyIdMismatch): return .failure(.keyChanged)
    case .failure(.badPlaintext): return .failure(.badChars)
    case .failure(.unsupportedMacOS): return .failure(.helperUnavailable)
    case .failure: return .failure(.challengeInvalid)
    }
  }
}

// MARK: the run

public final class PaneFill {
  let opener: PaneFillOpener, verifier: UnlockVerifier, tty: PaneTTYInspector, tmux: PaneTmuxRunner, cmux: PaneCmuxSocket
  let procs: CmuxProcessTable
  let processUser: () -> String?
  let sleepMs: (Int) -> Void
  let nowMs: () -> Double
  let bufferName: () -> String
  let requestId: () -> String
  /// Fixed words and codes only: never a password, a socket password, a reply or a screen.
  let log: (String) -> Void

  public init(opener: PaneFillOpener, verifier: UnlockVerifier, tty: PaneTTYInspector, tmux: PaneTmuxRunner,
              cmux: PaneCmuxSocket = LiveCmuxSocket(),
              procs: CmuxProcessTable = LiveCmuxProcessTable(),
              processUser: @escaping () -> String? = PaneFill.currentUser,
              sleepMs: @escaping (Int) -> Void = { usleep(useconds_t($0 * 1000)) },
              nowMs: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 },
              bufferName: @escaping () -> String = { "hmx-fill-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() },
              requestId: @escaping () -> String = { "hmx-fill-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() },
              log: @escaping (String) -> Void = { _ in }) {
    self.opener = opener; self.verifier = verifier; self.tty = tty; self.tmux = tmux; self.cmux = cmux; self.procs = procs; self.processUser = processUser
    self.sleepMs = sleepMs; self.nowMs = nowMs; self.bufferName = bufferName; self.requestId = requestId; self.log = log
  }

  /// The helper process user (getpwuid(getuid())).
  public static func currentUser() -> String? {
    guard let pw = getpwuid(getuid()), let n = pw.pointee.pw_name else { return nil }
    return String(cString: n)
  }

  public func run(_ r: PaneFillRequest) -> PaneFillOutcome {
    defer { if case let .cmux(c) = r.target { c.socketPassword.zero() } }   // one-shot: the socket password goes with the run
    var bytes: [UInt8]
    switch opener.open(r, nowMs: nowMs()) {
    case let .failure(e): return .refused(e.code)
    case let .success(b): bytes = b
    }
    defer { UnlockRunner.zero(&bytes) }
    if let bad = UnlockPlan.validate(bytes) { return .refused(bad) }
    guard let me = processUser(), me == r.accountId else { return .refused("wrong_user") }
    if let no = check(r) { return .refused(no) }
    var out = PaneFillOutcome(result: "unknown", verified: true, returnPosted: false)
    switch verifier.verify(user: r.accountId, password: bytes) {
    case .ok: break
    case .rejected: out.result = "rejected"; return out
    case .restricted: out.result = "restricted"; return out
    case .unavailable: out.verified = false; out.result = "verify_unavailable"; return out
    }
    if check(r) != nil { out.result = "target_changed"; return out }
    switch r.target {
    case let .tmux(t): return typeTmux(r, t, bytes, out)
    case let .cmux(c): return typeCmux(r, c, bytes, out)
    }
  }

  func typeTmux(_ r: PaneFillRequest, _ t: PaneFillTarget, _ bytes: [UInt8], _ start: PaneFillOutcome) -> PaneFillOutcome {
    var out = start
    let name = bufferName()
    var bufferGone = false
    defer { if !bufferGone { _ = tmux(t, ["delete-buffer", "-b", name]) } }
    let loaded = bytes.withUnsafeBytes { tmux(t, ["load-buffer", "-b", name, "-"], stdin: $0) }
    guard loaded?.status == 0 else { out.result = "target_changed"; return out }
    guard tmux(t, ["paste-buffer", "-d", "-b", name, "-t", t.pane])?.status == 0 else { out.result = "target_changed"; return out }
    bufferGone = true
    let enter = tmux(t, ["send-keys", "-t", t.pane, "Enter"])
    guard enter?.status == 0 else { return out }   // Return state unknown: never retried
    out.returnPosted = true
    return waitForPromptToGo(r, out)
  }

  /// send_text with the password (JSON-escaped in memory, never a String), then exactly ONE send_key enter.
  func typeCmux(_ r: PaneFillRequest, _ c: PaneFillCmuxTarget, _ bytes: [UInt8], _ start: PaneFillOutcome) -> PaneFillOutcome {
    var out = start
    let id = requestId()
    var line = Self.sendTextLine(id: id, surface: c.surface, text: bytes)
    defer { UnlockRunner.zero(&line) }
    guard case .ok = line.withUnsafeBytes({ cmuxCall(r, c, id: id, line: $0) }) else {
      log("pane-fill: cmux send_text failed"); out.result = "target_changed"; return out
    }
    let enterId = requestId()
    guard case .ok = cmuxCall(r, c, id: enterId, method: "surface.send_key", params: ["key": "enter", "surface_id": c.surface]) else {
      log("pane-fill: cmux enter failed"); return out   // Return state unknown: never retried
    }
    out.returnPosted = true
    return waitForPromptToGo(r, out)
  }

  /// Poll every pollMs up to resultWaitMs (the count of polls and the wall clock, whichever ends first): prompt line gone = ok.
  func waitForPromptToGo(_ r: PaneFillRequest, _ start: PaneFillOutcome) -> PaneFillOutcome {
    var out = start
    let end = nowMs() + Double(r.resultWaitMs)
    var waited = 0
    while waited < r.resultWaitMs && nowMs() < end {
      sleepMs(r.pollMs); waited += r.pollMs
      if case let .screen(screen) = read(r), PanePrompt.hash(screen: screen) != r.target.promptHash { out.result = "ok"; return out }
    }
    return out
  }

  /// nil = the pane still holds the same fresh password prompt on its own terminal; else the refusal code.
  func check(_ r: PaneFillRequest) -> String? {
    // The terminal must be the pane's own: tmux names it for a tmux pane; for a plain cmux pane, the same session
    // leader the Bridge paired with this surface still owns it (CmuxSurfaceTTY.verify), never a reported value.
    switch r.target {
    case let .tmux(t):
      guard let d = tmux(t, ["display-message", "-p", "-t", t.pane, "#{pane_tty}"]), d.status == 0,
            String(decoding: d.out, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == t.tty else { return "not_offered" }
    case let .cmux(c):
      guard CmuxSurfaceTTY.verify(surface: c.surface, tty: c.tty, token: c.leader, table: procs) else { return "not_offered" }
    }
    guard let st = tty.inspect(tty: r.target.tty), !st.echo, !st.foreground.isEmpty,
          st.foreground.allSatisfy({ r.allow.contains($0) }) else { return "not_offered" }
    let screen: String
    switch read(r) {
    case let .screen(s): screen = s
    case .refused: log("pane-fill: cmux auth refused"); return "not_offered"
    case .failed: return "prompt_gone"
    }
    guard let line = PanePrompt.lastLine(screen), PanePrompt.hash(line: line) == r.target.promptHash else { return "prompt_gone" }
    guard PanePrompt.isPasswordPrompt(line) else { return "not_offered" }
    return nil
  }

  enum Read { case screen(String), refused, failed }

  func read(_ r: PaneFillRequest) -> Read {
    switch r.target {
    case let .tmux(t):
      guard let c = tmux(t, ["capture-pane", "-p", "-J", "-t", t.pane]), c.status == 0 else { return .failed }
      return .screen(String(decoding: c.out, as: UTF8.self))
    case let .cmux(c):
      switch cmuxCall(r, c, id: requestId(), method: "surface.read_text", params: ["surface_id": c.surface]) {
      case let .ok(o):
        guard let res = o["result"] as? [String: Any], let text = res["text"] as? String else { return .failed }
        return .screen(text)
      case .refused: return .refused
      case .failed: return .failed
      }
    }
  }

  func tmux(_ t: PaneFillTarget, _ sub: [String], stdin: UnsafeRawBufferPointer? = nil) -> TmuxResult? {
    tmux.run(bin: t.tmuxBin, args: ["-u", "-S", t.socket] + sub, stdin: stdin)
  }

  // MARK: cmux socket calls

  enum CmuxReply { case ok([String: Any]), refused, failed }

  /// Every socket call is capped by the frame's own numbers: resultWaitMs (pollMs when that is larger).
  static func cmuxTimeoutMs(_ r: PaneFillRequest) -> Int { max(r.resultWaitMs, r.pollMs) }

  func cmuxCall(_ r: PaneFillRequest, _ c: PaneFillCmuxTarget, id: String, method: String, params: [String: Any]) -> CmuxReply {
    guard var d = try? JSONSerialization.data(withJSONObject: ["id": id, "method": method, "params": params], options: [.sortedKeys])
    else { return .failed }
    d.append(0x0A)
    return d.withUnsafeBytes { cmuxCall(r, c, id: id, line: $0) }
  }

  /// One connection: "auth <socket password>" first when it is set (its one reply: JSON ok:false, or text with
  /// error/denied/invalid = refused), then the request line, then the reply with our id (ok:true = ok, anything else failed).
  func cmuxCall(_ r: PaneFillRequest, _ c: PaneFillCmuxTarget, id: String, line: UnsafeRawBufferPointer) -> CmuxReply {
    guard let conn = cmux.connect(path: c.socketPath, timeoutMs: Self.cmuxTimeoutMs(r)) else { return .failed }
    defer { conn.close() }
    if !c.socketPassword.bytes.isEmpty {
      let prefix = Array("auth ".utf8)
      var auth = [UInt8]()
      auth.reserveCapacity(prefix.count + c.socketPassword.bytes.count + 1)   // no regrowth: no unzeroed copy left behind
      auth += prefix; auth += c.socketPassword.bytes; auth.append(0x0A)
      defer { UnlockRunner.zero(&auth) }
      guard auth.withUnsafeBytes({ conn.send($0) }) else { return .failed }
      guard var reply = conn.readLine() else { return .failed }
      defer { UnlockRunner.zero(&reply) }
      if Self.authRefused(reply) { return .refused }
    }
    guard conn.send(line) else { return .failed }
    while let reply = conn.readLine() {
      guard let o = (try? JSONSerialization.jsonObject(with: Data(reply))) as? [String: Any], o["id"] as? String == id else { continue }
      return Self.isTrue(o["ok"]) ? .ok(o) : .failed
    }
    return .failed
  }

  static func isTrue(_ v: Any?) -> Bool {
    guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return false }
    return n.boolValue
  }

  /// The cmux auth reply rule (lib/cmux-socket.js): JSON with ok === false, or a non-JSON line naming error/denied/invalid.
  static func authRefused(_ reply: [UInt8]) -> Bool {
    let d = Data(reply)
    if let j = try? JSONSerialization.jsonObject(with: d, options: [.fragmentsAllowed]) {
      if let o = j as? [String: Any], let n = o["ok"] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID(), !n.boolValue { return true }
      return false
    }
    let text = String(decoding: reply, as: UTF8.self).lowercased()
    return ["error", "denied", "invalid"].contains { text.contains($0) }
  }

  /// {"id":…,"method":"surface.send_text","params":{"surface_id":…,"text":…}} + newline, built as bytes: the password is
  /// JSON-escaped straight into one buffer sized up front (never a Swift String, never regrown). id and surface are plain
  /// ASCII (our id; a parsed UUID).
  static func sendTextLine(id: String, surface: String, text: [UInt8]) -> [UInt8] {
    let head = Array(#"{"id":""#.utf8) + Array(id.utf8) + Array(#"","method":"surface.send_text","params":{"surface_id":""#.utf8)
      + Array(surface.utf8) + Array(#"","text":""#.utf8)
    let tail = Array(#""}}"#.utf8) + [0x0A]
    let widest = Array(#"\u0000"#.utf8).count   // the longest escape of one byte
    var out = [UInt8]()
    out.reserveCapacity(head.count + text.count * widest + tail.count)
    out += head
    let hex = Array("0123456789abcdef".utf8)
    for b in text {
      switch b {
      case UInt8(ascii: "\""), UInt8(ascii: "\\"): out.append(UInt8(ascii: "\\")); out.append(b)
      case ..<0x20: out += Array(#"\u00"#.utf8); out.append(hex[Int(b >> 4)]); out.append(hex[Int(b & 0x0F)])
      default: out.append(b)
      }
    }
    out += tail
    return out
  }
}

// MARK: live seams (in this module so the rig test runs the real ones)

/// Real tmux child: env without TMUX / TMUX_PANE, stderr dropped, the stdin bytes written straight from the caller's
/// buffer to the pipe (no copy, never argv), SIGPIPE off on that pipe.
public struct LiveTmuxRunner: PaneTmuxRunner {
  public init() {}
  public func run(bin: String, args: [String], stdin: UnsafeRawBufferPointer?) -> TmuxResult? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: bin)
    p.arguments = args
    var env = ProcessInfo.processInfo.environment
    env["TMUX"] = nil; env["TMUX_PANE"] = nil
    p.environment = env
    let outPipe = Pipe(), inPipe = Pipe()
    p.standardOutput = outPipe; p.standardInput = inPipe; p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return nil }
    let w = inPipe.fileHandleForWriting.fileDescriptor
    _ = fcntl(w, F_SETNOSIGPIPE, 1)
    var ok = true
    if let s = stdin, let base = s.baseAddress, s.count > 0 {
      var off = 0
      while off < s.count {
        let n = Darwin.write(w, base + off, s.count - off)
        if n < 0 { if errno == EINTR { continue }; ok = false; break }
        off += n
      }
    }
    try? inPipe.fileHandleForWriting.close()
    let data = outPipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return TmuxResult(status: ok ? p.terminationStatus : -1, out: data)
  }
}

/// Real terminal read: open O_RDONLY|O_NOCTTY|O_NONBLOCK (never written, never made ours), tcgetattr for ECHO, the
/// foreground process group from tcgetpgrp or, when this process is not on that terminal (XNU answers ENOTTY), the
/// kernel's own e_tpgid for the device (sysctl KERN_PROC_TTY); then p_comm of every member (KERN_PROC_PGRP).
public struct LiveTTYInspector: PaneTTYInspector {
  public init() {}
  public func inspect(tty path: String) -> PaneTTYState? {
    let fd = Darwin.open(path, O_RDONLY | O_NOCTTY | O_NONBLOCK)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    guard isatty(fd) == 1 else { return nil }
    var t = termios()
    guard tcgetattr(fd, &t) == 0 else { return nil }
    var st = stat()
    guard fstat(fd, &st) == 0 else { return nil }
    var pgid = tcgetpgrp(fd)
    if pgid <= 0 { pgid = Self.terminalPgid(dev: st.st_rdev) ?? -1 }
    guard pgid > 0, let members = Self.procs([CTL_KERN, KERN_PROC, KERN_PROC_PGRP, pgid]) else { return nil }
    let fg = members.filter { $0.kp_eproc.e_tdev == st.st_rdev }.map(Self.comm)
    return PaneTTYState(echo: (t.c_lflag & tcflag_t(ECHO)) != 0, foreground: fg)
  }

  static func terminalPgid(dev: dev_t) -> pid_t? {
    guard let ps = procs([CTL_KERN, KERN_PROC, KERN_PROC_TTY, Int32(bitPattern: UInt32(bitPattern: dev))]) else { return nil }
    let tp = Set(ps.filter { $0.kp_eproc.e_tdev == dev }.map { $0.kp_eproc.e_tpgid }.filter { $0 > 0 })
    return tp.count == 1 ? tp.first : nil   // one answer or none (fail closed)
  }

  static func comm(_ p: kinfo_proc) -> String {
    var c = p.kp_proc.p_comm
    return withUnsafeBytes(of: &c) { raw in
      let b = raw.bindMemory(to: UInt8.self)
      let n = b.firstIndex(of: 0) ?? b.count
      return String(decoding: b.prefix(n), as: UTF8.self)
    }
  }

  static func procs(_ name: [Int32]) -> [kinfo_proc]? {
    var mib = name
    var size = 0
    guard sysctl(&mib, u_int(mib.count), nil, &size, nil, 0) == 0 else { return nil }
    let stride = MemoryLayout<kinfo_proc>.stride
    if size == 0 { return [] }
    var count = size / stride + 4
    var buf = [kinfo_proc](repeating: kinfo_proc(), count: count)
    size = count * stride
    guard sysctl(&mib, u_int(mib.count), &buf, &size, nil, 0) == 0 else { return nil }
    count = size / stride
    return Array(buf.prefix(count))
  }
}

/// Real cmux socket: AF_UNIX stream, SIGPIPE off, non-blocking with poll() against one deadline for the whole connection.
public struct LiveCmuxSocket: PaneCmuxSocket {
  /// sockaddr_un.sun_path size (the path plus its NUL must fit).
  public static let pathCapacity: Int = { let a = sockaddr_un(); return MemoryLayout.size(ofValue: a.sun_path) }()
  public init() {}
  public func connect(path: String, timeoutMs: Int) -> PaneCmuxConnection? {
    let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(max(0, timeoutMs)) * NSEC_PER_MSEC
    let p = Array(path.utf8)
    guard p.count < Self.pathCapacity, !p.contains(0) else { return nil }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    let conn = LiveCmuxConnection(fd: fd, deadlineNs: deadline)
    var one: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    var a = sockaddr_un()
    a.sun_family = sa_family_t(AF_UNIX)
    a.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &a.sun_path) { $0.copyBytes(from: p) }
    let rc = withUnsafePointer(to: &a) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    if rc != 0 {
      guard errno == EINPROGRESS, conn.wait(Int16(POLLOUT)) else { conn.close(); return nil }
      var err: Int32 = 0
      var len = socklen_t(MemoryLayout<Int32>.size)
      guard getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0, err == 0 else { conn.close(); return nil }
    }
    return conn
  }
}

final class LiveCmuxConnection: PaneCmuxConnection {
  let fd: Int32
  let deadlineNs: UInt64
  var buf: [UInt8] = []
  var open = true
  init(fd: Int32, deadlineNs: UInt64) { self.fd = fd; self.deadlineNs = deadlineNs }
  deinit { close() }

  /// Waits for the event until the deadline; false = timed out or failed.
  func wait(_ events: Int16) -> Bool {
    while true {
      let now = DispatchTime.now().uptimeNanoseconds
      guard now < deadlineNs else { return false }
      let ms = Int32(clamping: (deadlineNs - now + NSEC_PER_MSEC - 1) / NSEC_PER_MSEC)
      var p = pollfd(fd: fd, events: events, revents: 0)
      let n = poll(&p, 1, ms)
      if n < 0 && errno == EINTR { continue }
      return n > 0 && (p.revents & (events | Int16(POLLHUP))) != 0
    }
  }

  func send(_ bytes: UnsafeRawBufferPointer) -> Bool {
    guard open, let base = bytes.baseAddress else { return false }
    var off = 0
    while off < bytes.count {
      let n = Darwin.write(fd, base + off, bytes.count - off)
      if n > 0 { off += n; continue }
      if n < 0 && errno == EINTR { continue }
      guard n < 0 && errno == EAGAIN, wait(Int16(POLLOUT)) else { return false }
    }
    return true
  }

  func readLine() -> [UInt8]? {
    guard open else { return nil }
    var chunk = [UInt8](repeating: 0, count: Int(getpagesize()))
    defer { UnlockRunner.zero(&chunk) }
    while true {
      if let i = buf.firstIndex(of: 0x0A) {
        let line = Array(buf[..<i])
        let rest = Array(buf[(i + 1)...])
        UnlockRunner.zero(&buf); buf = rest
        if line.contains(where: { $0 != 0x20 && $0 != 0x09 && $0 != 0x0D }) { return line }
        continue
      }
      let n = Darwin.read(fd, &chunk, chunk.count)
      if n > 0 { buf += chunk[..<n]; continue }
      if n == 0 { return nil }
      if errno == EINTR { continue }
      guard errno == EAGAIN, wait(Int16(POLLIN)) else { return nil }
    }
  }

  func close() {
    guard open else { return }
    open = false
    UnlockRunner.zero(&buf)
    Darwin.close(fd)
  }
}
