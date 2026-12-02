import XCTest
import CryptoKit
@testable import BridgeCore

/// launchctl stand-in whose `print` cannot spawn (status 127) for every label.
final class SpawnFailRunner: CommandRunner, @unchecked Sendable {
  func run(_ path: String, _ args: [String]) -> (status: Int32, output: String) { (127, "") }
}

/// HMX21-05 (L5): the Bridge heals itself.
final class SelfHeal21Tests: WiredTests {
  func wantTunnel() throws {
    try state.setPhoneAccess(true)
    try state.writeTunnelToken("tok-x")
  }

  func coreLog() -> String { (try? String(contentsOfFile: state.paths.logsDir + "/core.log", encoding: .utf8)) ?? "" }

  // B1: one agent's register error keeps the others and names the failing agent.
  func testB1PartialFailureKeepsOtherAgentsAndNamesTheFailingOne() throws {
    try wantTunnel()
    agents.failOn = .tunnel
    let phase = coord.registerRequired()
    guard case .failed(let why) = phase else { return XCTFail("\(phase)") }
    XCTAssertTrue(why.contains("tunnel"), why)
    XCTAssertEqual(agents.registered, [.daemon, .server, .core])
    XCTAssertFalse(agents.log.contains("-daemon") || agents.log.contains("-server") || agents.log.contains("-core"))
  }

  // B1: a launchctl that cannot spawn (127) is "unknown", never "not loaded": no restart.
  func testB1SpawnFailureIsNotTreatedAsNotLoaded() {
    let c = AgentCoordinator(agents: agents, legacy: LegacyGuard(launchctl: Launchctl(runner: SpawnFailRunner(), uid: 501),
                                                                 launchAgentsDir: home + "/none"), state: state)
    _ = c.registerRequired()
    XCTAssertFalse(agents.log.contains { $0.hasPrefix("-") }, "\(agents.log)")
  }

  // B1 + B2: the core loop pass retries the failed agent after the heal interval, and only then.
  func testCoreHealRetriesFailedAgentOnLaterPass() throws {
    try wantTunnel()
    agents.failOn = .tunnel
    _ = coord.registerRequired()
    let heal = CoreHeal(coordinator: coord, clock: clock, logsDir: state.paths.logsDir)
    agents.failOn = nil
    heal.pass()
    XCTAssertFalse(agents.registered.contains(.tunnel), "retry waits for the heal interval")
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertTrue(agents.registered.contains(.tunnel))
    XCTAssertTrue(coreLog().contains("agent-heal"))
    let n = agents.log.count
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertEqual(agents.log.count, n, "healthy: no further register calls")
  }

  // B2: a reregister failure at launch leaves the previous agents registered (never "all off").
  func testB2ReregisterFailureLeavesOthersRegistered() throws {
    for a in [BridgeAgent.daemon, .server, .core] { try agents.register(a) }
    agents.failOn = .server
    let phase = coord.reregisterRequired(skipping: [.core])
    guard case .failed(let why) = phase else { return XCTFail("\(phase)") }
    XCTAssertTrue(why.contains("server"), why)
    XCTAssertTrue(agents.registered.contains(.daemon))
    XCTAssertTrue(agents.registered.contains(.core))
    let heal = CoreHeal(coordinator: coord, clock: clock, logsDir: state.paths.logsDir)
    agents.failOn = nil
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertEqual(agents.registered, [.daemon, .server, .core])
  }

  // B3: the token endpoint is re-discovered on a later pass when the first discovery failed.
  func testB3TokenEndpointRediscoveredAfterOfflineBoot() {
    let ok = StubHubProtocol.handler!
    StubHubProtocol.handler = { r in r.url.path == "/.well-known/openid-configuration" ? (503, [:]) : ok(r) }
    XCTAssertNil(session.resolveTokenEndpoint())
    XCTAssertTrue(coreLog().contains("token-discover"))
    StubHubProtocol.handler = ok
    XCTAssertNil(session.resolveTokenEndpoint(), "no retry before the interval")
    XCTAssertEqual(calls("GET", "/.well-known/openid-configuration").count, 1)
    clock.t += BridgeLimits.discoverRetrySeconds
    XCTAssertEqual(session.resolveTokenEndpoint(), "https://auth.example.test/oauth/token")
    XCTAssertEqual(session.resolveTokenEndpoint(), "https://auth.example.test/oauth/token")
    XCTAssertEqual(calls("GET", "/.well-known/openid-configuration").count, 2, "cached after success")
  }

  // B4: a nil session (keychain read failure) is logged with its reason and retried on later passes.
  func testB4SessionLoaderLogsAndRetries() {
    var fail = true
    var made = 0
    let loader = CoreSessionLoader<Int>(clock: clock, logsDir: state.paths.logsDir) {
      made += 1
      if fail { throw BridgeError.io("keychain") }
      return 7
    }
    XCTAssertNil(loader.current())
    XCTAssertTrue(coreLog().contains("core-session-unavailable"))
    XCTAssertNil(loader.current())
    XCTAssertEqual(made, 1, "no retry before the interval")
    fail = false
    clock.t += BridgeLimits.sessionRetrySeconds
    XCTAssertEqual(loader.current(), 7)
    XCTAssertEqual(loader.current(), 7)
    XCTAssertEqual(made, 2)
    XCTAssertFalse(loader.shouldExit)
  }

  func testB4SessionLoaderAsksForExitAfterMaxFailures() {
    let loader = CoreSessionLoader<Int>(clock: clock, logsDir: state.paths.logsDir) { throw BridgeError.io("keychain") }
    for _ in 0..<BridgeLimits.sessionMaxFailures {
      _ = loader.current()
      clock.t += BridgeLimits.sessionRetrySeconds
    }
    XCTAssertTrue(loader.shouldExit)
  }

  // Same-account sign-in after Sign Out restores Phone access and re-ensures the tunnel.
  func testSameAccountSignInAfterSignOutRestoresPhoneAccess() throws {
    plan = "pro"
    _ = try signIn("A")
    XCTAssertEqual(session.setPhoneAccess(true, port: 1), .ready(id: "t1", hostname: "abc1.hyprmux.com"))
    try session.signOut()
    XCTAssertFalse(state.phoneAccessOn)
    _ = try signIn("A")
    XCTAssertTrue(state.phoneAccessOn)
    XCTAssertEqual(calls("POST", "/api/v1/apps/hyprmux/tunnels").count, 2)
    XCTAssertTrue(agents.registered.contains(.tunnel))
  }

  func testDifferentAccountSignInAfterSignOutLeavesPhoneAccessOff() throws {
    plan = "pro"
    _ = try signIn("A")
    _ = session.setPhoneAccess(true, port: 1)
    try session.signOut()
    _ = try signIn("B")
    XCTAssertFalse(state.phoneAccessOn)
    XCTAssertEqual(calls("POST", "/api/v1/apps/hyprmux/tunnels").count, 1)
  }

  func testSignInAfterNeedsSignInReEnsuresTunnel() throws {
    plan = "pro"
    _ = try signIn("A")
    _ = session.setPhoneAccess(true, port: 1)
    session.owner.dropTokens()
    XCTAssertTrue(session.needsSignIn)
    _ = try signIn("A")
    XCTAssertTrue(state.phoneAccessOn)
    XCTAssertEqual(calls("POST", "/api/v1/apps/hyprmux/tunnels").count, 2)
  }

  // Sign-in browser step: a cancel that arrives right after the window opened is retried once.
  func testBrowserQuickCancelRetriesOnce() {
    XCTAssertTrue(SignInBrowserRetry.shouldRetry(cancelled: true, elapsed: 1, attempt: 0))
    XCTAssertFalse(SignInBrowserRetry.shouldRetry(cancelled: true, elapsed: 1, attempt: BridgeLimits.signInBrowserRetries))
    XCTAssertFalse(SignInBrowserRetry.shouldRetry(cancelled: true, elapsed: BridgeLimits.signInQuickCancelSeconds + 1, attempt: 0))
    XCTAssertFalse(SignInBrowserRetry.shouldRetry(cancelled: false, elapsed: 1, attempt: 0))
  }

  // B7: an unreadable .env is never rewritten.
  func testB7UnreadableEnvIsNeverRewritten() throws {
    var bytes = Data("PORT=4100\nSERVER_TOKEN=s\n".utf8)
    bytes.append(contentsOf: [0xff, 0xfe, 0x0a])
    try bytes.write(to: URL(fileURLWithPath: state.paths.envPath))
    XCTAssertThrowsError(try state.appendMissingKeys())
    XCTAssertThrowsError(try state.setEnvValue("PUBLIC_URL", "https://x"))
    XCTAssertThrowsError(try state.setEnvKey("UPLOAD_DIR", "/tmp/x"))
    XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: state.paths.envPath)), bytes)
  }
}
