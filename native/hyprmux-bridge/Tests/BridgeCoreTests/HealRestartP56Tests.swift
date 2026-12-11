import XCTest
@testable import BridgeCore

/// SMAppService stand-in whose status lags an unregister: launchd removes the job asynchronously, so `status`
/// still reads .enabled for `lagReads` reads after unregister(). register() returns early while enabled (as
/// SMAppServiceAgents does), so a register during the lag starts nothing. `runs` counts launchd job starts.
final class AsyncStatusAgents: AgentService {
  var enabled = Set<BridgeAgent>()
  var pending: [BridgeAgent: Int] = [:]
  var runs: [BridgeAgent: Int] = [:]
  var lagReads: Int
  var pauses = 0
  init(lagReads: Int) { self.lagReads = lagReads }

  func status(_ a: BridgeAgent) -> Bool {
    if let left = pending[a] {
      if left > 0 { pending[a] = left - 1; return true }
      pending[a] = nil
      enabled.remove(a)
    }
    return enabled.contains(a)
  }

  func register(_ a: BridgeAgent) throws {
    if status(a) { return }
    enabled.insert(a)
    runs[a, default: 0] += 1
  }
  func unregister(_ a: BridgeAgent) throws { if enabled.contains(a) { pending[a] = lagReads } }
  func isRegistered(_ a: BridgeAgent) -> Bool { status(a) }
  func stillEnabled(_ a: BridgeAgent) -> Bool { status(a) }
  func pause(_ seconds: TimeInterval) { pauses += 1 }
}

/// p56 S2d (fresh-VM proof s7sig4e): a heal restart logged `agent-restart … not_running_from_installed` six times
/// while launchd `runs` stayed 1. The restart must really relaunch the job.
final class HealRestartP56Tests: WiredTests {
  func testRestartRelaunchesWhenStatusLagsUnregister() throws {
    let a = AsyncStatusAgents(lagReads: 3)
    try a.register(.tunnel)
    XCTAssertEqual(a.runs[.tunnel], 1)
    try a.restart(.tunnel)
    XCTAssertEqual(a.runs[.tunnel], 2, "restart must start the job again, not no-op on a lagging .enabled")
    XCTAssertTrue(a.isRegistered(.tunnel))
  }

  func testRestartThrowsWhenStatusNeverLeavesEnabledWithinTheBound() throws {
    let a = AsyncStatusAgents(lagReads: Int.max)
    try a.register(.tunnel)
    XCTAssertThrowsError(try a.restart(.tunnel), "a restart that cannot relaunch must fail, never pass silently")
    XCTAssertEqual(a.runs[.tunnel], 1)
    XCTAssertLessThanOrEqual(Double(a.pauses), BridgeLimits.agentUnregisterWaitSeconds / BridgeLimits.agentUnregisterPollSeconds + 1)
  }

  func testCoreHealRestartOfDeadTunnelRelaunchesIt() throws {
    try state.setPhoneAccess(true)
    try state.writeTunnelToken("tok-x")
    let a = AsyncStatusAgents(lagReads: 2)
    let c = AgentCoordinator(agents: a, legacy: coord.legacy, state: state)
    _ = c.registerRequired()
    XCTAssertEqual(a.runs[.tunnel], 1)
    let phase = c.heal(restarting: [.tunnel])
    XCTAssertEqual(phase, .registered(c.required))
    XCTAssertEqual(a.runs[.tunnel], 2)
  }
}
