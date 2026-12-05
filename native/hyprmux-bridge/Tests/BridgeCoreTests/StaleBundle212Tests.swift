import XCTest
@testable import BridgeCore

/// SMAppService stand-in that behaves like launchd: register() of an enabled agent is a no-op (a running job keeps
/// its old executable); unregister() stops the job; register() of a stopped agent starts it from `bundle`, the
/// bundle of the process making the call.
final class BundleBoundAgents: AgentService {
  let runner: StubRunner
  var bundle: String
  var registered = Set<BridgeAgent>()
  var log: [String] = []
  var nextPid = 1000
  init(runner: StubRunner, bundle: String) { self.runner = runner; self.bundle = bundle }
  func register(_ a: BridgeAgent) throws {
    log.append("+\(a.rawValue)")
    registered.insert(a)
    if runner.bundleProgram[a.label] == nil { start(a, from: bundle) }
  }
  func unregister(_ a: BridgeAgent) throws {
    log.append("-\(a.rawValue)")
    registered.remove(a)
    runner.bundleProgram[a.label] = nil
  }
  func isRegistered(_ a: BridgeAgent) -> Bool { registered.contains(a) }
  func start(_ a: BridgeAgent, from bundle: String) {
    nextPid += 1
    runner.bundleProgram[a.label] = (nextPid, bundle + "/Contents/MacOS/HyprMuxBridge")
  }
}

/// HMX-212: a Bridge replaced by moving the old app to the Trash must end with every required agent, tunnel included,
/// running from the installed bundle; a required agent that died is restarted by the core heal.
final class StaleBundle212Tests: XCTestCase {
  var home = ""
  var installed = ""
  var trashed = ""
  var state: BridgeState!
  var runner: StubRunner!
  var launchctl: Launchctl!
  var clock: FakeClock!

  override func setUpWithError() throws {
    home = NSTemporaryDirectory() + "hmx212-\(UUID().uuidString)"
    installed = home + "/Applications/HyprMux Bridge.app"
    trashed = home + "/.Trash/HyprMux Bridge 10.22.app"
    state = BridgeState(paths: BridgePaths(home: home))
    try state.ensure()
    try state.setPhoneAccess(true)
    try state.writeTunnelToken("tok-example")
    FileManager.default.createFile(atPath: state.paths.hostOwnerPath, contents: Data("{}".utf8))
    runner = StubRunner()
    launchctl = Launchctl(runner: runner, uid: 501, pidPath: runner.pidPath)
    clock = FakeClock(); clock.t = 1_000_000
  }

  override func tearDownWithError() throws { try? FileManager.default.removeItem(atPath: home) }

  func writeInstalled(version: String) throws {
    let contents = installed + "/Contents"
    try FileManager.default.createDirectory(atPath: contents, withIntermediateDirectories: true)
    let plist = try PropertyListSerialization.data(fromPropertyList: ["CFBundleShortVersionString": version], format: .xml, options: 0)
    try plist.write(to: URL(fileURLWithPath: contents + "/Info.plist"))
  }

  func coordinator(_ agents: AgentService) -> AgentCoordinator {
    AgentCoordinator(agents: agents, legacy: LegacyGuard(launchctl: launchctl, launchAgentsDir: home + "/none"), state: state)
  }

  func record(running version: String, selfAt bundle: String) -> BundleOfRecord {
    BundleOfRecord(installedPath: installed, runningVersion: version,
                   selfExecutable: { bundle + "/Contents/MacOS/HyprMuxBridge" },
                   installedVersion: { BundleSwap.onDiskVersion(bundlePath: self.installed) })
  }

  func allRunningFromInstalled(_ c: AgentCoordinator) -> Bool {
    c.required.allSatisfy { launchctl.isRunning($0.label, inside: installed) }
  }

  func coreLog() -> String { (try? String(contentsOfFile: state.paths.logsDir + "/core.log", encoding: .utf8)) ?? "" }

  // The incident: old app moved to the Trash under a running core, new app copied in; nobody opens the menu (or its
  // one-shot version probe misses). The stale core must hand over and every agent must end on the installed bundle.
  func testBundleMovedToTrashUnderRunningCoreEndsWithEveryAgentFromInstalled() throws {
    // Old 0.6.18 agents were started from /Applications; then the bundle was moved to the Trash.
    let staleAgents = BundleBoundAgents(runner: runner, bundle: trashed)
    let staleCoord = coordinator(staleAgents)
    _ = staleCoord.registerRequired()
    XCTAssertEqual(Set(staleCoord.required), [.daemon, .server, .core, .tunnel])
    try writeInstalled(version: "0.6.19")
    XCTAssertFalse(allRunningFromInstalled(staleCoord))

    // Against its own bundle the stale core looks healthy: the root cause.
    XCTAssertTrue(staleCoord.required.allSatisfy { launchctl.isRunning($0.label, inside: trashed) })

    // The installed bundle's `--reconcile`: SMAppService calls bound to /Applications.
    let installedAgents = BundleBoundAgents(runner: runner, bundle: installed)
    installedAgents.registered = staleAgents.registered
    let installedCoord = coordinator(installedAgents)
    var handovers = 0
    let heal = CoreHeal(coordinator: staleCoord, clock: clock, logsDir: state.paths.logsDir,
                        record: record(running: "0.6.18", selfAt: trashed), selfAgent: .core,
                        handover: { handovers += 1; installedCoord.reconcileFromInstalled() })
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()

    XCTAssertEqual(handovers, 1)
    XCTAssertFalse(staleAgents.log.contains { $0.hasPrefix("-") }, "the stale copy never registers/unregisters: \(staleAgents.log)")
    XCTAssertTrue(allRunningFromInstalled(installedCoord), "\(runner.bundleProgram)")
    XCTAssertTrue(launchctl.isRunning(BridgeAgent.tunnel.label, inside: installed))
    XCTAssertEqual(installedAgents.log.last, "+core", "core restarts last")
    XCTAssertTrue(coreLog().contains("bundle-handover"))
  }

  // Same-version replace (reinstall) into the Trash: the version check alone cannot see it; the path check does.
  func testSameVersionReplaceIsStillStale() throws {
    try writeInstalled(version: "0.6.19")
    XCTAssertTrue(record(running: "0.6.19", selfAt: trashed).selfIsStale())
    XCTAssertFalse(record(running: "0.6.19", selfAt: installed).selfIsStale())
    XCTAssertTrue(record(running: "0.6.18", selfAt: installed).selfIsStale(), "replaced in place (k123)")
  }

  // A required agent that died (tunnel gone, last result not failed) is restarted from the installed bundle.
  func testHealRestartsDeadTunnelAgent() throws {
    try writeInstalled(version: "0.6.19")
    let agents = BundleBoundAgents(runner: runner, bundle: installed)
    let c = coordinator(agents)
    _ = c.registerRequired()
    XCTAssertTrue(allRunningFromInstalled(c))
    runner.bundleProgram[BridgeAgent.tunnel.label] = nil // cloudflared died; SMAppService still says enabled

    let heal = CoreHeal(coordinator: c, clock: clock, logsDir: state.paths.logsDir,
                        record: record(running: "0.6.19", selfAt: installed), selfAgent: .core,
                        handover: { XCTFail("current core never hands over") })
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertTrue(launchctl.isRunning(BridgeAgent.tunnel.label, inside: installed))
    XCTAssertTrue(coreLog().contains("restarted=tunnel"), coreLog())

    let n = agents.log.count
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertEqual(agents.log.count, n, "healthy: no further register calls")
  }

  // A current core restarts a sibling still running the trashed copy (menu never opened after the replace).
  func testHealRestartsSiblingStillOnTrashedBundle() throws {
    try writeInstalled(version: "0.6.19")
    let agents = BundleBoundAgents(runner: runner, bundle: installed)
    let c = coordinator(agents)
    _ = c.registerRequired()
    agents.start(.server, from: trashed)
    let heal = CoreHeal(coordinator: c, clock: clock, logsDir: state.paths.logsDir,
                        record: record(running: "0.6.19", selfAt: installed), selfAgent: .core)
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertTrue(allRunningFromInstalled(c), "\(runner.bundleProgram)")
    XCTAssertFalse(agents.log.contains("-core"), "core never restarts itself from the heal")
  }

  // No installed copy (dev build, mid-copy): nothing to judge against, no handover, no restarts.
  func testNoInstalledBundleNoHandover() {
    let agents = BundleBoundAgents(runner: runner, bundle: trashed)
    let c = coordinator(agents)
    _ = c.registerRequired()
    let heal = CoreHeal(coordinator: c, clock: clock, logsDir: state.paths.logsDir,
                        record: record(running: "0.6.19", selfAt: trashed), selfAgent: .core,
                        handover: { XCTFail("no installed bundle to hand over to") })
    let n = agents.log.count
    clock.t += BridgeLimits.healRetrySeconds
    heal.pass()
    XCTAssertEqual(agents.log.count, n)
  }
}
