import XCTest
import CryptoKit
@testable import ScreenStreamCore

/// p64 PF4 (specs §§ 2.3, 2.4, Part 3): the one-shot `hm-screen-stream --pane-fill` logic. Fakes for the order
/// rules; a REAL rig (private tmux server on a temp socket, the live tty inspector and tmux runner) for the process-list
/// scan (PF4) and pane history (PF7). Example values and a FAKE sentinel only, never a real password.
final class PaneFillTests: XCTestCase {
  static let sentinel = "HMX-SENTINEL-p64-Zq7"
  static let promptHash = "569b2482a687d9aa"   // "Password:" (test/fixtures/p64-prompt-hash.json)

  // MARK: fakes

  final class Opener: PaneFillOpener {
    var answer: Result<[UInt8], PaneFillOpenFailure> = .success(Array(PaneFillTests.sentinel.utf8))
    var calls = 0
    func open(_ r: PaneFillRequest, nowMs: Double) -> Result<[UInt8], PaneFillOpenFailure> { calls += 1; return answer }
  }
  final class Verifier: UnlockVerifier {
    var answer: UnlockVerifyResult = .ok
    var calls = 0
    var onVerify: () -> Void = {}
    func verify(user: String, password: [UInt8]) -> UnlockVerifyResult { calls += 1; onVerify(); return answer }
  }
  final class TTY: PaneTTYInspector {
    var state: PaneTTYState? = PaneTTYState(echo: false, foreground: ["sudo"])
    var calls = 0
    func inspect(tty: String) -> PaneTTYState? { calls += 1; return state }
  }
  final class Tmux: PaneTmuxRunner {
    struct Call { let bin: String; let args: [String]; let stdin: [UInt8]? }
    var calls: [Call] = []
    var paneTty = "/dev/ttys012"
    var screen = "$ sudo true\nPassword:"
    var afterEnter = "$ sudo true\n$ "
    var fail: Set<String> = []
    var enterSent = false
    func run(bin: String, args: [String], stdin: UnsafeRawBufferPointer?) -> TmuxResult? {
      calls.append(Call(bin: bin, args: args, stdin: stdin.map { Array($0) }))
      let sub = args.count > 3 ? args[3] : ""
      if fail.contains(sub) { return TmuxResult(status: 1, out: Data()) }
      switch sub {
      case "display-message": return TmuxResult(status: 0, out: Data((paneTty + "\n").utf8))
      case "capture-pane": return TmuxResult(status: 0, out: Data(((enterSent ? afterEnter : screen) + "\n\n").utf8))
      case "send-keys": enterSent = true; return TmuxResult(status: 0, out: Data())
      default: return TmuxResult(status: 0, out: Data())
      }
    }
    func sub(_ name: String) -> [Call] { calls.filter { $0.args.count > 3 && $0.args[3] == name } }
    var typed: Bool { !sub("load-buffer").isEmpty || !sub("paste-buffer").isEmpty || !sub("send-keys").isEmpty }
  }

  static func request(allow: [String] = ["sudo", "su", "login"], tmuxBin: String = "/opt/example/bin/tmux",
                      socket: String = "/tmp/example-tmux/default", pane: String = "%12", tty: String = "/dev/ttys012",
                      promptHash: String = PaneFillTests.promptHash, resultWaitMs: Int = 400, pollMs: Int = 100,
                      accountId: String = "example-user") -> PaneFillRequest {
    let ctx = UnlockContext(machineId: "example-mac-1", deviceId: "example-ipad-1", op: "fill", credentialVersion: 1,
                            keyId: "0011223344556677", challengeId: "ch-example-fill-1", nonce: Array(0..<16))
    return PaneFillRequest(opId: "op-example-1", context: ctx, expiresAtMs: 2_000_000_000_000, envelope: "ZXhhbXBsZQ==",
                           accountId: accountId, allow: Set(allow), resultWaitMs: resultWaitMs, pollMs: pollMs,
                           target: PaneFillTarget(tmuxBin: tmuxBin, socket: socket, pane: pane, tty: tty, promptHash: promptHash))
  }

  func make(user: String? = "example-user") -> (PaneFill, Opener, Verifier, TTY, Tmux) {
    let o = Opener(), v = Verifier(), t = TTY(), m = Tmux()
    return (PaneFill(opener: o, verifier: v, tty: t, tmux: m, processUser: { user }, sleepMs: { _ in }), o, v, t, m)
  }

  func noSecretInArgv(_ m: Tmux, file: StaticString = #filePath, line: UInt = #line) {
    for c in m.calls { XCTAssertFalse((c.args + [c.bin]).joined(separator: " ").contains(Self.sentinel), "argv \(c.args)", file: file, line: line) }
  }

  // MARK: order (fail closed)

  func testRejectedTypesNothing() {
    let (f, _, v, _, m) = make()
    v.answer = .rejected
    let o = f.run(Self.request())
    XCTAssertEqual(o, PaneFillOutcome(result: "rejected", verified: true, returnPosted: false))
    XCTAssertEqual(v.calls, 1); XCTAssertFalse(m.typed, "nothing typed")
  }

  func testRestrictedAndUnavailableTypeNothing() {
    for (ans, code, verified) in [(UnlockVerifyResult.restricted, "restricted", true), (.unavailable, "verify_unavailable", false)] {
      let (f, _, v, _, m) = make()
      v.answer = ans
      XCTAssertEqual(f.run(Self.request()), PaneFillOutcome(result: code, verified: verified, returnPosted: false))
      XCTAssertFalse(m.typed)
    }
  }

  func testEchoOnIsNotOfferedAndVerifyNeverCalled() {
    let (f, _, v, t, m) = make()
    t.state = PaneTTYState(echo: true, foreground: ["sudo"])
    XCTAssertEqual(f.run(Self.request()), PaneFillOutcome(result: "not_offered", verified: false, returnPosted: false))
    XCTAssertEqual(v.calls, 0); XCTAssertFalse(m.typed)
  }

  func testForegroundNotAllowedIsNotOffered() {
    for fg in [["ssh"], ["sudo", "python3"], []] {
      let (f, _, v, t, m) = make()
      t.state = PaneTTYState(echo: false, foreground: fg)
      XCTAssertEqual(f.run(Self.request()).result, "not_offered", "\(fg)")
      XCTAssertEqual(v.calls, 0); XCTAssertFalse(m.typed)
    }
    let (f, _, v, t, _) = make()
    t.state = nil   // tty unreadable
    XCTAssertEqual(f.run(Self.request()).result, "not_offered"); XCTAssertEqual(v.calls, 0)
  }

  func testTtyNotThePanesTtyIsNotOffered() {
    let (f, _, v, _, m) = make()
    m.paneTty = "/dev/ttys099"
    XCTAssertEqual(f.run(Self.request()).result, "not_offered"); XCTAssertEqual(v.calls, 0); XCTAssertFalse(m.typed)
  }

  func testHashMismatchIsPromptGone() {
    let (f, _, v, _, m) = make()
    m.screen = "$ sudo true\nSorry, try again.\n[sudo] password for example:"
    XCTAssertEqual(f.run(Self.request()), PaneFillOutcome(result: "prompt_gone", verified: false, returnPosted: false))
    XCTAssertEqual(v.calls, 0); XCTAssertFalse(m.typed)
  }

  func testLastLineNotAPasswordPromptIsNotOffered() {
    let (f, _, v, _, m) = make()
    m.screen = "$ make\nContinue:"
    let h = PanePrompt.hash(screen: m.screen)!
    XCTAssertEqual(f.run(Self.request(promptHash: h)).result, "not_offered"); XCTAssertEqual(v.calls, 0)
  }

  func testWrongUserBeforeVerify() {
    let (f, _, v, _, m) = make(user: "other-user")
    XCTAssertEqual(f.run(Self.request()).result, "wrong_user"); XCTAssertEqual(v.calls, 0); XCTAssertFalse(m.typed)
  }

  func testOpenFailuresAndPlanStopBeforeAnything() {
    let cases: [(Result<[UInt8], PaneFillOpenFailure>, String)] = [
      (.failure(.helperUnavailable), "helper_unavailable"), (.failure(.keyChanged), "key_changed"),
      (.failure(.challengeInvalid), "challenge_invalid"), (.failure(.badChars), "bad_chars"),
      (.success(Array("abc".utf8)), "too_short"), (.success(Array("example\u{7F}pass".utf8)), "bad_chars"),
    ]
    for (ans, code) in cases {
      let (f, o, v, t, m) = make()
      o.answer = ans
      XCTAssertEqual(f.run(Self.request()), PaneFillOutcome(result: code, verified: false, returnPosted: false), code)
      XCTAssertEqual(v.calls, 0); XCTAssertEqual(t.calls, 0); XCTAssertFalse(m.typed)
    }
  }

  func testChangedDuringVerifyIsTargetChangedNothingTyped() {
    let (f, _, v, t, m) = make()
    v.onVerify = { t.state = PaneTTYState(echo: true, foreground: ["sudo"]) }
    XCTAssertEqual(f.run(Self.request()), PaneFillOutcome(result: "target_changed", verified: true, returnPosted: false))
    XCTAssertFalse(m.typed)
    let (f2, _, v2, _, m2) = make()
    v2.onVerify = { m2.screen = "$ sudo true\n$ " }
    XCTAssertEqual(f2.run(Self.request()).result, "target_changed"); XCTAssertFalse(m2.typed)
  }

  func testOkPathStdinOnlyOneEnterNoSecretInArgv() {
    let (f, _, _, _, m) = make()
    let o = f.run(Self.request())
    XCTAssertEqual(o, PaneFillOutcome(result: "ok", verified: true, returnPosted: true))
    let load = m.sub("load-buffer"), paste = m.sub("paste-buffer"), keys = m.sub("send-keys")
    XCTAssertEqual(load.count, 1); XCTAssertEqual(paste.count, 1); XCTAssertEqual(keys.count, 1)
    XCTAssertEqual(load[0].stdin, Array(Self.sentinel.utf8), "the password goes on stdin")
    XCTAssertEqual(Array(load[0].args.prefix(3)), ["-u", "-S", "/tmp/example-tmux/default"])
    XCTAssertEqual(load[0].args.last, "-")
    let name = load[0].args[5]
    XCTAssertTrue(name.hasPrefix("hmx-fill-"))
    XCTAssertEqual(Array(paste[0].args.dropFirst(3)), ["paste-buffer", "-d", "-b", name, "-t", "%12"])
    XCTAssertFalse(paste[0].args.contains("-p"), "no bracketed paste")
    XCTAssertEqual(Array(keys[0].args.dropFirst(3)), ["send-keys", "-t", "%12", "Enter"])
    XCTAssertTrue(m.calls.allSatisfy { $0.bin == "/opt/example/bin/tmux" })
    XCTAssertTrue(m.calls.filter { $0.args[3] != "load-buffer" }.allSatisfy { $0.stdin == nil || $0.stdin!.isEmpty })
    XCTAssertTrue(m.sub("delete-buffer").isEmpty, "paste -d already deleted it")
    noSecretInArgv(m)
  }

  func testPromptStaysIsUnknownNeverRetried() {
    let (f, _, _, _, m) = make()
    m.afterEnter = m.screen
    let o = f.run(Self.request(resultWaitMs: 300, pollMs: 100))
    XCTAssertEqual(o, PaneFillOutcome(result: "unknown", verified: true, returnPosted: true))
    XCTAssertEqual(m.sub("send-keys").count, 1); XCTAssertEqual(m.sub("load-buffer").count, 1)
    XCTAssertEqual(m.sub("capture-pane").count, 2 + 3, "two checks, then one capture per poll")
  }

  func testPasteFailureDeletesTheBufferAndSendsNoEnter() {
    let (f, _, _, _, m) = make()
    m.fail = ["paste-buffer"]
    XCTAssertEqual(f.run(Self.request()), PaneFillOutcome(result: "target_changed", verified: true, returnPosted: false))
    XCTAssertEqual(m.sub("delete-buffer").count, 1)
    XCTAssertEqual(m.sub("delete-buffer")[0].args[5], m.sub("load-buffer")[0].args[5])
    XCTAssertTrue(m.sub("send-keys").isEmpty)
  }

  func testLoadFailureDeletesTheBufferAndPastesNothing() {
    let (f, _, _, _, m) = make()
    m.fail = ["load-buffer"]
    XCTAssertEqual(f.run(Self.request()).result, "target_changed")
    XCTAssertEqual(m.sub("delete-buffer").count, 1); XCTAssertTrue(m.sub("paste-buffer").isEmpty); XCTAssertTrue(m.sub("send-keys").isEmpty)
  }

  // MARK: wire

  static func frame(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var o: [String: Any] = [
      "v": 1, "opId": "op-example-1", "machineId": "example-mac-1", "deviceId": "example-ipad-1", "credentialVersion": 1,
      "keyId": "0011223344556677", "challengeId": "ch-example-fill-1", "nonce": Data(Array(0..<16)).base64EncodedString(),
      "expiresAtMs": 2_000_000_000_000, "envelope": "ZXhhbXBsZQ==", "accountId": "example-user",
      "allow": ["sudo", "su", "login"], "resultWaitMs": 4000, "pollMs": 100,
      "target": ["kind": "tmux", "tmuxBin": "/opt/example/bin/tmux", "socket": "/tmp/example-tmux/default", "pane": "%12",
                 "tty": "/dev/ttys012", "promptHash": PaneFillTests.promptHash],
    ]
    edit(&o)
    return try! JSONSerialization.data(withJSONObject: o) + Data("\n".utf8)
  }

  func testParseGoodFrame() {
    guard case let .request(r) = PaneFillWire.parse(Self.frame()) else { return XCTFail("parse") }
    XCTAssertEqual(r.context.op, "fill"); XCTAssertEqual(r.context.encoded()?.isEmpty, false)
    XCTAssertEqual(r.allow, ["sudo", "su", "login"]); XCTAssertEqual(r.resultWaitMs, 4000); XCTAssertEqual(r.pollMs, 100)
    XCTAssertEqual(r.target, PaneFillTarget(tmuxBin: "/opt/example/bin/tmux", socket: "/tmp/example-tmux/default", pane: "%12",
                                            tty: "/dev/ttys012", promptHash: PaneFillTests.promptHash))
    XCTAssertEqual("\(r)", "PaneFillRequest", "no field ever printed")
  }

  func testParseFailsClosed() {
    let bad: [(String, (inout [String: Any]) -> Void)] = [
      ("v2", { $0["v"] = 2 }), ("no pollMs", { $0["pollMs"] = nil }), ("pollMs string", { $0["pollMs"] = "100" }),
      ("pollMs 0", { $0["pollMs"] = 0 }), ("resultWaitMs bool", { $0["resultWaitMs"] = true }),
      ("no resultWaitMs", { $0["resultWaitMs"] = nil }), ("allow missing", { $0["allow"] = nil }),
      ("allow empty", { $0["allow"] = [String]() }), ("allow not strings", { $0["allow"] = [1] }),
      ("cv string", { $0["credentialVersion"] = "1" }), ("nonce short", { $0["nonce"] = Data([1, 2]).base64EncodedString() }),
      ("no envelope", { $0["envelope"] = nil }), ("no accountId", { $0["accountId"] = "" }), ("no target", { $0["target"] = nil }),
      ("bin relative", { $0["target"] = ["kind": "tmux", "tmuxBin": "tmux", "socket": "/s", "pane": "%1", "tty": "/dev/ttys001", "promptHash": PaneFillTests.promptHash] }),
      ("pane name", { $0["target"] = ["kind": "tmux", "tmuxBin": "/t", "socket": "/s", "pane": "main:0", "tty": "/dev/ttys001", "promptHash": PaneFillTests.promptHash] }),
      ("tty other", { $0["target"] = ["kind": "tmux", "tmuxBin": "/t", "socket": "/s", "pane": "%1", "tty": "/etc/passwd", "promptHash": PaneFillTests.promptHash] }),
      ("hash upper", { $0["target"] = ["kind": "tmux", "tmuxBin": "/t", "socket": "/s", "pane": "%1", "tty": "/dev/ttys001", "promptHash": "569B2482A687D9AA"] }),
    ]
    for (name, edit) in bad {
      guard case .bad = PaneFillWire.parse(Self.frame(edit)) else { XCTFail(name); continue }
    }
    guard case .bad = PaneFillWire.parse(Data("not json".utf8)) else { return XCTFail("json") }
    let big = Self.frame { $0["pad"] = String(repeating: "x", count: PaneFillWire.maxLineBytes) }
    XCTAssertGreaterThan(big.count, PaneFillWire.maxLineBytes)
    guard case .bad = PaneFillWire.parse(big) else { return XCTFail("over the cap") }
  }

  func testScreenTargetIsNotOffered() {
    guard case .notOffered = PaneFillWire.parse(Self.frame { $0["target"] = ["kind": "screen"] }) else { return XCTFail("screen") }
  }

  func testOutputIsOneSortedJsonLine() {
    XCTAssertEqual(PaneFillOutcome(result: "ok", verified: true, returnPosted: true).json,
                   #"{"result":"ok","returnPosted":true,"verified":true}"#)
    XCTAssertEqual(PaneFillOutcome.refused("bad_request").json, #"{"result":"bad_request","returnPosted":false,"verified":false}"#)
  }

  func testUnlockOpenNeverTakesTheFillOp() {
    XCTAssertTrue(UnlockContext.ops.contains("fill"))
    let line = #"{"op":"unlock_open","opId":"o1","unlockOp":"fill","accountId":"example-user","envelope":"ZXhhbXBsZQ==","machineId":"m","deviceId":"d","keyId":"k","challengeId":"c","credentialVersion":1,"expiresAtMs":5,"nonce":"AAECAwQFBgcICQoLDA0ODw=="}"#
    XCTAssertNil(UnlockWire.parseOpen(line), "a fill envelope never reaches the lock screen route")
  }

  // MARK: prompt hash (shared vectors with the Node side)

  static func fixtureURL(_ name: String) -> URL {
    var u = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { u.deleteLastPathComponent() }
    return u.appendingPathComponent("test/fixtures").appendingPathComponent(name)
  }

  func testPromptHashVectorsMatchTheSharedFile() throws {
    let j = try JSONSerialization.jsonObject(with: Data(contentsOf: Self.fixtureURL("p64-prompt-hash.json"))) as! [String: Any]
    let vectors = j["vectors"] as! [[String: String]]
    XCTAssertFalse(vectors.isEmpty)
    for v in vectors {
      XCTAssertEqual(PanePrompt.lastLine(v["screen"]!), v["line"]!, v["screen"]!)
      XCTAssertEqual(PanePrompt.hash(screen: v["screen"]!), v["hash"]!, v["screen"]!)
    }
    XCTAssertNil(PanePrompt.hash(screen: " \n\t\n"))
  }

  func testPasswordPromptRuleSameAsTheApp() {
    for yes in ["Password:", "[sudo] password for example:", "Enter passphrase for key '/Users/example/.ssh/id':", "PIN:", "Passcode :"] {
      XCTAssertTrue(PanePrompt.isPasswordPrompt(yes), yes)
    }
    for no in ["Continue:", "passwords:", "Password", "password reset done", "Password: " + String(repeating: "x", count: 41) + ":x"] {
      XCTAssertFalse(PanePrompt.isPasswordPrompt(no), no)
    }
  }

  // MARK: real opener (op "fill" in the HPKE context)

  func testKeychainOpenerUsesTheFillContext() throws {
    guard UnlockOpen.hpkeAvailable(), #available(macOS 14.0, *) else { throw XCTSkip("HPKE needs macOS 14") }
    let key = Curve25519.KeyAgreement.PrivateKey()
    let keyId = UnlockKeyId.of(publicKeyRaw: key.publicKey.rawRepresentation)
    func req(op: String) -> PaneFillRequest {
      let base = Self.request()
      let ctx = UnlockContext(machineId: "example-mac-1", deviceId: "example-ipad-1", op: op, credentialVersion: 1, keyId: keyId,
                              challengeId: "ch-example-fill-1", nonce: Array(0..<16))
      let suite = HPKE.Ciphersuite(kem: .Curve25519_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .chaChaPoly)
      var s = try! HPKE.Sender(recipientKey: key.publicKey, ciphersuite: suite, info: Data(ctx.encoded()!))
      let ct = try! s.seal(Data(Self.sentinel.utf8), authenticating: Data(ctx.encoded()!))
      let fillCtx = UnlockContext(machineId: ctx.machineId, deviceId: ctx.deviceId, op: "fill", credentialVersion: 1, keyId: keyId,
                                  challengeId: ctx.challengeId, nonce: ctx.nonce)
      return PaneFillRequest(opId: base.opId, context: fillCtx, expiresAtMs: 2_000_000_000_000,
                             envelope: (s.encapsulatedKey + ct).base64EncodedString(), accountId: base.accountId, allow: base.allow,
                             resultWaitMs: base.resultWaitMs, pollMs: base.pollMs, target: base.target)
    }
    let now = 1_000_000_000_000.0
    XCTAssertEqual(UnlockKeyFillOpener(loadKey: { key }).open(req(op: "fill"), nowMs: now), .success(Array(Self.sentinel.utf8)))
    XCTAssertEqual(UnlockKeyFillOpener(loadKey: { key }).open(req(op: "unlock"), nowMs: now), .failure(.challengeInvalid),
                   "an unlock envelope never opens as a fill")
    XCTAssertEqual(UnlockKeyFillOpener(loadKey: { key }).open(req(op: "fill"), nowMs: 3_000_000_000_000), .failure(.challengeInvalid),
                   "expired")
    XCTAssertEqual(UnlockKeyFillOpener(loadKey: { nil }).open(req(op: "fill"), nowMs: now), .failure(.helperUnavailable))
    struct Boom: Error {}
    XCTAssertEqual(UnlockKeyFillOpener(loadKey: { throw Boom() }).open(req(op: "fill"), nowMs: now), .failure(.helperUnavailable))
    XCTAssertEqual(UnlockKeyFillOpener(loadKey: { Curve25519.KeyAgreement.PrivateKey() }).open(req(op: "fill"), nowMs: now),
                   .failure(.keyChanged))
  }

  // MARK: REAL rig: private tmux server, live tty inspector + tmux runner, fake verifier + fake opener

  var rigDir: String?
  var rigTmux: String?
  var rigSock: String { rigDir! + "/s" }

  override func tearDown() {
    if let t = rigTmux, rigDir != nil { _ = Self.sh(t, ["-S", rigSock, "kill-server"]) }
    if let d = rigDir { try? FileManager.default.removeItem(atPath: d) }
    rigDir = nil; rigTmux = nil
  }

  static func tmuxPath() -> String? {
    ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].first { FileManager.default.isExecutableFile(atPath: $0) }
  }
  @discardableResult
  static func sh(_ bin: String, _ args: [String]) -> String {
    let p = Process(); p.executableURL = URL(fileURLWithPath: bin); p.arguments = args
    var env = ProcessInfo.processInfo.environment; env["TMUX"] = nil; env["TMUX_PANE"] = nil; p.environment = env
    let out = Pipe(); p.standardOutput = out; p.standardError = FileHandle.nullDevice; p.standardInput = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return "" }
    let d = out.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
    return String(decoding: d, as: UTF8.self)
  }

  /// Starts the fake prompt; returns (pane id, pane tty) once "Password:" shows.
  func startRig(echoOff: Bool) throws -> (String, String) {
    guard let tmux = Self.tmuxPath() else { throw XCTSkip("tmux is not installed") }
    let dir = NSTemporaryDirectory() + "p64" + String(UUID().uuidString.prefix(8))
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    rigDir = dir; rigTmux = tmux
    let script = (echoOff ? "stty -echo; " : "") + #"printf "Password: "; IFS= read -r x; printf "%s" "$x" | shasum -a 256 > "# + dir
      + #"/got; stty echo; printf "\ndone\n"; sleep 30"#
    Self.sh(tmux, ["-f", "/dev/null", "-S", rigSock, "new-session", "-d", "-x", "120", "-y", "30", "sh", "-c", script])
    for _ in 0..<100 {
      let screen = Self.sh(tmux, ["-S", rigSock, "capture-pane", "-p", "-J"])
      if PanePrompt.lastLine(screen) == "Password:" { break }
      usleep(50_000)
    }
    let row = Self.sh(tmux, ["-S", rigSock, "list-panes", "-F", "#{pane_id} #{pane_tty}"]).split(separator: "\n").first ?? ""
    let parts = row.split(separator: " ").map(String.init)
    guard parts.count == 2 else { XCTFail("no pane: \(row)"); throw XCTSkip("rig did not start") }
    return (parts[0], parts[1])
  }

  /// /bin/sh on macOS execs bash, so the pane's foreground p_comm reads "bash" (ps -o ucomm=), not "sh".
  static let rigAllow = ["sh", "bash"]

  func testRigFillsThroughStdinNoSentinelInAnyProcessListOrPaneHistory() throws {
    let (pane, tty) = try startRig(echoOff: true)
    let tmux = rigTmux!, dir = rigDir!
    let fill = PaneFill(opener: Opener(), verifier: Verifier(), tty: LiveTTYInspector(), tmux: LiveTmuxRunner(),
                        processUser: { "example-user" }, sleepMs: { usleep(useconds_t($0 * 1000)) })
    // PF4: sample every process's argv while the fill runs.
    let lock = NSLock()
    var samples = 0, hits = 0, stop = false
    let sampler = Thread {
      while true {
        lock.lock(); let s = stop; lock.unlock()
        if s { break }
        let out = Self.sh("/bin/ps", ["-axww", "-o", "args="])
        lock.lock(); samples += 1; if out.contains(Self.sentinel) { hits += 1 }; lock.unlock()
        usleep(2_000)
      }
    }
    sampler.start()
    usleep(50_000)
    let o = fill.run(Self.request(allow: Self.rigAllow, tmuxBin: tmux, socket: rigSock, pane: pane, tty: tty,
                                  resultWaitMs: 3000, pollMs: 50))
    lock.lock(); stop = true; lock.unlock()
    while sampler.isExecuting { usleep(10_000) }
    XCTAssertEqual(o, PaneFillOutcome(result: "ok", verified: true, returnPosted: true))
    lock.lock(); XCTAssertGreaterThan(samples, 0); XCTAssertEqual(hits, 0, "PF4: the sentinel never in a process list"); lock.unlock()
    var got = ""
    for _ in 0..<60 { got = (try? String(contentsOfFile: dir + "/got", encoding: .utf8)) ?? ""; if !got.isEmpty { break }; usleep(50_000) }
    let want = SHA256.hash(data: Data(Self.sentinel.utf8)).map { String(format: "%02x", $0) }.joined()
    XCTAssertTrue(got.hasPrefix(want), "the prompt read exactly the sentinel")
    // PF7: no buffer left, nothing in the pane history.
    XCTAssertFalse(Self.sh(tmux, ["-S", rigSock, "list-buffers"]).contains(Self.sentinel))
    let history = Self.sh(tmux, ["-S", rigSock, "capture-pane", "-p", "-S", "-", "-J", "-t", pane])
    XCTAssertTrue(history.contains("done")); XCTAssertFalse(history.contains(Self.sentinel), "PF7 pane history")
    self.log("p64-rig: result=\(o.result) samples=\(samples) hits=\(hits)")
  }

  func testRigEchoOnIsNotOfferedAndNothingRead() throws {
    let (pane, tty) = try startRig(echoOff: false)
    let tmux = rigTmux!, dir = rigDir!
    let v = Verifier()
    let fill = PaneFill(opener: Opener(), verifier: v, tty: LiveTTYInspector(), tmux: LiveTmuxRunner(),
                        processUser: { "example-user" }, sleepMs: { usleep(useconds_t($0 * 1000)) })
    let o = fill.run(Self.request(allow: Self.rigAllow, tmuxBin: tmux, socket: rigSock, pane: pane, tty: tty,
                                  resultWaitMs: 500, pollMs: 50))
    XCTAssertEqual(o, PaneFillOutcome(result: "not_offered", verified: false, returnPosted: false))
    XCTAssertEqual(v.calls, 0)
    usleep(300_000)
    XCTAssertFalse(FileManager.default.fileExists(atPath: dir + "/got"))
  }

  func testRigForegroundNotAllowedIsNotOffered() throws {
    let (pane, tty) = try startRig(echoOff: true)
    let fill = PaneFill(opener: Opener(), verifier: Verifier(), tty: LiveTTYInspector(), tmux: LiveTmuxRunner(),
                        processUser: { "example-user" }, sleepMs: { _ in })
    let o = fill.run(Self.request(allow: ["sudo", "su", "login"], tmuxBin: rigTmux!, socket: rigSock, pane: pane, tty: tty))
    XCTAssertEqual(o.result, "not_offered")
    XCTAssertEqual(LiveTTYInspector().inspect(tty: tty), PaneTTYState(echo: false, foreground: ["bash"]))
  }

  func log(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }
}
