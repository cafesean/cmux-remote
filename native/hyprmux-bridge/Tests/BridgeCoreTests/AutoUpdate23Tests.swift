import XCTest
@testable import BridgeCore

/// HMX23-04: the Bridge installs updates by itself (launch + interval, safe moment, one at a time, backoff).
final class AutoUpdate23Tests: XCTestCase {
  let sha = String(repeating: "ab", count: 32)
  func offer(_ v: String) -> UpdateOffer { UpdateOffer(version: v, url: URL(string: "https://example.test/b.dmg")!, sha256: sha) }

  final class FakeEnv: AutoUpdateEnv, @unchecked Sendable {
    var enabled = true
    var live = false
    var status: UpdateStatus = .upToDate(current: "1.0.0")
    var installResult: Result<URL, UpdateInstallError> = .success(URL(fileURLWithPath: "/Applications/B.app"))
    var installs: [String] = []
    var logs: [String] = []
    var onInstall: (() -> Void)?
    func autoInstallEnabled() -> Bool { enabled }
    func liveSessionActive() -> Bool { live }
    func checkFeed() -> UpdateStatus { status }
    func install(_ offer: UpdateOffer) -> Result<URL, UpdateInstallError> { onInstall?(); installs.append(offer.version); return installResult }
    func log(_ event: String, _ fields: [(String, String)]) { logs.append(event + " " + fields.map { "\($0.0)=\($0.1)" }.joined(separator: " ")) }
  }

  final class Recorder: @unchecked Sendable {
    var delays: [TimeInterval] = []
    var pending: [() -> Void] = []
    func schedule(_ d: TimeInterval, _ w: @escaping () -> Void) { delays.append(d); pending.append(w) }
    func fireNext() { guard !pending.isEmpty else { XCTFail("no check armed"); return }; let w = pending.removeFirst(); w() }
  }

  func updater(_ env: FakeEnv, gate: UpdateGate = UpdateGate()) -> AutoUpdater {
    AutoUpdater(env: env, gate: gate, interval: 100, backoff: 1000, maxFailures: 3)
  }

  func testEveryNumberLivesInBridgeLimits() {
    XCTAssertGreaterThan(BridgeLimits.autoUpdateSettleSeconds, 0)
    XCTAssertGreaterThan(BridgeLimits.autoUpdateIntervalSeconds, BridgeLimits.autoUpdateSettleSeconds)
    XCTAssertGreaterThan(BridgeLimits.autoUpdateBackoffSeconds, BridgeLimits.autoUpdateIntervalSeconds)
    XCTAssertGreaterThan(BridgeLimits.autoUpdateMaxFailures, 0)
    XCTAssertGreaterThan(BridgeLimits.autoUpdateWakeDelaySeconds, 0)
    let u = AutoUpdater(env: FakeEnv(), gate: UpdateGate())
    XCTAssertEqual(u.nextDelay(), BridgeLimits.autoUpdateIntervalSeconds)
  }

  func testSchedulerFiresAtLaunchSettleThenEveryInterval() {
    let env = FakeEnv(), rec = Recorder()
    var outcomes: [AutoUpdateOutcome] = []
    let s = AutoUpdateScheduler(updater: updater(env), settle: 7, schedule: rec.schedule, onOutcome: { outcomes.append($0) })
    s.start()
    XCTAssertEqual(rec.delays, [7])
    rec.fireNext()
    XCTAssertEqual(rec.delays, [7, 100])
    rec.fireNext()
    XCTAssertEqual(rec.delays, [7, 100, 100])
    XCTAssertEqual(outcomes, [.upToDate, .upToDate])
  }

  func testWakeTriggerSupersedesPendingCheckSoChecksNeverStack() {
    let env = FakeEnv(), rec = Recorder()
    var runs = 0
    let s = AutoUpdateScheduler(updater: updater(env), settle: 7, schedule: rec.schedule, onOutcome: { _ in runs += 1 })
    s.start()
    s.trigger(after: 3)
    rec.fireNext()   // the superseded launch check: no run
    XCTAssertEqual(runs, 0)
    rec.fireNext()   // the wake check runs and re-arms the interval
    XCTAssertEqual(runs, 1)
    XCTAssertEqual(rec.delays, [7, 3, 100])
  }

  func testNewerVersionInstallsOnceAndStopsTheChain() {
    let env = FakeEnv(), rec = Recorder()
    env.status = .available(offer("2.0.0"))
    var outcomes: [AutoUpdateOutcome] = []
    let s = AutoUpdateScheduler(updater: updater(env), settle: 7, schedule: rec.schedule, onOutcome: { outcomes.append($0) })
    s.start()
    rec.fireNext()
    XCTAssertEqual(env.installs, ["2.0.0"])
    XCTAssertEqual(outcomes, [.installed(version: "2.0.0", app: URL(fileURLWithPath: "/Applications/B.app"))])
    XCTAssertTrue(rec.pending.isEmpty, "installed: the caller relaunches, no further check is armed")
  }

  func testSameOrOlderVersionDoesNotInstall() {
    let env = FakeEnv()
    for (feed, current) in [("1.0.0", "1.0.0"), ("0.9.0", "1.0.0")] {
      env.status = UpdateCheck.status(Data(#"{"version":"\#(feed)","url":"https://example.test/b.dmg","sha256":"\#(sha)"}"#.utf8), current: current)
      XCTAssertEqual(updater(env).run(), .upToDate)
    }
    XCTAssertEqual(env.installs, [])
  }

  func testActiveRemoteDesktopDefersAndRetriesAtTheNextInterval() {
    let env = FakeEnv(), rec = Recorder()
    env.status = .available(offer("2.0.0"))
    env.live = true
    var outcomes: [AutoUpdateOutcome] = []
    let s = AutoUpdateScheduler(updater: updater(env), settle: 7, schedule: rec.schedule, onOutcome: { outcomes.append($0) })
    s.start()
    rec.fireNext()
    rec.fireNext()
    XCTAssertEqual(env.installs, [], "never install while a live viewer session is active")
    XCTAssertEqual(outcomes, [.deferredLiveSession(version: "2.0.0"), .deferredLiveSession(version: "2.0.0")])
    XCTAssertEqual(rec.delays, [7, 100, 100])
    XCTAssertEqual(env.logs.filter { $0.contains("deferred") }.count, 1, "a repeating deferral is logged once")
    env.live = false
    rec.fireNext()
    XCTAssertEqual(env.installs, ["2.0.0"])
  }

  func testSettingOffMeansNoAutomaticInstall() {
    let env = FakeEnv()
    env.enabled = false
    env.status = .available(offer("2.0.0"))
    XCTAssertEqual(updater(env).run(), .disabled)
    XCTAssertEqual(env.installs, [])
  }

  func testConcurrentTriggersInstallOnce() {
    let env = FakeEnv(), gate = UpdateGate()
    env.status = .available(offer("2.0.0"))
    let u = updater(env, gate: gate)
    var inner: AutoUpdateOutcome?
    env.onInstall = { inner = u.run() }   // a second trigger arrives while the first is installing
    XCTAssertEqual(u.run(), .installed(version: "2.0.0", app: URL(fileURLWithPath: "/Applications/B.app")))
    XCTAssertEqual(inner, .busy)
    XCTAssertEqual(env.installs, ["2.0.0"])
    XCTAssertFalse(gate.isBusy, "the gate is released after the install")
  }

  func testManualInstallHoldingTheGateBlocksTheAutomaticOne() {
    let env = FakeEnv(), gate = UpdateGate()
    env.status = .available(offer("2.0.0"))
    XCTAssertTrue(gate.begin())
    XCTAssertEqual(updater(env, gate: gate).run(), .busy)
    XCTAssertEqual(env.installs, [])
  }

  func testRepeatedFailuresOfTheSameVersionBackOffAndLogTheLimit() {
    let env = FakeEnv()
    env.status = .available(offer("2.0.0"))
    env.installResult = .failure(.checksumMismatch)
    let u = updater(env)
    for _ in 0..<2 { u.run() }
    XCTAssertEqual(u.nextDelay(), 100, "below the limit: normal interval")
    u.run()
    XCTAssertEqual(u.consecutiveFailures, 3)
    XCTAssertEqual(u.nextDelay(), 1000, "limit fired: backoff interval")
    XCTAssertEqual(env.logs.filter { $0.hasPrefix("update-backoff") }.count, 1)
    XCTAssertTrue(env.logs.contains { $0.contains("limit=autoUpdateMaxFailures=3") })
    // A different (newer) version starts a fresh count; a success resets.
    env.status = .available(offer("2.0.1"))
    u.run()
    XCTAssertEqual(u.consecutiveFailures, 1)
    XCTAssertEqual(u.nextDelay(), 100)
    env.installResult = .success(URL(fileURLWithPath: "/Applications/B.app"))
    u.run()
    XCTAssertEqual(u.consecutiveFailures, 0)
  }

  func testFailedCheckIsLoggedOnceAndRetried() {
    let env = FakeEnv()
    env.status = .couldNotCheck
    let u = updater(env)
    XCTAssertEqual(u.run(), .couldNotCheck)
    XCTAssertEqual(u.run(), .couldNotCheck)
    XCTAssertEqual(env.logs.count, 1)
    XCTAssertEqual(u.nextDelay(), 100)
  }

  func testUpdatedNoticeShowsOnceForTheRunningVersion() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("hmx23-04-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let marker = dir.appendingPathComponent("updated-to").path
    try "2.0.0\n".write(toFile: marker, atomically: true, encoding: .utf8)
    XCTAssertEqual(AutoUpdateNotice.consume(markerPath: marker, bundleVersion: "2.0.0"), "Updated to 2.0.0")
    XCTAssertNil(AutoUpdateNotice.consume(markerPath: marker, bundleVersion: "2.0.0"), "once")
    try "2.0.0\n".write(toFile: marker, atomically: true, encoding: .utf8)
    XCTAssertNil(AutoUpdateNotice.consume(markerPath: marker, bundleVersion: "1.0.0"), "relaunch did not reach the new version")
  }

  func testSettingDefaultsOnAndTurnsOff() throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("hmx23-04h-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: home) }
    let st = BridgeState(paths: BridgePaths(home: home))
    try FileManager.default.createDirectory(atPath: st.paths.stateDir, withIntermediateDirectories: true)
    XCTAssertTrue(st.autoInstallOn)
    try st.setAutoInstall(false)
    XCTAssertFalse(st.autoInstallOn)
    try st.setAutoInstall(true)
    XCTAssertTrue(st.autoInstallOn)
    let v = SettingsModel.view(SettingsInput(remoteAccessOn: true, version: "1.0.0", home: home, uploadDir: home, uploadDirIsDefault: true))
    XCTAssertTrue(v.autoInstallOn)
    XCTAssertEqual(v.autoInstallTitle, "Install updates automatically")
  }
}
