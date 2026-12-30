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


  /// Fake process table: a cmux app (pid 100), a root login on one terminal (pid 200, started at 1000 us), the user's
  /// shell (pid 201, environment hidden like a real login shell) and the prompt program (pid 202) whose start
  /// environment names `surface`; ttyPath maps that device to `tty`.
  final class Procs: CmuxProcessTable {
    static let dev: Int32 = 0x1000012
    var rows: [CmuxProc]
    var env: [Int32: [String]]
    var unreadable: Set<Int32> = [201]
    var ttys: [Int32: String]
    var down = false
    init(surface: String = PaneFillTests.surface, tty: String = "/dev/ttys012") {
      let me = getuid()
      rows = [CmuxProc(pid: 100, ppid: 1, uid: me, tdev: -1, startUs: 10, path: "/Applications/cmux.app/Contents/MacOS/cmux"),
              CmuxProc(pid: 200, ppid: 100, uid: 0, tdev: Self.dev, startUs: 1000, path: nil),
              CmuxProc(pid: 201, ppid: 200, uid: me, tdev: Self.dev, startUs: 1100, path: nil),
              CmuxProc(pid: 202, ppid: 201, uid: me, tdev: Self.dev, startUs: 5000, path: nil)]
      env = [202: [surface]]; ttys = [Self.dev: tty]
    }
    func processes() -> [CmuxProc]? { down ? nil : rows }
    func environment(pid: Int32, key: String) -> [String]? {
      guard key == CmuxSurfaceTTY.envKey, !unreadable.contains(pid), rows.contains(where: { $0.pid == pid && $0.uid == getuid() }) else { return nil }
      return env[pid] ?? []
    }
    func ttyPath(dev: Int32) -> String? { ttys[dev] }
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
    XCTAssertEqual(r.target, .tmux(PaneFillTarget(tmuxBin: "/opt/example/bin/tmux", socket: "/tmp/example-tmux/default", pane: "%12",
                                            tty: "/dev/ttys012", promptHash: PaneFillTests.promptHash)))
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

  // MARK: cmux target (lane owner ruling 2026-12-31): same checks, typed over the cmux socket, never a cmux CLI argv

  static let socketPass = "example-pass"
  static let surface = "0F6C2B1E-7A44-4C1D-9E35-2B8A6D4F1C90"

  /// Fake cmux socket: answers like cmux (auth line first when a password is set, then one JSON request per line).
  final class Cmux: PaneCmuxSocket {
    struct Sent { let conn: Int; let line: [UInt8] }
    var sent: [Sent] = []
    var connects: [(path: String, timeoutMs: Int)] = []
    var screen = "$ sudo true\nPassword:"
    var afterEnter = "$ sudo true\n$ "
    var authReply = "OK"
    var fail: Set<String> = []
    var enterSent = false
    var onSendText: () -> Void = {}
    func connect(path: String, timeoutMs: Int) -> PaneCmuxConnection? {
      connects.append((path, timeoutMs))
      return Conn(owner: self, n: connects.count)
    }
    final class Conn: PaneCmuxConnection {
      let owner: Cmux, n: Int
      var replies: [[UInt8]] = []
      init(owner: Cmux, n: Int) { self.owner = owner; self.n = n }
      func send(_ bytes: UnsafeRawBufferPointer) -> Bool {
        let line = Array(bytes)
        owner.sent.append(Sent(conn: n, line: line))
        if line.starts(with: Array("auth ".utf8)) { replies.append(Array(owner.authReply.utf8)); return true }
        guard let o = (try? JSONSerialization.jsonObject(with: Data(line))) as? [String: Any],
              let id = o["id"] as? String, let m = o["method"] as? String else { return false }
        if owner.fail.contains(m) { replies.append(Cmux.reply(["id": id, "ok": false, "error": ["code": "failed"]])); return true }
        switch m {
        case "surface.read_text":
          replies.append(Cmux.reply(["id": id, "ok": true, "result": ["text": (owner.enterSent ? owner.afterEnter : owner.screen) + "\n\n"]]))
        case "surface.send_text": owner.onSendText(); replies.append(Cmux.reply(["id": id, "ok": true]))
        case "surface.send_key": owner.enterSent = true; replies.append(Cmux.reply(["id": id, "ok": true]))
        default: replies.append(Cmux.reply(["id": id, "ok": false]))
        }
        return true
      }
      func readLine() -> [UInt8]? { replies.isEmpty ? nil : replies.removeFirst() }
      func close() {}
    }
    static func reply(_ o: [String: Any]) -> [UInt8] { Array(try! JSONSerialization.data(withJSONObject: o)) }
    /// The JSON requests in order (auth lines left out).
    var requests: [[String: Any]] {
      sent.compactMap { (try? JSONSerialization.jsonObject(with: Data($0.line))) as? [String: Any] }
    }
    var methods: [String] { requests.compactMap { $0["method"] as? String } }
    func method(_ m: String) -> [[String: Any]] { requests.filter { ($0["method"] as? String) == m } }
    var typed: Bool { !method("surface.send_text").isEmpty || !method("surface.send_key").isEmpty }
  }

  static func cmuxRequest(allow: [String] = ["sudo", "su", "login"], tty: String = "/dev/ttys012",
                          promptHash: String = PaneFillTests.promptHash, socketPath: String = "/tmp/example-cmux.sock",
                          socketPassword: String = PaneFillTests.socketPass, surface: String = PaneFillTests.surface,
                          resultWaitMs: Int = 400, pollMs: Int = 100, leader: String = "200:1000") -> PaneFillRequest {
    let base = request(allow: allow, resultWaitMs: resultWaitMs, pollMs: pollMs)
    return PaneFillRequest(opId: base.opId, context: base.context, expiresAtMs: base.expiresAtMs, envelope: base.envelope,
                           accountId: base.accountId, allow: base.allow, resultWaitMs: resultWaitMs, pollMs: pollMs,
                           target: .cmux(PaneFillCmuxTarget(surface: surface, tty: tty, leader: leader, promptHash: promptHash, socketPath: socketPath,
                                                            socketPassword: Array(socketPassword.utf8))))
  }

  func makeCmux(user: String? = "example-user", procs: Procs = Procs()) -> (PaneFill, Opener, Verifier, TTY, Tmux, Cmux, LogBox) {
    let o = Opener(), v = Verifier(), t = TTY(), m = Tmux(), c = Cmux(), l = LogBox()
    return (PaneFill(opener: o, verifier: v, tty: t, tmux: m, cmux: c, procs: procs, processUser: { user }, sleepMs: { _ in },
                     log: { l.lines.append($0) }), o, v, t, m, c, l)
  }
  final class LogBox { var lines: [String] = [] }

  func testCmuxOkPathAuthFirstPasswordOnlyInSendTextOneEnter() {
    let (f, _, _, _, m, c, _) = makeCmux()
    let o = f.run(Self.cmuxRequest())
    XCTAssertEqual(o, PaneFillOutcome(result: "ok", verified: true, returnPosted: true))
    XCTAssertEqual(c.methods, ["surface.read_text", "surface.read_text", "surface.send_text", "surface.send_key", "surface.read_text"],
                   "check, verify, check again, type, ONE Enter, then poll")
    XCTAssertTrue(m.calls.isEmpty, "a cmux target never runs tmux")
    // One connection per call, and every connection starts with the auth line.
    XCTAssertEqual(c.connects.count, 5)
    for n in 1...c.connects.count {
      let lines = c.sent.filter { $0.conn == n }.map(\.line)
      XCTAssertEqual(lines.count, 2, "auth + one request on connection \(n)")
      XCTAssertEqual(lines.first, Array("auth example-pass\n".utf8), "auth line first on connection \(n)")
    }
    XCTAssertTrue(c.connects.allSatisfy { $0.path == "/tmp/example-cmux.sock" && $0.timeoutMs == 400 }, "bounded by resultWaitMs")
    let st = c.method("surface.send_text")[0]["params"] as! [String: Any]
    XCTAssertEqual(st["text"] as? String, Self.sentinel); XCTAssertEqual(st["surface_id"] as? String, Self.surface)
    let sk = c.method("surface.send_key")[0]["params"] as! [String: Any]
    XCTAssertEqual(sk["key"] as? String, "enter"); XCTAssertEqual(sk["surface_id"] as? String, Self.surface)
    XCTAssertEqual(Set(c.requests.compactMap { $0["id"] as? String }).count, c.requests.count, "unique ids")
    let withSecret = c.sent.filter { String(decoding: $0.line, as: UTF8.self).contains(Self.sentinel) }
    XCTAssertEqual(withSecret.count, 1, "the password is only in the one send_text line")
    XCTAssertEqual(withSecret.first?.line.last, UInt8(ascii: "\n"), "newline-delimited")
  }

  func testCmuxNoAuthLineWhenSocketPasswordEmpty() {
    let (f, _, _, _, _, c, _) = makeCmux()
    XCTAssertEqual(f.run(Self.cmuxRequest(socketPassword: "")).result, "ok")
    XCTAssertFalse(c.sent.contains { $0.line.starts(with: Array("auth".utf8)) })
    XCTAssertEqual(c.sent.count, c.connects.count, "one request line per connection")
  }

  func testCmuxPasswordIsJsonEscapedInMemory() {
    let (f, o, _, _, _, c, _) = makeCmux()
    let pw = #"ex"amp\le1/"#
    o.answer = .success(Array(pw.utf8))
    XCTAssertEqual(f.run(Self.cmuxRequest()).result, "ok")
    XCTAssertEqual((c.method("surface.send_text")[0]["params"] as! [String: Any])["text"] as? String, pw)
  }

  func testCmuxEchoOnOrForegroundNotAllowedSendsNothing() {
    for st in [PaneTTYState(echo: true, foreground: ["sudo"]), PaneTTYState(echo: false, foreground: ["ssh"]),
               PaneTTYState(echo: false, foreground: ["sudo", "python3"]), PaneTTYState(echo: false, foreground: [])] {
      let (f, _, v, t, _, c, _) = makeCmux()
      t.state = st
      XCTAssertEqual(f.run(Self.cmuxRequest()), PaneFillOutcome(result: "not_offered", verified: false, returnPosted: false), "\(st)")
      XCTAssertEqual(v.calls, 0); XCTAssertFalse(c.typed); XCTAssertTrue(c.connects.isEmpty, "tty check before any socket call")
    }
    let (f, _, v, t, _, c, _) = makeCmux()
    t.state = nil
    XCTAssertEqual(f.run(Self.cmuxRequest()).result, "not_offered"); XCTAssertEqual(v.calls, 0); XCTAssertFalse(c.typed)
  }

  func testCmuxHashMismatchIsPromptGoneAndNotAPromptIsNotOffered() {
    let (f, _, v, _, _, c, _) = makeCmux()
    c.screen = "$ sudo true\nSorry, try again.\n[sudo] password for example:"
    XCTAssertEqual(f.run(Self.cmuxRequest()), PaneFillOutcome(result: "prompt_gone", verified: false, returnPosted: false))
    XCTAssertEqual(v.calls, 0); XCTAssertFalse(c.typed)
    let (f2, _, v2, _, _, c2, _) = makeCmux()
    c2.screen = "$ make\nContinue:"
    XCTAssertEqual(f2.run(Self.cmuxRequest(promptHash: PanePrompt.hash(screen: c2.screen)!)).result, "not_offered")
    XCTAssertEqual(v2.calls, 0); XCTAssertFalse(c2.typed)
    let (f3, _, v3, _, _, c3, _) = makeCmux()
    c3.fail = ["surface.read_text"]
    XCTAssertEqual(f3.run(Self.cmuxRequest()).result, "prompt_gone"); XCTAssertEqual(v3.calls, 0); XCTAssertFalse(c3.typed)
  }

  func testCmuxRejectedRestrictedUnavailableSendNothing() {
    for (ans, code) in [(UnlockVerifyResult.rejected, "rejected"), (.restricted, "restricted"), (.unavailable, "verify_unavailable")] {
      let (f, _, v, _, _, c, _) = makeCmux()
      v.answer = ans
      XCTAssertEqual(f.run(Self.cmuxRequest()).result, code); XCTAssertFalse(c.typed, code)
    }
  }

  func testCmuxWrongUserAndOpenFailureTouchNoSocket() {
    let (f, _, v, _, _, c, _) = makeCmux(user: "other-user")
    XCTAssertEqual(f.run(Self.cmuxRequest()).result, "wrong_user"); XCTAssertEqual(v.calls, 0); XCTAssertTrue(c.connects.isEmpty)
    let (f2, o2, _, _, _, c2, _) = makeCmux()
    o2.answer = .failure(.keyChanged)
    XCTAssertEqual(f2.run(Self.cmuxRequest()).result, "key_changed"); XCTAssertTrue(c2.connects.isEmpty)
  }

  func testCmuxAuthRefusedIsNotOffered() {
    for reply in [#"{"ok":false,"error":{"code":"unauthorized"}}"#, "ERROR: Access denied", "invalid password"] {
      let (f, _, v, _, _, c, _) = makeCmux()
      c.authReply = reply
      XCTAssertEqual(f.run(Self.cmuxRequest()), PaneFillOutcome(result: "not_offered", verified: false, returnPosted: false), reply)
      XCTAssertEqual(v.calls, 0); XCTAssertFalse(c.typed); XCTAssertTrue(c.requests.isEmpty, "no request after a refused auth")
    }
  }

  func testCmuxChangedDuringVerifyIsTargetChanged() {
    let (f, _, v, t, _, c, _) = makeCmux()
    v.onVerify = { t.state = PaneTTYState(echo: true, foreground: ["sudo"]) }
    XCTAssertEqual(f.run(Self.cmuxRequest()), PaneFillOutcome(result: "target_changed", verified: true, returnPosted: false))
    XCTAssertFalse(c.typed)
    let (f2, _, v2, _, _, c2, _) = makeCmux()
    v2.onVerify = { c2.screen = "$ sudo true\n$ " }
    XCTAssertEqual(f2.run(Self.cmuxRequest()).result, "target_changed"); XCTAssertFalse(c2.typed)
  }

  func testCmuxSendTextFailureIsTargetChangedNoEnter() {
    let (f, _, _, _, _, c, _) = makeCmux()
    c.fail = ["surface.send_text"]
    XCTAssertEqual(f.run(Self.cmuxRequest()), PaneFillOutcome(result: "target_changed", verified: true, returnPosted: false))
    XCTAssertEqual(c.method("surface.send_text").count, 1); XCTAssertTrue(c.method("surface.send_key").isEmpty)
  }

  func testCmuxEnterFailureIsUnknownNeverRetried() {
    let (f, _, _, _, _, c, _) = makeCmux()
    c.fail = ["surface.send_key"]
    XCTAssertEqual(f.run(Self.cmuxRequest()), PaneFillOutcome(result: "unknown", verified: true, returnPosted: false))
    XCTAssertEqual(c.method("surface.send_text").count, 1); XCTAssertEqual(c.method("surface.send_key").count, 1)
  }

  func testCmuxPromptStaysIsUnknownOneEnter() {
    let (f, _, _, _, _, c, _) = makeCmux()
    c.afterEnter = c.screen
    XCTAssertEqual(f.run(Self.cmuxRequest(resultWaitMs: 300, pollMs: 100)),
                   PaneFillOutcome(result: "unknown", verified: true, returnPosted: true))
    XCTAssertEqual(c.method("surface.send_key").count, 1); XCTAssertEqual(c.method("surface.send_text").count, 1)
    XCTAssertEqual(c.method("surface.read_text").count, 2 + 3, "two checks, then one read per poll")
  }

  func testCmuxSecretsNeverInAnyLogLine() {
    var all: [String] = []
    for edit in [{ (_: Cmux, _: Verifier) in }, { c, _ in c.authReply = "denied" }, { c, _ in c.fail = ["surface.send_text"] },
                 { c, _ in c.fail = ["surface.send_key"] }, { _, v in v.answer = .rejected }, { c, _ in c.afterEnter = c.screen }] {
      let (f, _, v, _, _, c, l) = makeCmux()
      edit(c, v)
      let o = f.run(Self.cmuxRequest())
      all += l.lines + [o.json]
    }
    XCTAssertFalse(all.isEmpty)
    for line in all {
      XCTAssertFalse(line.contains(Self.sentinel), line); XCTAssertFalse(line.contains(Self.socketPass), line)
    }
    let r = Self.cmuxRequest()
    XCTAssertFalse("\(r) \(String(reflecting: r)) \(r.target)".contains(Self.socketPass), "no print shows the socket password")
  }

  static func cmuxTarget(_ edit: (inout [String: Any]) -> Void = { _ in }) -> [String: Any] {
    var t: [String: Any] = ["kind": "cmux", "surface": PaneFillTests.surface, "tty": "/dev/ttys012", "leader": "200:1000", "promptHash": PaneFillTests.promptHash,
                            "socketPath": "/tmp/example-cmux.sock", "socketPassword": PaneFillTests.socketPass]
    edit(&t)
    return t
  }

  func testParseCmuxFrame() {
    guard case let .request(r) = PaneFillWire.parse(Self.frame { $0["target"] = Self.cmuxTarget() }) else { return XCTFail("parse") }
    XCTAssertEqual(r.target, .cmux(PaneFillCmuxTarget(surface: Self.surface, tty: "/dev/ttys012", leader: "200:1000", promptHash: Self.promptHash,
                                                      socketPath: "/tmp/example-cmux.sock", socketPassword: Array(Self.socketPass.utf8))))
    guard case .request = PaneFillWire.parse(Self.frame { $0["target"] = Self.cmuxTarget { $0["socketPassword"] = "" } }) else {
      return XCTFail("an empty socket password is allowed (no auth line)")
    }
    let bad: [(String, (inout [String: Any]) -> Void)] = [
      ("no socketPassword", { $0["socketPassword"] = nil }), ("socketPassword number", { $0["socketPassword"] = 1 }),
      ("socketPassword newline", { $0["socketPassword"] = "example\npass" }), ("socketPassword cr", { $0["socketPassword"] = "example\rpass" }),
      ("surface not uuid", { $0["surface"] = "surface:1" }), ("no surface", { $0["surface"] = nil }),
      ("socketPath relative", { $0["socketPath"] = "cmux.sock" }), ("no socketPath", { $0["socketPath"] = nil }),
      ("socketPath too long", { $0["socketPath"] = "/tmp/" + String(repeating: "x", count: 200) }),
      ("tty other", { $0["tty"] = "/etc/passwd" }), ("hash upper", { $0["promptHash"] = "569B2482A687D9AA" }),
      ("no tty", { $0["tty"] = nil }), ("no leader", { $0["leader"] = nil }), ("leader not a token", { $0["leader"] = "200" }),
    ]
    for (name, edit) in bad {
      guard case .bad = PaneFillWire.parse(Self.frame { $0["target"] = Self.cmuxTarget(edit) }) else { XCTFail(name); continue }
    }
  }

  // MARK: REAL cmux rig: a FAKE cmux socket server over a private tmux pane; live tty inspector + live socket

  /// The fake cmux server: checks "auth example-pass", answers read_text from capture-pane, types send_text through
  /// tmux load-buffer FROM STDIN + paste-buffer -d (never argv), send_key enter as send-keys Enter.
  final class FakeCmuxServer {
    let path: String, tmux: String, sock: String, pane: String
    let lock = NSLock()
    var authOK = 0, authBad = 0, sendTexts = 0, enters = 0, reads = 0
    var stop = false
    var fd: Int32 = -1
    var thread: Thread?
    init?(path: String, tmux: String, sock: String, pane: String) {
      self.path = path; self.tmux = tmux; self.sock = sock; self.pane = pane
      unlink(path)
      fd = socket(AF_UNIX, SOCK_STREAM, 0)
      guard fd >= 0 else { return nil }
      var a = sockaddr_un(); a.sun_family = sa_family_t(AF_UNIX)
      let p = Array(path.utf8)
      withUnsafeMutableBytes(of: &a.sun_path) { $0.copyBytes(from: p) }
      a.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
      let ok = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0 } }
      guard ok, listen(fd, 8) == 0 else { Darwin.close(fd); return nil }
      let t = Thread { [unowned self] in self.loop() }
      thread = t; t.start()
    }
    func shutdown() {
      lock.lock(); stop = true; lock.unlock()
      while thread?.isExecuting == true { usleep(10_000) }
      Darwin.close(fd); unlink(path)
    }
    func loop() {
      while true {
        lock.lock(); let s = stop; lock.unlock()
        if s { return }
        var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard poll(&p, 1, 50) > 0 else { continue }
        let c = accept(fd, nil, nil)
        guard c >= 0 else { continue }
        serve(c); Darwin.close(c)
      }
    }
    func readLine(_ c: Int32, _ buf: inout [UInt8]) -> [UInt8]? {
      var chunk = [UInt8](repeating: 0, count: 4096)
      while true {
        if let i = buf.firstIndex(of: 0x0A) { let l = Array(buf[..<i]); buf.removeFirst(i + 1); return l }
        let n = read(c, &chunk, chunk.count)
        if n <= 0 { return nil }
        buf += chunk[..<n]
      }
    }
    func write(_ c: Int32, _ o: [String: Any]) {
      let d = try! JSONSerialization.data(withJSONObject: o) + Data("\n".utf8)
      _ = d.withUnsafeBytes { Darwin.write(c, $0.baseAddress, d.count) }
    }
    func serve(_ c: Int32) {
      var buf: [UInt8] = []
      guard let first = readLine(c, &buf) else { return }
      guard first == Array("auth example-pass".utf8) else {
        lock.lock(); authBad += 1; lock.unlock()
        write(c, ["ok": false, "error": ["code": "unauthorized"]]); return
      }
      lock.lock(); authOK += 1; lock.unlock()
      _ = "OK\n".withCString { Darwin.write(c, $0, 3) }
      while let line = readLine(c, &buf) {
        guard let o = (try? JSONSerialization.jsonObject(with: Data(line))) as? [String: Any], let id = o["id"] as? String,
              let m = o["method"] as? String, let params = o["params"] as? [String: Any],
              params["surface_id"] as? String == PaneFillTests.surface else { write(c, ["ok": false]); return }
        let run = LiveTmuxRunner()
        switch m {
        case "surface.read_text":
          lock.lock(); reads += 1; lock.unlock()
          let r = run.run(bin: tmux, args: ["-S", sock, "capture-pane", "-p", "-J", "-t", pane], stdin: nil)
          write(c, ["id": id, "ok": r?.status == 0, "result": ["text": String(decoding: r?.out ?? Data(), as: UTF8.self)]])
        case "surface.send_text":
          lock.lock(); sendTexts += 1; lock.unlock()
          var bytes = Array(((params["text"] as? String) ?? "").utf8)
          let loaded = bytes.withUnsafeBytes { run.run(bin: tmux, args: ["-S", sock, "load-buffer", "-b", "hmxrig", "-"], stdin: $0) }
          UnlockRunner.zero(&bytes)
          let pasted = run.run(bin: tmux, args: ["-S", sock, "paste-buffer", "-d", "-b", "hmxrig", "-t", pane], stdin: nil)
          write(c, ["id": id, "ok": loaded?.status == 0 && pasted?.status == 0])
        case "surface.send_key":
          lock.lock(); enters += 1; lock.unlock()
          let ok = params["key"] as? String == "enter"
            && run.run(bin: tmux, args: ["-S", sock, "send-keys", "-t", pane, "Enter"], stdin: nil)?.status == 0
          write(c, ["id": id, "ok": ok])
        default: write(c, ["id": id, "ok": false])
        }
      }
    }
  }

  func cmuxRigRequest(tty: String, path: String, resultWaitMs: Int) -> PaneFillRequest {
    Self.cmuxRequest(allow: Self.rigAllow, tty: tty, socketPath: path, resultWaitMs: resultWaitMs, pollMs: 50)
  }

  func testRigCmuxFillsOverTheSocketNoSentinelInAnyProcessListOrPaneHistory() throws {
    let (pane, tty) = try startRig(echoOff: true)
    let tmux = rigTmux!, dir = rigDir!
    let path = "/tmp/hmxc" + String(UUID().uuidString.prefix(8)) + ".sock"
    guard let server = FakeCmuxServer(path: path, tmux: tmux, sock: rigSock, pane: pane) else { return XCTFail("fake cmux socket") }
    defer { server.shutdown() }
    let logs = LogBox()
    let fill = PaneFill(opener: Opener(), verifier: Verifier(), tty: LiveTTYInspector(), tmux: LiveTmuxRunner(), cmux: LiveCmuxSocket(), procs: Procs(tty: tty),
                        processUser: { "example-user" }, sleepMs: { usleep(useconds_t($0 * 1000)) }, log: { logs.lines.append($0) })
    let lock = NSLock()
    var samples = 0, hits = 0, stop = false
    let sampler = Thread {
      while true {
        lock.lock(); let s = stop; lock.unlock()
        if s { break }
        let out = Self.sh("/bin/ps", ["-axww", "-o", "args="])
        lock.lock(); samples += 1; if out.contains(Self.sentinel) || out.contains(Self.socketPass) { hits += 1 }; lock.unlock()
        usleep(2_000)
      }
    }
    sampler.start()
    usleep(50_000)
    let o = fill.run(cmuxRigRequest(tty: tty, path: path, resultWaitMs: 3000))
    lock.lock(); stop = true; lock.unlock()
    while sampler.isExecuting { usleep(10_000) }
    XCTAssertEqual(o, PaneFillOutcome(result: "ok", verified: true, returnPosted: true))
    lock.lock(); XCTAssertGreaterThan(samples, 0); XCTAssertEqual(hits, 0, "neither secret in any process list"); lock.unlock()
    var got = ""
    for _ in 0..<60 { got = (try? String(contentsOfFile: dir + "/got", encoding: .utf8)) ?? ""; if !got.isEmpty { break }; usleep(50_000) }
    let want = SHA256.hash(data: Data(Self.sentinel.utf8)).map { String(format: "%02x", $0) }.joined()
    XCTAssertTrue(got.hasPrefix(want), "the prompt read exactly the sentinel")
    XCTAssertFalse(Self.sh(tmux, ["-S", rigSock, "list-buffers"]).contains(Self.sentinel))
    let history = Self.sh(tmux, ["-S", rigSock, "capture-pane", "-p", "-S", "-", "-J", "-t", pane])
    XCTAssertTrue(history.contains("done")); XCTAssertFalse(history.contains(Self.sentinel), "pane history")
    server.lock.lock()
    XCTAssertEqual(server.authBad, 0); XCTAssertGreaterThan(server.authOK, 0)
    XCTAssertEqual(server.sendTexts, 1); XCTAssertEqual(server.enters, 1, "exactly one Enter")
    let line = "p64-cmux-rig: result=\(o.result) samples=\(samples) hits=\(hits) auth=\(server.authOK) sendText=\(server.sendTexts) enter=\(server.enters) reads=\(server.reads)"
    server.lock.unlock()
    for l in logs.lines { XCTAssertFalse(l.contains(Self.sentinel) || l.contains(Self.socketPass), l) }
    self.log(line)
  }

  func testRigCmuxEchoOnIsNotOfferedNothingSent() throws {
    let (pane, tty) = try startRig(echoOff: false)
    let tmux = rigTmux!, dir = rigDir!
    let path = "/tmp/hmxc" + String(UUID().uuidString.prefix(8)) + ".sock"
    guard let server = FakeCmuxServer(path: path, tmux: tmux, sock: rigSock, pane: pane) else { return XCTFail("fake cmux socket") }
    defer { server.shutdown() }
    let v = Verifier()
    let fill = PaneFill(opener: Opener(), verifier: v, tty: LiveTTYInspector(), tmux: LiveTmuxRunner(), cmux: LiveCmuxSocket(), procs: Procs(tty: tty),
                        processUser: { "example-user" }, sleepMs: { usleep(useconds_t($0 * 1000)) })
    let o = fill.run(cmuxRigRequest(tty: tty, path: path, resultWaitMs: 500))
    XCTAssertEqual(o, PaneFillOutcome(result: "not_offered", verified: false, returnPosted: false))
    XCTAssertEqual(v.calls, 0)
    usleep(300_000)
    XCTAssertFalse(FileManager.default.fileExists(atPath: dir + "/got"))
    server.lock.lock(); XCTAssertEqual(server.sendTexts, 0, "the fake server saw no send_text"); XCTAssertEqual(server.enters, 0)
    server.lock.unlock()
  }

  func testRigCmuxWrongSocketPasswordIsNotOffered() throws {
    let (pane, tty) = try startRig(echoOff: true)
    let path = "/tmp/hmxc" + String(UUID().uuidString.prefix(8)) + ".sock"
    guard let server = FakeCmuxServer(path: path, tmux: rigTmux!, sock: rigSock, pane: pane) else { return XCTFail("fake cmux socket") }
    defer { server.shutdown() }
    let fill = PaneFill(opener: Opener(), verifier: Verifier(), tty: LiveTTYInspector(), tmux: LiveTmuxRunner(), cmux: LiveCmuxSocket(), procs: Procs(tty: tty),
                        processUser: { "example-user" }, sleepMs: { _ in })
    let o = fill.run(Self.cmuxRequest(allow: Self.rigAllow, tty: tty, socketPath: path, socketPassword: "example-wrong",
                                      resultWaitMs: 500, pollMs: 50))
    XCTAssertEqual(o.result, "not_offered")
    server.lock.lock(); XCTAssertGreaterThan(server.authBad, 0); XCTAssertEqual(server.sendTexts, 0); server.lock.unlock()
  }


  // MARK: p64 PF3 plain cmux pane: its session leader and terminal (cmux's own tty record is empty for local panes)

  func testCmuxLeadersAreTheAppsSessionLeadersWithTheSurfaceIdsReadableThere() {
    let p = Procs()
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: p), [CmuxLeader(pid: 200, startUs: 1000, tty: "/dev/ttys012", claims: [Self.surface])])
    // the login shell hides its environment and sudo is root: a leader with no readable id is still listed
    let q = Procs(); q.env = [:]
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: q), [CmuxLeader(pid: 200, startUs: 1000, tty: "/dev/ttys012", claims: [])])
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: q)?.first?.token, "200:1000")
    // cmux started the shell itself (no login in between)
    let d = Procs()
    d.rows = [d.rows[0], CmuxProc(pid: 300, ppid: 100, uid: getuid(), tdev: 0x1000013, startUs: 7, path: nil)]
    d.env = [300: [Self.surface.lowercased()]]; d.unreadable = []; d.ttys = [0x1000013: "/dev/ttys013"]
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: d), [CmuxLeader(pid: 300, startUs: 7, tty: "/dev/ttys013", claims: [Self.surface])])
    // not the cmux app (other path, another user's cmux, the bundled CLI), a device that is not a terminal, no table
    let c = Procs(); c.rows[0] = CmuxProc(pid: 100, ppid: 1, uid: getuid(), tdev: -1, startUs: 10, path: "/tmp/example/cmux")
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: c), [])
    let c2 = Procs(); c2.rows[0] = CmuxProc(pid: 100, ppid: 1, uid: getuid() &+ 1, tdev: -1, startUs: 10, path: "/Applications/cmux.app/Contents/MacOS/cmux")
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: c2), [])
    let c3 = Procs(); c3.rows[0] = CmuxProc(pid: 100, ppid: 1, uid: getuid(), tdev: -1, startUs: 10, path: "/Applications/cmux.app/Contents/Resources/bin/cmux")
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: c3), [])
    let j = Procs(); j.ttys = [Procs.dev: "/dev/disk0"]
    XCTAssertEqual(CmuxSurfaceTTY.leaders(table: j), [])
    let i = Procs(); i.down = true
    XCTAssertNil(CmuxSurfaceTTY.leaders(table: i))
    XCTAssertEqual(CmuxSurfaceTTY.json(nil), #"{"leaders":null}"#)
    XCTAssertEqual(CmuxSurfaceTTY.json(CmuxSurfaceTTY.leaders(table: p)),
                   #"{"leaders":[{"claims":["0F6C2B1E-7A44-4C1D-9E35-2B8A6D4F1C90"],"pid":200,"start":"1000","tty":"/dev/ttys012"}]}"#)
  }

  func testCmuxVerifyNeedsTheSameLeaderOnThatTerminalAndNoOtherSurfacesId() {
    let p = Procs()
    XCTAssertTrue(CmuxSurfaceTTY.verify(surface: Self.surface, tty: "/dev/ttys012", token: "200:1000", table: p))
    XCTAssertTrue(CmuxSurfaceTTY.verify(surface: Self.surface.lowercased(), tty: "/dev/ttys012", token: "200:1000", table: p))
    let q = Procs(); q.env = [:]   // no readable id at all (real sudo in a login shell): the leader alone decides
    XCTAssertTrue(CmuxSurfaceTTY.verify(surface: Self.surface, tty: "/dev/ttys012", token: "200:1000", table: q))
    XCTAssertFalse(CmuxSurfaceTTY.verify(surface: Self.surface, tty: "/dev/ttys012", token: "200:1001", table: p))   // pid reused
    XCTAssertFalse(CmuxSurfaceTTY.verify(surface: Self.surface, tty: "/dev/ttys013", token: "200:1000", table: p))   // other terminal
    XCTAssertFalse(CmuxSurfaceTTY.verify(surface: "surface:1", tty: "/dev/ttys012", token: "200:1000", table: p))
    let other = "0F6C2B1E-7A44-4C1D-9E35-2B8A6D4F1C91"
    XCTAssertFalse(CmuxSurfaceTTY.verify(surface: other, tty: "/dev/ttys012", token: "200:1000", table: p))       // names another surface
    // another cmux terminal carries this surface's id
    let b = Procs()
    b.rows += [CmuxProc(pid: 210, ppid: 100, uid: 0, tdev: 0x1000021, startUs: 2000, path: nil),
               CmuxProc(pid: 211, ppid: 210, uid: getuid(), tdev: 0x1000021, startUs: 2100, path: nil)]
    b.env[211] = [Self.surface]; b.ttys[0x1000021] = "/dev/ttys021"
    XCTAssertFalse(CmuxSurfaceTTY.verify(surface: Self.surface, tty: "/dev/ttys012", token: "200:1000", table: b))
    let i = Procs(); i.down = true
    XCTAssertFalse(CmuxSurfaceTTY.verify(surface: Self.surface, tty: "/dev/ttys012", token: "200:1000", table: i))
  }

  func testProcargsReadsOnlyTheOneKeyOfTheStartEnvironment() {
    func procargs(argc: Int32, _ strings: [String], tail: [String] = []) -> [UInt8] {
      var b = withUnsafeBytes(of: argc.littleEndian) { Array($0) }
      b += Array("/bin/zsh".utf8) + [0, 0, 0, 0]
      for s in strings { b += Array(s.utf8) + [0] }
      b += [0]
      for s in tail { b += Array(s.utf8) + [0] }
      return b
    }
    let k = CmuxSurfaceTTY.envKey
    let b = procargs(argc: 2, ["-zsh", k + "=argv-fake", "FOO=a " + k + "=evil", "X" + k + "=x", k + "=" + Self.surface, "BAR="],
                     tail: [k + "=after-the-end"])
    XCTAssertEqual(CmuxSurfaceTTY.values(procargs: b, count: b.count, key: k), [Self.surface])
    XCTAssertEqual(CmuxSurfaceTTY.values(procargs: b, count: b.count, key: "BAR"), [""])
    XCTAssertNil(CmuxSurfaceTTY.values(procargs: procargs(argc: 5, ["-zsh"]), count: 20, key: k))   // argv cut short
    XCTAssertNil(CmuxSurfaceTTY.values(procargs: [1, 0], count: 2, key: k))
  }

  func testLiveProcessTableReadsThisProcess() {
    let t = LiveCmuxProcessTable()
    XCTAssertTrue(t.processes()?.contains { $0.pid == getpid() && $0.uid == getuid() } ?? false)
    XCTAssertEqual(t.environment(pid: getpid(), key: "HOME")?.count, 1)
    let absent = ["HMX", "P64", "ABSENT"].joined(separator: "_")
    XCTAssertEqual(t.environment(pid: getpid(), key: absent), [])
  }

  func testCmuxLeaderNotStillOnTheSurfacesTerminalIsNotOfferedNothingTyped() {
    let (f, _, v, _, _, c, _) = makeCmux(procs: Procs(tty: "/dev/ttys099"))
    XCTAssertEqual(f.run(Self.cmuxRequest()).result, "not_offered"); XCTAssertEqual(v.calls, 0); XCTAssertFalse(c.typed)
    let (f2, _, v2, _, _, c2, _) = makeCmux(procs: Procs(surface: "0F6C2B1E-7A44-4C1D-9E35-2B8A6D4F1C91"))
    XCTAssertEqual(f2.run(Self.cmuxRequest()).result, "not_offered"); XCTAssertEqual(v2.calls, 0); XCTAssertFalse(c2.typed)
    let (f4, _, v4, _, _, c4, _) = makeCmux()
    XCTAssertEqual(f4.run(Self.cmuxRequest(leader: "200:999")).result, "not_offered"); XCTAssertEqual(v4.calls, 0); XCTAssertFalse(c4.typed)
    // the pane closes and its terminal goes to a new leader while OpenDirectory verifies: target_changed, nothing typed
    let p = Procs()
    let (f3, _, v3, _, _, c3, _) = makeCmux(procs: p)
    v3.onVerify = { p.rows[1] = CmuxProc(pid: 200, ppid: 100, uid: 0, tdev: Procs.dev, startUs: 9000, path: nil) }
    XCTAssertEqual(f3.run(Self.cmuxRequest()).result, "target_changed"); XCTAssertEqual(v3.calls, 1); XCTAssertFalse(c3.typed)
  }

  func testParseCmuxFrameNeedsTheLeaderToken() {
    XCTAssertTrue(PaneFillWire.isLeaderToken("200:1798663755659523"))
    for bad in ["", "200", ":1", "200:", "a:1", "200:1:2", "-1:5", "200:" + String(repeating: "1", count: 21)] {
      XCTAssertFalse(PaneFillWire.isLeaderToken(bad), bad)
    }
  }

  /// REAL plain cmux pane (no tmux): opt-in. Make the pane yourself (scratch workspace, --focus false) running a fake
  /// prompt under a program named sudo (echo off, reads one line, writes its SHA-256 to got), then set
  /// HMX_P64_CMUX_RIG_SURFACE (its UUID), HMX_P64_CMUX_RIG_DIR (where got lands) and HMX_P64_CMUX_RIG_PASSWORD_FILE (the
  /// cmux socket password file, read here in memory only, as the Bridge holds CMUX_SOCKET_PASSWORD). Live process
  /// table, live terminal read, the real cmux socket with the product's own auth; FAKE sentinel and a fake verifier:
  /// nothing reaches OpenDirectory or sudo.
  func testRigRealPlainCmuxPaneFillsNoSentinelAnywhere() throws {
    let env = ProcessInfo.processInfo.environment
    guard let surface = env["HMX_P64_CMUX_RIG_SURFACE"], let dir = env["HMX_P64_CMUX_RIG_DIR"], let sock = env["CMUX_SOCKET_PATH"],
          let pwFile = env["HMX_P64_CMUX_RIG_PASSWORD_FILE"], let pwData = FileManager.default.contents(atPath: pwFile)
    else { throw XCTSkip("opt-in: HMX_P64_CMUX_RIG_SURFACE + HMX_P64_CMUX_RIG_DIR + HMX_P64_CMUX_RIG_PASSWORD_FILE name a plain cmux pane you made") }
    var pw = Array(pwData).filter { $0 != 0x0A && $0 != 0x0D }
    defer { UnlockRunner.zero(&pw) }
    let cmuxBin = "/Applications/cmux.app/Contents/Resources/bin/cmux"
    // The Bridge pairs the surface with its leader (lib/pane-fill.js matchCmuxLeader); here the prompt program carries
    // the id, so the leader whose terminal names it is the one.
    let all = CmuxSurfaceTTY.leaders(table: LiveCmuxProcessTable()) ?? []
    let named = all.filter { $0.claims == [UUID(uuidString: surface)?.uuidString ?? ""] }
    guard named.count == 1, let leader = named.first else { return XCTFail("PF3: no single cmux leader for the plain cmux pane") }
    let tty = leader.tty
    guard let st = LiveTTYInspector().inspect(tty: tty), !st.echo, st.foreground == ["sudo"] else { return XCTFail("PF3: echo off + sudo in front expected") }
    guard let hash = PanePrompt.hash(screen: Self.sh(cmuxBin, ["read-screen", "--surface", surface])) else { return XCTFail("no prompt line") }
    let logs = LogBox()
    let fill = PaneFill(opener: Opener(), verifier: Verifier(), tty: LiveTTYInspector(), tmux: Tmux(), cmux: LiveCmuxSocket(),
                        procs: LiveCmuxProcessTable(), processUser: { "example-user" }, sleepMs: { usleep(useconds_t($0 * 1000)) },
                        log: { logs.lines.append($0) })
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
    let base = Self.cmuxRequest(tty: tty, promptHash: hash, socketPath: sock, socketPassword: "", surface: surface,
                                resultWaitMs: 3000, pollMs: 50, leader: leader.token)
    let req = PaneFillRequest(opId: base.opId, context: base.context, expiresAtMs: base.expiresAtMs, envelope: base.envelope,
                              accountId: base.accountId, allow: base.allow, resultWaitMs: 3000, pollMs: 50,
                              target: .cmux(PaneFillCmuxTarget(surface: surface, tty: tty, leader: leader.token, promptHash: hash,
                                                               socketPath: sock, socketPassword: pw)))
    let o = fill.run(req)
    lock.lock(); stop = true; lock.unlock()
    while sampler.isExecuting { usleep(10_000) }
    XCTAssertEqual(o, PaneFillOutcome(result: "ok", verified: true, returnPosted: true))
    var got = ""
    for _ in 0..<60 { got = (try? String(contentsOfFile: dir + "/got", encoding: .utf8)) ?? ""; if !got.isEmpty { break }; usleep(50_000) }
    let want = SHA256.hash(data: Data(Self.sentinel.utf8)).map { String(format: "%02x", $0) }.joined()
    XCTAssertTrue(got.hasPrefix(want), "the prompt read exactly the sentinel")
    let history = Self.sh(cmuxBin, ["read-screen", "--surface", surface, "--scrollback"])
    let historyHits = history.contains(Self.sentinel) ? 1 : 0, logHits = logs.lines.filter { $0.contains(Self.sentinel) }.count
    XCTAssertTrue(history.contains("done")); XCTAssertEqual(historyHits, 0, "PF7 pane history"); XCTAssertEqual(logHits, 0, "PF7 helper log")
    lock.lock(); XCTAssertGreaterThan(samples, 0); XCTAssertEqual(hits, 0, "PF4: the sentinel never in a process list"); lock.unlock()
    self.log("p64-cmux-rig: plain-cmux-pane tty=found result=\(o.result) samples=\(samples) ps_hits=\(hits) history_hits=\(historyHits) log_hits=\(logHits)")
  }

  func log(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }
}
