import XCTest
@testable import BridgeCore

/// HMX20-04: a token refresh failure (network or invalid_grant) never runs the owner change and never deletes
/// the live hub tunnel. Only an explicit Sign Out or a sign-in as a different account does.
final class NoAutoTunnelDeleteTests: WiredTests {
  func wrap(_ f: @escaping (StubHubProtocol.Seen) -> (Int, Any)?) {
    let base = StubHubProtocol.handler!
    StubHubProtocol.handler = { r in f(r) ?? base(r) }
  }
  var deletes: [StubHubProtocol.Seen] { calls("DELETE", "/api/v1/apps/hyprmux/tunnels/me") }
  var refreshes: Int { calls("POST", "/oauth/token").filter { $0.body.contains("grant_type=refresh_token") }.count }
  var coreLog: String { (try? String(contentsOfFile: state.paths.logsDir + "/core.log", encoding: .utf8)) ?? "" }

  /// Signed in as A with Phone access on and the live tunnel t1.
  func live() throws -> BridgeSession.PendingSignIn {
    enforced = false
    let p = try signIn("A")
    XCTAssertEqual(session.setPhoneAccess(true, port: 4123), .ready(id: "t1", hostname: "abc1.hyprmux.com"))
    XCTAssertTrue(agents.registered.contains(.tunnel))
    return p
  }

  func refreshAnswers(_ status: Int, _ body: Any) {
    wrap { $0.url.path == "/oauth/token" && $0.body.contains("grant_type=refresh_token") ? (status, body) : nil }
  }

  // (a) invalid_grant: owner, tunnel agent, Phone access and last-tunnel stay; tokens dropped; needs sign-in; reason logged
  func testRefreshInvalidGrantKeepsTunnel() throws {
    let p = try live()
    let epoch = OwnerFiles(paths: state.paths, keychain: kc).readOwner().ownerEpoch
    refreshAnswers(400, ["error": "invalid_grant"])
    clock.t += 545
    session.coreTick(port: 4123, tokenEndpoint: p.token)
    XCTAssertEqual(refreshes, 1)
    XCTAssertEqual(session.ownerSub, "A")
    XCTAssertEqual(OwnerFiles(paths: state.paths, keychain: kc).readOwner().ownerEpoch, epoch)
    XCTAssertFalse(session.queue.hasPending)
    XCTAssertTrue(session.queue.load().isEmpty)
    XCTAssertTrue(deletes.isEmpty)
    XCTAssertTrue(agents.registered.contains(.tunnel))
    XCTAssertTrue(state.phoneAccessOn)
    XCTAssertEqual(state.readLastTunnel(), LastTunnel(id: "t1", hostname: "abc1.hyprmux.com"))
    XCTAssertTrue(session.needsSignIn)
    XCTAssertNil(kc.items["com.hyprmux.bridge/connect-refresh"])
    XCTAssertFalse(FileManager.default.fileExists(atPath: state.paths.hubAccessTokenPath))
    XCTAssertTrue(coreLog.contains("needs-sign-in reason=refresh_invalid_grant"), coreLog)
    XCTAssertFalse(coreLog.contains("RT-A"))
    // no refresh loop: nothing left to refresh with
    clock.t += 600
    session.coreTick(port: 4123, tokenEndpoint: p.token)
    XCTAssertEqual(refreshes, 1)
    XCTAssertTrue(deletes.isEmpty)
    XCTAssertTrue(agents.registered.contains(.tunnel))
  }

  // (b) network failure: unchanged, owner + tokens kept, not needs sign-in
  func testRefreshNetworkFailureKeepsOwner() throws {
    let p = try live()
    refreshAnswers(-1, [:])
    clock.t += 545
    session.coreTick(port: 4123, tokenEndpoint: p.token)
    XCTAssertEqual(refreshes, 1)
    XCTAssertEqual(session.ownerSub, "A")
    XCTAssertFalse(session.needsSignIn)
    XCTAssertEqual(kc.items["com.hyprmux.bridge/connect-refresh"], Data("RT-A".utf8))
    XCTAssertTrue(deletes.isEmpty)
    XCTAssertFalse(session.queue.hasPending)
    XCTAssertTrue(agents.registered.contains(.tunnel))
    XCTAssertTrue(state.phoneAccessOn)
  }

  // (c) explicit Sign Out still stops the tunnel and sends the install-key DELETE; reason logged
  func testExplicitSignOutStillDeletesTunnel() throws {
    _ = try live()
    try session.signOut()
    XCTAssertNil(session.ownerSub)
    XCTAssertFalse(session.needsSignIn)
    XCTAssertFalse(agents.registered.contains(.tunnel))
    XCTAssertEqual(deletes.map { $0.url.query }, ["id=t1"])
    XCTAssertTrue(coreLog.contains("sign-out reason=explicit"), coreLog)
  }

  // (d) sign in again as the same account after (a): no owner change, no delete, tunnel kept
  func testSameAccountSignInAfterInvalidGrantKeepsTunnel() throws {
    let p = try live()
    let epoch = OwnerFiles(paths: state.paths, keychain: kc).readOwner().ownerEpoch
    refreshAnswers(400, ["error": "invalid_grant"])
    clock.t += 545
    session.coreTick(port: 4123, tokenEndpoint: p.token)
    XCTAssertTrue(session.needsSignIn)
    _ = try signIn("A")
    XCTAssertFalse(session.needsSignIn)
    XCTAssertEqual(session.ownerSub, "A")
    XCTAssertEqual(OwnerFiles(paths: state.paths, keychain: kc).readOwner().ownerEpoch, epoch)
    XCTAssertTrue(deletes.isEmpty)
    XCTAssertFalse(session.queue.hasPending)
    XCTAssertTrue(agents.registered.contains(.tunnel))
    XCTAssertTrue(state.phoneAccessOn)
    XCTAssertFalse(coreLog.contains("sign-out reason="), coreLog)
  }

  // a different account after needs sign-in is an owner change: old tunnel deleted, reason logged
  func testOtherAccountSignInAfterInvalidGrantIsOwnerChange() throws {
    let p = try live()
    refreshAnswers(400, ["error": "invalid_grant"])
    clock.t += 545
    session.coreTick(port: 4123, tokenEndpoint: p.token)
    _ = try signIn("B")
    XCTAssertEqual(session.ownerSub, "B")
    XCTAssertEqual(deletes.map { $0.url.query }, ["id=t1"])
    XCTAssertFalse(agents.registered.contains(.tunnel))
    XCTAssertTrue(coreLog.contains("sign-out reason=owner_change"), coreLog)
  }
}
