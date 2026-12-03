import XCTest
import CryptoKit
@testable import BridgeCore

/// P48-S04/S09 (HMX-200): ensure carries serverId + followTokenHash; 400 -> one {port} retry, then {port} until launch;
/// 409 follow_token_conflict -> one rotation + retry; owner change rotates, same-account sign-in does not.
/// Example values only.
final class FollowToken48Tests: XCTestCase {
  var home = ""
  var paths: BridgePaths!
  var follow: FollowIdentity!
  var clock: FakeClock!
  var hub: StubHub!
  let key = Curve25519.Signing.PrivateKey()
  let sid = "0123456789abcdef01234567"
  let good: [String: Any] = ["id": "t1", "hostname": "abc123.hyprmux.com", "tunnelToken": "tok-1"]

  override func setUpWithError() throws {
    home = NSTemporaryDirectory() + "follow-\(UUID().uuidString)"
    paths = BridgePaths(home: home)
    try BridgeState.mkdirPrivate(paths.stateDir)
    follow = FollowIdentity(paths: paths)
    clock = FakeClock()
    clock.t = 1_000_000
    hub = StubHub(clock)
  }
  override func tearDownWithError() throws { try? FileManager.default.removeItem(atPath: home) }

  func client(_ mode: EnsureBodyMode = EnsureBodyMode()) -> HubTunnelClient {
    HubTunnelClient(transport: hub, clock: clock, key: key, follow: follow, bodyMode: mode, logsDir: paths.logsDir)
  }
  func body(_ i: Int) -> [String: Any] {
    try! JSONSerialization.jsonObject(with: Data(hub.sent[i].body!.utf8)) as! [String: Any]
  }
  /// The hub's real envelope (hub followTokenConflict): error.code CONFLICT, details.reason only.
  let conflict = HubReply.response(status: 409, body: try! JSONSerialization.data(withJSONObject:
    ["success": false, "error": ["code": "CONFLICT", "message": "This follow token is registered to another Mac",
                                 "details": ["reason": "follow_token_conflict"]]]))
  func writeServerId() throws { try BridgeState.writePrivate(follow.serverIdPath, sid + "\n") }
  func mode(_ p: String) throws -> Int { ((try FileManager.default.attributesOfItem(atPath: p)[.posixPermissions]) as! NSNumber).intValue }

  func testEnsureBodyHasServerIdAndHashOfTokenFileAndIsSigned() throws {
    try writeServerId()
    hub.replies = [StubHub.ok(good)]
    let (s, _) = client().ensure(port: 4123, bearer: "AT")
    XCTAssertEqual(s, .ready(id: "t1", hostname: "abc123.hyprmux.com"))
    let tok = try String(contentsOfFile: follow.tokenPath, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    XCTAssertEqual(Data(base64Encoded: tok.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "=")?.count, 32)
    XCTAssertEqual(try mode(follow.tokenPath), 0o600)
    let b = body(0)
    XCTAssertEqual(b["port"] as? Int, 4123)
    XCTAssertEqual(b["serverId"] as? String, sid)
    let h = b["followTokenHash"] as! String
    XCTAssertEqual(h, SHA256.hash(data: Data(tok.utf8)).map { String(format: "%02x", $0) }.joined())
    XCTAssertNotNil(h.range(of: "^[0-9a-f]{64}$", options: .regularExpression))
    // install-key signature covers the new body
    let r = hub.sent[0]
    let pub = try Curve25519.Signing.PublicKey(rawRepresentation: key.publicKey.rawRepresentation)
    let sigB64 = r.headers["x-hmx-sig"]!.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let sig = Data(base64Encoded: sigB64 + String(repeating: "=", count: (4 - sigB64.count % 4) % 4))!
    XCTAssertTrue(pub.isValidSignature(sig, for: Data(InstallKeySigner.signingString(method: "POST", path: HubTunnelClient.tunnelsPath,
                                                                                    ts: r.headers["x-hmx-ts"]!, body: r.body!).utf8)))
  }

  func testTokenMintedOnceAndUnreadableFileNeverReplaced() throws {
    let t1 = follow.token()
    XCTAssertNotNil(t1)
    XCTAssertEqual(follow.token(), t1, "minted once")
    XCTAssertEqual(FollowIdentity(paths: paths).token(), t1, "survives a new instance (restart)")
    try "garbled!\n".write(toFile: follow.tokenPath, atomically: false, encoding: .utf8)
    XCTAssertNil(follow.token())
    XCTAssertEqual(try String(contentsOfFile: follow.tokenPath, encoding: .utf8), "garbled!\n", "kept as is")
  }

  func testFailedReadsSendPortOnly() throws {
    try FileManager.default.createDirectory(atPath: follow.tokenPath, withIntermediateDirectories: true)   // unreadable
    hub.replies = [StubHub.ok(good)]
    _ = client().ensure(port: 4123, bearer: "AT")
    XCTAssertEqual(hub.sent[0].body, "{\"port\":4123}")
  }

  func testHub400RetriesOnceWithPortOnlyAndKeepsPortOnlyUntilLaunch() throws {
    try writeServerId()
    let m = EnsureBodyMode()
    hub.replies = [StubHub.err(400, "VALIDATION_ERROR"), StubHub.ok(good)]
    let (s, _) = client(m).ensure(port: 4123, bearer: "AT")
    XCTAssertEqual(s, .ready(id: "t1", hostname: "abc123.hyprmux.com"))
    XCTAssertEqual(hub.sent.count, 2)
    XCTAssertNotNil(body(0)["followTokenHash"])
    XCTAssertEqual(hub.sent[1].body, "{\"port\":4123}")
    hub.replies = [StubHub.ok(good)]
    _ = client(m).ensure(port: 4123, bearer: "AT")
    XCTAssertEqual(hub.sent[2].body, "{\"port\":4123}", "port only until next launch")
    let log = try String(contentsOfFile: paths.logsDir + "/core.log", encoding: .utf8)
    XCTAssertTrue(log.contains("hub_400"))
  }

  func testConflictRotatesOnceAndRetries() throws {
    try writeServerId()
    hub.replies = [conflict, StubHub.ok(good)]
    let before = follow.token()!
    let (s, _) = client().ensure(port: 4123, bearer: "AT")
    XCTAssertEqual(s, .ready(id: "t1", hostname: "abc123.hyprmux.com"))
    XCTAssertEqual(hub.sent.count, 2)
    let after = follow.token()!
    XCTAssertNotEqual(after, before)
    XCTAssertEqual(body(0)["followTokenHash"] as? String, FollowIdentity.hash(before))
    XCTAssertEqual(body(1)["followTokenHash"] as? String, FollowIdentity.hash(after))
    XCTAssertEqual(try mode(follow.tokenPath), 0o600)
  }

  func testSecondConflictSendsPortOnlyAndLogsNoHash() throws {
    try writeServerId()
    hub.replies = [conflict, conflict, StubHub.ok(good)]
    let (s, _) = client().ensure(port: 4123, bearer: "AT")
    XCTAssertEqual(s, .ready(id: "t1", hostname: "abc123.hyprmux.com"))
    XCTAssertEqual(hub.sent.count, 3, "one rotation, one retry, then {port}")
    XCTAssertEqual(hub.sent[2].body, "{\"port\":4123}")
    let log = try String(contentsOfFile: paths.logsDir + "/core.log", encoding: .utf8)
    XCTAssertTrue(log.contains("follow_token_conflict_again"))
    XCTAssertFalse(log.contains(follow.token()!) || log.contains(FollowIdentity.hash(follow.token()!)), "no token, no hash in logs")
  }

  func testOwnerChangeRotatesSameAccountSignOutDoesNot() throws {
    let t0 = follow.token()!
    XCTAssertFalse(follow.noteSignIn(sub: "sub-a", previousOwner: nil, logsDir: nil), "first sign-in")
    XCTAssertEqual(follow.token(), t0)
    // Sign Out (owner nil) then the same account signs back in
    XCTAssertFalse(follow.noteSignIn(sub: "sub-a", previousOwner: nil, logsDir: nil))
    XCTAssertEqual(follow.token(), t0)
    // Sign Out, then a different account
    XCTAssertTrue(follow.noteSignIn(sub: "sub-b", previousOwner: nil, logsDir: nil))
    let t1 = follow.token()!
    XCTAssertNotEqual(t1, t0)
    // direct owner change (signed in as b, c signs in)
    XCTAssertTrue(follow.noteSignIn(sub: "sub-c", previousOwner: "sub-b", logsDir: nil))
    XCTAssertNotEqual(follow.token(), t1)
  }
}
