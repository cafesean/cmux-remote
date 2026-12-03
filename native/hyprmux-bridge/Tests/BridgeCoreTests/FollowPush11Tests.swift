import XCTest
import CryptoKit
@testable import BridgeCore

/// P48-S11 (HMX-200): (1) an old 'Tunnel not found' line in tunnel.log no longer re-ensures on every launch;
/// (2) the core pass pushes serverId + followTokenHash with one ensure, marker on ready, backoff on failure.
/// Example values only.
final class FollowPush11Tests: WiredTests {
  let sid = "0123456789abcdef01234567"
  var down = false
  var tunnelPosts: [StubHubProtocol.Seen] { calls("POST", "/api/v1/apps/hyprmux/tunnels") }
  var follow: FollowIdentity { FollowIdentity(paths: state.paths) }
  var marker: FollowPushMarker { FollowPushMarker(paths: state.paths) }
  func coreLog() -> String { (try? String(contentsOfFile: state.paths.logsDir + "/core.log", encoding: .utf8)) ?? "" }
  func count(_ s: String, in t: String) -> Int { t.components(separatedBy: s).count - 1 }
  func tick(after s: TimeInterval = 0) { clock.t += s; session.coreTick(port: 4123, tokenEndpoint: nil) }
  func body(_ r: StubHubProtocol.Seen) -> [String: Any] { try! JSONSerialization.jsonObject(with: Data(r.body.utf8)) as! [String: Any] }

  override func setUpWithError() throws {
    try super.setUpWithError()
    session.ensureBodyMode = EnsureBodyMode()
    let base = StubHubProtocol.handler!
    StubHubProtocol.handler = { [unowned self] r in
      if down && r.method == "POST" && r.url.path == "/api/v1/apps/hyprmux/tunnels" { return (503, ["success": false, "error": ["code": "BUSY"]]) }
      return base(r)
    }
  }

  /// Signed in, Phone access on (one launch-path ensure), server-id present.
  func ready() throws {
    enforced = false
    try BridgeState.writePrivate(follow.serverIdPath, sid + "\n")
    _ = try signIn()
    session.setPhoneAccess(true, port: 4123)
    XCTAssertEqual(tunnelPosts.count, 1)
  }

  // MARK: (1) tunnel.log offset

  func testOldTunnelNotFoundLineBeforeLaunchDoesNotReEnsure() throws {
    enforced = false
    let log = state.paths.tunnelLogPath
    try BridgeState.mkdirPrivate(state.paths.logsDir)
    try "2026-11-22T00:00:00Z ERR Register tunnel error from server side error=\"Unauthorized: Tunnel not found\"\n"
      .write(toFile: log, atomically: false, encoding: .utf8)
    _ = try signIn()
    session.setPhoneAccess(true, port: 4123)
    XCTAssertEqual(tunnelPosts.count, 1)
    tick()
    tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 1, "an old line never re-ensures")
    XCTAssertFalse(coreLog().contains("tunnel-not-found"), coreLog())
    let h = try XCTUnwrap(FileHandle(forWritingAtPath: log))
    try h.seekToEnd()
    try h.write(contentsOf: Data("2026-11-22T00:05:00Z ERR Register tunnel error from server side error=\"Unauthorized: Tunnel not found\"\n".utf8))
    try h.close()
    tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 2, "a line written after the first check re-ensures")
    tick(after: 10)
    tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 2, "exactly once")
    XCTAssertEqual(count("tunnel-not-found action=re_ensure", in: coreLog()), 1, coreLog())
  }

  // MARK: (2) follow push

  func testPushRunsOnceAfterSettleWithFieldsAndWritesMarker() throws {
    try ready()
    tick()                                       // launch-ready: schedules the push
    tick(after: BridgeLimits.followPushBackoffSeconds - 1)
    XCTAssertEqual(tunnelPosts.count, 1, "not before the settle")
    tick(after: 1)
    XCTAssertEqual(tunnelPosts.count, 2)
    let b = body(tunnelPosts[1])
    let hash = try XCTUnwrap(follow.tokenHash())
    XCTAssertEqual(b["serverId"] as? String, sid)
    XCTAssertEqual(b["followTokenHash"] as? String, hash)
    XCTAssertEqual(marker.read(), FollowPushMarker.digest(serverId: sid, tokenHash: hash))
    XCTAssertEqual(((try FileManager.default.attributesOfItem(atPath: marker.path)[.posixPermissions]) as! NSNumber).intValue, 0o600)
    tick(after: 500); tick(after: 5000)
    XCTAssertEqual(tunnelPosts.count, 2, "marker matches: no further push")
    XCTAssertTrue(coreLog().contains("follow-push result=ready marker=written"), coreLog())
  }

  func testMarkerFromEarlierLaunchSkipsPushAndRotationPushesAgain() throws {
    try ready()
    XCTAssertTrue(marker.write(FollowPushMarker.digest(serverId: sid, tokenHash: try XCTUnwrap(follow.tokenHash()))))
    tick(); tick(after: 1000)
    XCTAssertEqual(tunnelPosts.count, 1, "already pushed by an earlier launch")
    follow.rotate(reason: "owner_change", logsDir: nil)
    tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 2, "new hash -> push")
    XCTAssertEqual(body(tunnelPosts[1])["followTokenHash"] as? String, follow.tokenHash())
    tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 2)
  }

  func testFailedPushBacksOffDoublingToCapThenReadyWritesMarker() throws {
    try ready()
    tick()
    down = true
    tick(after: BridgeLimits.followPushBackoffSeconds)
    XCTAssertEqual(tunnelPosts.count, 3, "one ensure = attempt + retry")
    XCTAssertNil(marker.read(), "unreachable leaves the marker")
    var wait = BridgeLimits.followPushBackoffSeconds
    var posts = tunnelPosts.count
    for _ in 0..<8 {
      tick(after: wait - 1)
      XCTAssertEqual(tunnelPosts.count, posts, "no retry before \(wait) s")
      tick(after: 1)
      XCTAssertEqual(tunnelPosts.count, posts + 2, "retry at \(wait) s")
      posts = tunnelPosts.count
      wait = min(wait * 2, BridgeLimits.followPushBackoffMaxSeconds)
    }
    XCTAssertEqual(wait, BridgeLimits.followPushBackoffMaxSeconds)
    XCTAssertTrue(coreLog().contains("follow-push result=unreachable retry_s=3600"), coreLog())
    XCTAssertFalse(coreLog().contains("retry_s=7200"), coreLog())
    down = false
    tick(after: wait)
    XCTAssertEqual(tunnelPosts.count, posts + 1)
    XCTAssertNotNil(marker.read())
    tick(after: 7200)
    XCTAssertEqual(tunnelPosts.count, posts + 1)
  }

  func testUnreadableOrGarbledMarkerIsUnknownAndPushesWithoutLooping() throws {
    try ready()
    try "garbled\n".write(toFile: marker.path, atomically: false, encoding: .utf8)
    tick(); tick(after: BridgeLimits.followPushBackoffSeconds)
    XCTAssertEqual(tunnelPosts.count, 2, "garbled marker = unknown -> push")
    XCTAssertNotNil(marker.read(), "replaced with the pushed digest")
    // a marker that cannot be read or written (a directory) pushes once per identity, never once per pass
    try FileManager.default.removeItem(atPath: marker.path)
    try FileManager.default.createDirectory(atPath: marker.path, withIntermediateDirectories: true)
    follow.rotate(reason: "owner_change", logsDir: nil)
    tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 3)
    tick(after: 10); tick(after: 10)
    XCTAssertEqual(tunnelPosts.count, 3)
    XCTAssertTrue(coreLog().contains("follow-push result=ready marker=failed"), coreLog())
  }

  func testNoPushWhileEnsureInFlightPhoneOffSignedOutOrPortOnly() throws {
    try ready()
    tick()
    clock.t += BridgeLimits.followPushBackoffSeconds
    // another ensure holds ensure.lock
    let fd = open(state.paths.ensureLockPath, O_RDWR | O_CREAT, 0o600)
    XCTAssertEqual(flock(fd, LOCK_EX), 0)
    tick()
    XCTAssertEqual(tunnelPosts.count, 1, "ensure in flight")
    flock(fd, LOCK_UN); close(fd)
    // port-only mode (hub 400 this launch): the fields cannot land
    let portOnly = EnsureBodyMode(); portOnly.setPortOnly()
    session.ensureBodyMode = portOnly
    tick()
    XCTAssertEqual(tunnelPosts.count, 1, "port only")
    session.ensureBodyMode = EnsureBodyMode()
    session.setPhoneAccess(false, port: 4123)
    tick()
    XCTAssertEqual(tunnelPosts.count, 1, "phone access off")
    session.setPhoneAccess(true, port: 4123)
    XCTAssertEqual(tunnelPosts.count, 2)
    try FileManager.default.removeItem(atPath: follow.serverIdPath)
    tick()
    XCTAssertEqual(tunnelPosts.count, 2, "serverId unreadable")
    try BridgeState.writePrivate(follow.serverIdPath, sid + "\n")
    tick()
    XCTAssertEqual(tunnelPosts.count, 3, "all conditions hold")
  }
}
