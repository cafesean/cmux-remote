import Foundation
import CryptoKit
import Darwin

// p64 PF4 (specs §§ 2.3, 2.4, Part 3): the one-shot `hm-screen-stream --pane-fill` run. One JSON line on stdin
// (the Node frame, numbers and lists from config/limits.js LIMITS.fill), one JSON line on stdout. Order, all fail closed:
// parse -> open the sealed password (op "fill") -> plan check -> helper user == accountId -> native pane check (tty is
// the pane's, echo off, every foreground process allowed, fresh prompt line) -> OpenDirectory verify -> the pane check
// again -> tmux load-buffer from STDIN, paste-buffer -d, ONE Enter -> poll for the prompt line to go. Never retried.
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
  public let target: PaneFillTarget
  public init(opId: String, context: UnlockContext, expiresAtMs: Double, envelope: String, accountId: String,
              allow: Set<String>, resultWaitMs: Int, pollMs: Int, target: PaneFillTarget) {
    self.opId = opId; self.context = context; self.expiresAtMs = expiresAtMs; self.envelope = envelope
    self.accountId = accountId; self.allow = allow; self.resultWaitMs = resultWaitMs; self.pollMs = pollMs; self.target = target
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
    // The screen target is a later story: no fill route yet = no offer.
    guard kind == "tmux" else { return .notOffered }
    guard let bin = UnlockWire.nonEmpty(t["tmuxBin"]), bin.hasPrefix("/"),
          let socket = UnlockWire.nonEmpty(t["socket"]), socket.hasPrefix("/"),
          let pane = UnlockWire.nonEmpty(t["pane"]), isPaneId(pane),
          let tty = UnlockWire.nonEmpty(t["tty"]), isTtyPath(tty),
          let hash = UnlockWire.nonEmpty(t["promptHash"]), isPromptHash(hash) else { return .bad }
    return .request(PaneFillRequest(opId: opId, context: ctx, expiresAtMs: exp.doubleValue, envelope: envelope,
                                    accountId: accountId, allow: allow, resultWaitMs: resultWaitMs, pollMs: pollMs,
                                    target: PaneFillTarget(tmuxBin: bin, socket: socket, pane: pane, tty: tty, promptHash: hash)))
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
  let opener: PaneFillOpener, verifier: UnlockVerifier, tty: PaneTTYInspector, tmux: PaneTmuxRunner
  let processUser: () -> String?
  let sleepMs: (Int) -> Void
  let nowMs: () -> Double
  let bufferName: () -> String

  public init(opener: PaneFillOpener, verifier: UnlockVerifier, tty: PaneTTYInspector, tmux: PaneTmuxRunner,
              processUser: @escaping () -> String? = PaneFill.currentUser,
              sleepMs: @escaping (Int) -> Void = { usleep(useconds_t($0 * 1000)) },
              nowMs: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 },
              bufferName: @escaping () -> String = { "hmx-fill-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }) {
    self.opener = opener; self.verifier = verifier; self.tty = tty; self.tmux = tmux; self.processUser = processUser
    self.sleepMs = sleepMs; self.nowMs = nowMs; self.bufferName = bufferName
  }

  /// The helper process user (getpwuid(getuid())).
  public static func currentUser() -> String? {
    guard let pw = getpwuid(getuid()), let n = pw.pointee.pw_name else { return nil }
    return String(cString: n)
  }

  public func run(_ r: PaneFillRequest) -> PaneFillOutcome {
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
    let name = bufferName()
    var bufferGone = false
    defer { if !bufferGone { _ = tmux(r, ["delete-buffer", "-b", name]) } }
    let loaded = bytes.withUnsafeBytes { tmux(r, ["load-buffer", "-b", name, "-"], stdin: $0) }
    guard loaded?.status == 0 else { out.result = "target_changed"; return out }
    guard tmux(r, ["paste-buffer", "-d", "-b", name, "-t", r.target.pane])?.status == 0 else { out.result = "target_changed"; return out }
    bufferGone = true
    let enter = tmux(r, ["send-keys", "-t", r.target.pane, "Enter"])
    guard enter?.status == 0 else { return out }   // Return state unknown: never retried
    out.returnPosted = true
    var waited = 0
    while waited < r.resultWaitMs {
      sleepMs(r.pollMs); waited += r.pollMs
      if let screen = capture(r), PanePrompt.hash(screen: screen) != r.target.promptHash { out.result = "ok"; return out }
    }
    return out
  }

  /// nil = the pane still holds the same fresh password prompt on its own terminal; else the refusal code.
  func check(_ r: PaneFillRequest) -> String? {
    guard let d = tmux(r, ["display-message", "-p", "-t", r.target.pane, "#{pane_tty}"]), d.status == 0,
          String(decoding: d.out, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == r.target.tty else { return "not_offered" }
    guard let st = tty.inspect(tty: r.target.tty), !st.echo, !st.foreground.isEmpty,
          st.foreground.allSatisfy({ r.allow.contains($0) }) else { return "not_offered" }
    guard let screen = capture(r), let line = PanePrompt.lastLine(screen),
          PanePrompt.hash(line: line) == r.target.promptHash else { return "prompt_gone" }
    guard PanePrompt.isPasswordPrompt(line) else { return "not_offered" }
    return nil
  }

  func capture(_ r: PaneFillRequest) -> String? {
    guard let c = tmux(r, ["capture-pane", "-p", "-J", "-t", r.target.pane]), c.status == 0 else { return nil }
    return String(decoding: c.out, as: UTF8.self)
  }

  func tmux(_ r: PaneFillRequest, _ sub: [String], stdin: UnsafeRawBufferPointer? = nil) -> TmuxResult? {
    tmux.run(bin: r.target.tmuxBin, args: ["-u", "-S", r.target.socket] + sub, stdin: stdin)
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
