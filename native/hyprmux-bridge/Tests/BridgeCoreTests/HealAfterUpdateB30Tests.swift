import XCTest
@testable import BridgeCore

/// SMAppService stand-in for a core whose own bundle was deleted under it: while `failing`, register() throws
/// (and unregister() still stops the job, as it did in the field).
final class DeletedBundleAgents: AgentService {
  let runner: StubRunner
  let bundle: String
  var failing = true
  var registered = Set<BridgeAgent>()
  var nextPid = 2000
  init(runner: StubRunner, bundle: String) { self.runner = runner; self.bundle = bundle }
  func register(_ a: BridgeAgent) throws {
    if failing { throw BridgeError.io("register \(a)") }
    registered.insert(a)
    if runner.bundleProgram[a.label] == nil { nextPid += 1; runner.bundleProgram[a.label] = (nextPid, bundle + "/Contents/MacOS/x") }
  }
  func unregister(_ a: BridgeAgent) throws { registered.remove(a); runner.bundleProgram[a.label] = nil }
  func isRegistered(_ a: BridgeAgent) -> Bool { registered.contains(a) }
}

/// B30-01: an update that re-installed the running version deleted the bundle under core; core must hand over to
/// the installed bundle instead of looping unregister/register, and the updater must not re-install what is there.
final class HealAfterUpdateB30Tests: XCTestCase {
  var home = ""
  var installed = ""
  var state: BridgeState!
  var runner: StubRunner!
  var launchctl: Launchctl!
  var clock: FakeClock!

  override func setUpWithError() throws {
    home = NSTemporaryDirectory() + "b30-\(UUID().uuidString)"
    installed = home + "/Applications/HyprMux Bridge.app"
    state = BridgeState(paths: BridgePaths(home: home))
    try state.ensure()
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

  func record(running: String, exe: String?) -> BundleOfRecord {
    BundleOfRecord(installedPath: installed, runningVersion: running, selfExecutable: { exe },
                   installedVersion: { BundleSwap.onDiskVersion(bundlePath: self.installed) })
  }

  func coreLog() -> String { (try? String(contentsOfFile: state.paths.logsDir + "/core.log", encoding: .utf8)) ?? "" }

  // F1: same version on disk, this process's executable deleted (path unreadable): stale, hand over.
  func testDeletedExecutableWithInstalledPresentIsStale() throws {
    try writeInstalled(version: "0.6.25")
    XCTAssertTrue(record(running: "0.6.25", exe: nil).selfIsStale())
    XCTAssertFalse(record(running: "0.6.25", exe: installed + "/Contents/MacOS/HyprMuxBridge").selfIsStale())
  }

  // F1: no installed bundle (dev build, mid-copy): never stale, never hand over to nothing.
  func testDeletedExecutableWithoutInstalledIsNotStale() {
    XCTAssertFalse(record(running: "0.6.25", exe: nil).selfIsStale())
  }

  func failingHeal(_ agents: DeletedBundleAgents, handovers: @escaping () -> Void) throws -> CoreHeal {
    try writeInstalled(version: "0.6.25")
    let c = AgentCoordinator(agents: agents, legacy: LegacyGuard(launchctl: launchctl, launchAgentsDir: home + "/none"),
                             state: state)
    return CoreHeal(coordinator: c, clock: clock, logsDir: state.paths.logsDir,
                    record: record(running: "0.6.25", exe: installed + "/Contents/MacOS/HyprMuxBridge"),
                    selfAgent: .core, handover: handovers)
  }

  func pass(_ heal: CoreHeal, times: Int) {
    for _ in 0..<times { clock.t += BridgeLimits.healRetrySeconds; heal.pass() }
  }

  // F2: heals that keep failing hand over once after BridgeLimits.healMaxFailures, with a log line.
  func testRepeatedHealFailuresHandOverOnce() throws {
    var handovers = 0
    let agents = DeletedBundleAgents(runner: runner, bundle: installed)
    let heal = try failingHeal(agents) { handovers += 1 }
    pass(heal, times: BridgeLimits.healMaxFailures - 1)
    XCTAssertEqual(handovers, 0)
    pass(heal, times: 1)
    XCTAssertEqual(handovers, 1)
    XCTAssertTrue(coreLog().contains("agent-heal result=handover"), coreLog())
    pass(heal, times: 1)
    XCTAssertEqual(handovers, 1, "count restarts after a handover")
  }

  // F2: a successful heal resets the count.
  func testSuccessfulHealResetsFailureCount() throws {
    var handovers = 0
    let agents = DeletedBundleAgents(runner: runner, bundle: installed)
    let heal = try failingHeal(agents) { handovers += 1 }
    pass(heal, times: BridgeLimits.healMaxFailures - 1)
    agents.failing = false
    pass(heal, times: 1)
    XCTAssertEqual(heal.consecutiveFailures, 0)
    runner.bundleProgram[BridgeAgent.daemon.label] = nil // daemon dies again
    agents.failing = true
    pass(heal, times: BridgeLimits.healMaxFailures - 1)
    XCTAssertEqual(handovers, 0)
    XCTAssertFalse(coreLog().contains("result=handover"))
  }

  // F3: the update relaunch is two LaunchServices opens: the reconcile hand-over first, then the menu app.
  func testRelaunchOpensReconcileThenMenuApp() {
    let app = "/Applications/HyprMux Bridge.app"
    let runs = BundleOfRecord.relaunchOpenArguments(bundlePath: app)
    XCTAssertEqual(runs.count, 2)
    XCTAssertEqual(runs[0], ["-g", "-n", app, "--args", "--reconcile"])
    XCTAssertEqual(runs[0], BundleOfRecord.reconcileOpenArguments(bundlePath: app))
    XCTAssertEqual(runs[1], ["-n", app])
  }

  // F4: the feed is compared against max(running, installed on disk).
  func testUpdateCheckComparesAgainstNewerOfRunningAndInstalled() {
    func feed(_ v: String) -> Data { Data(#"{"version":"\#(v)","url":"https://example.test/b.dmg","sha256":"00"}"#.utf8) }
    let cur = UpdateCheck.current(running: "0.6.24", installed: "0.6.25")
    XCTAssertEqual(cur, "0.6.25")
    XCTAssertEqual(UpdateCheck.status(feed("0.6.25"), current: cur), .upToDate(current: "0.6.25"))
    guard case .available(let offer) = UpdateCheck.status(feed("0.6.26"), current: cur) else { return XCTFail("want available") }
    XCTAssertEqual(offer.version, "0.6.26")
    XCTAssertEqual(UpdateCheck.current(running: "0.6.25", installed: nil), "0.6.25")
    XCTAssertEqual(UpdateCheck.current(running: "0.6.26", installed: "0.6.25"), "0.6.26")
  }
}
