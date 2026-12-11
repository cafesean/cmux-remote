import XCTest
@testable import BridgeCore

/// p56 S4e: Connect a Device follows core's tunnel ensure after its own came back unreachable.
final class ConnectFollowP56Tests: XCTestCase {
  final class FakeConnect: ConnectFlowEnv {
    var publishedHost: String?
    var tunnelUsable = false
    var ensureResult: TunnelState? = .unreachable
    var gen = 0
    var coreHost: String?
    /// After this many waits core's own retry lands: generation bumps and last-tunnel holds the host.
    var coreReadyAfterWaits: Int?
    var wanted = true
    var ensures = 0
    var waits = 0
    var waiting: [String] = []
    var upHosts: [String?] = []
    var pairings = 0
    var pairing: PairingStart = .link("hyprmux://pair?u=https%3A%2F%2Fm.hyprmux.com&c=ABCD")

    func ensure() -> TunnelState? { ensures += 1; return ensureResult }
    func ensureGeneration() -> Int { gen }
    func ensuredHost() -> String? { coreHost }
    func stillWanted() -> Bool { wanted }
    func showWaiting(_ status: String) { waiting.append(status) }
    func waitUntilUp(host: String?) { upHosts.append(host) }
    func startPairing() -> PairingStart { pairings += 1; return pairing }
    func wait(_ seconds: TimeInterval) {
      waits += 1
      if let n = coreReadyAfterWaits, waits >= n { gen = 1; coreHost = "m.hyprmux.com" }
    }
  }

  func testUnreachableThenCoreReadyShowsQRWithoutAClick() {
    let f = FakeConnect()
    f.coreReadyAfterWaits = 3
    let (result, status) = ConnectFlow.run(f)
    XCTAssertEqual(f.ensures, 1, "follows core; starts no second ensure")
    XCTAssertEqual(f.waiting, [ConnectFlow.followingText])
    XCTAssertEqual(f.upHosts, ["m.hyprmux.com"])
    XCTAssertEqual(f.pairings, 1)
    guard case .link? = result else { return XCTFail("expected the QR link, got \(String(describing: result))") }
    XCTAssertEqual(status, "Scan with the HyprMux app")
  }

  func testStaleLastTunnelWithoutANewEnsureDoesNotCount() {
    let f = FakeConnect()
    f.coreHost = "old.hyprmux.com"   // last-tunnel from before; core has not ensured since
    let (result, status) = ConnectFlow.run(f, followSeconds: 6, every: 2)
    XCTAssertNil(result)
    XCTAssertEqual(status, TunnelState.unreachableText)
    XCTAssertEqual(f.pairings, 0)
  }

  func testCoreNeverReadyIsARealFailureForTryAgain() {
    let f = FakeConnect()
    let (result, status) = ConnectFlow.run(f, followSeconds: 10, every: 2)
    XCTAssertNil(result)
    XCTAssertEqual(status, TunnelState.unreachableText)
    XCTAssertEqual(f.waits, 5)
    XCTAssertEqual(f.ensures, 1)
  }

  func testDefaultFollowWindowFromBridgeLimits() {
    let f = FakeConnect()
    _ = ConnectFlow.run(f)
    XCTAssertEqual(f.waits, Int(BridgeLimits.connectFollowSeconds / BridgeLimits.connectFollowIntervalSeconds))
  }

  func testClosedWindowStopsFollowing() {
    let f = FakeConnect()
    f.wanted = false
    let (result, _) = ConnectFlow.run(f)
    XCTAssertNil(result)
    XCTAssertEqual(f.waits, 0)
  }

  func testLimitFailsAtOnceWithoutFollowing() {
    let f = FakeConnect()
    f.ensureResult = .limit(upgradeUrl: nil)
    let (result, status) = ConnectFlow.run(f)
    XCTAssertNil(result)
    XCTAssertEqual(status, "Free plan: 1 machine. Upgrade to connect this Mac.")
    XCTAssertEqual(f.waits, 0)
    XCTAssertTrue(f.waiting.isEmpty)
  }

  func testNoSessionAsksToSignIn() {
    let f = FakeConnect()
    f.ensureResult = .signInRequired
    XCTAssertEqual(ConnectFlow.run(f).1, "Sign in to connect a device.")
  }

  func testReadyEnsurePairsAtOnce() {
    let f = FakeConnect()
    f.ensureResult = .ready(id: "t1", hostname: "m.hyprmux.com")
    let (result, _) = ConnectFlow.run(f)
    XCTAssertEqual(f.upHosts, ["m.hyprmux.com"])
    XCTAssertEqual(f.waits, 0)
    guard case .link? = result else { return XCTFail("expected link") }
  }

  func testUsableTunnelSkipsTheEnsure() {
    let f = FakeConnect()
    f.tunnelUsable = true
    f.publishedHost = "m.hyprmux.com"
    _ = ConnectFlow.run(f)
    XCTAssertEqual(f.ensures, 0)
    XCTAssertEqual(f.upHosts, ["m.hyprmux.com"])
    XCTAssertEqual(f.pairings, 1)
  }
}
