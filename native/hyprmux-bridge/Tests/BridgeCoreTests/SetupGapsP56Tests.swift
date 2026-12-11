import XCTest
@testable import BridgeCore

/// p56 S4b: open cmux at login (D3a), first run without runPermissionSetup(.firstRun), Screen Recording re-check.
final class SetupGapsP56Tests: XCTestCase {
  // MARK: D3a open cmux at login

  final class FakeLogin: CmuxLoginEnv {
    var toggleOn = true
    var key = "1700000000-100"
    var saved: String?
    var isInstalled = true
    var up = true
    var statuses: [Int?] = [502, 200]
    var opens = 0
    var waits: [TimeInterval] = []
    var calls: [String] = []

    func loginKey() -> String { key }
    func lastKey() -> String? { saved }
    func saveKey(_ k: String) { saved = k }
    func installed() -> Bool { calls.append("installed"); return isInstalled }
    func serverUp() -> Bool { calls.append("up"); return up }
    func treeStatus() -> Int? { calls.append("tree"); return statuses.isEmpty ? nil : statuses.removeFirst() }
    func openInBackground() { calls.append("open"); opens += 1 }
    func wait(_ s: TimeInterval) { waits.append(s) }
  }

  func testOpensOnceWhenInstalledAndNotReady() {
    let f = FakeLogin()
    XCTAssertEqual(CmuxLoginOpen.run(f), .opened(readyAfter: true))
    XCTAssertEqual(f.opens, 1)
    XCTAssertEqual(f.waits, [CmuxLoginOpen.recheckSeconds])
    XCTAssertEqual(f.calls, ["installed", "up", "tree", "open", "tree"])
    // A second launch in the same login does nothing.
    f.statuses = [502, 502]
    XCTAssertEqual(CmuxLoginOpen.run(f), .alreadyThisLogin)
    XCTAssertEqual(f.opens, 1)
    // A new login runs again.
    f.key = "1700009999-101"
    XCTAssertEqual(CmuxLoginOpen.run(f), .opened(readyAfter: false))
    XCTAssertEqual(f.opens, 2)
  }

  func testNeverOpensWhenNotInstalled() {
    let f = FakeLogin()
    f.isInstalled = false
    XCTAssertEqual(CmuxLoginOpen.run(f), .notInstalled)
    XCTAssertEqual(f.opens, 0)
    XCTAssertFalse(f.calls.contains("tree"))
  }

  func testToggleOffDoesNothing() {
    let f = FakeLogin()
    f.toggleOn = false
    XCTAssertEqual(CmuxLoginOpen.run(f), .off)
    XCTAssertEqual(f.opens, 0)
    XCTAssertNil(f.saved)
    XCTAssertTrue(f.calls.isEmpty)
  }

  func testReadyCmuxIsNotOpened() {
    let f = FakeLogin()
    f.statuses = [200]
    XCTAssertEqual(CmuxLoginOpen.run(f), .ready)
    XCTAssertEqual(f.opens, 0)
  }

  func testServerDownDoesNotOpen() {
    let f = FakeLogin()
    f.up = false
    XCTAssertEqual(CmuxLoginOpen.run(f), .serverDown)
    XCTAssertEqual(f.opens, 0)
  }

  func testUnansweredTreeCountsAsNotReady() {
    let f = FakeLogin()
    f.statuses = [nil, nil]
    XCTAssertEqual(CmuxLoginOpen.run(f), .opened(readyAfter: false))
    XCTAssertEqual(f.opens, 1)
  }

  func testLiveLoginKeyIsStableInOneProcess() {
    XCTAssertEqual(CmuxLoginOpen.liveLoginKey(), CmuxLoginOpen.liveLoginKey())
    XCTAssertFalse(CmuxLoginOpen.liveLoginKey().hasPrefix("0-"))
  }

  func testToggleDefaultsOnAndPersists() throws {
    let dir = NSTemporaryDirectory() + "p56-cmux-login-\(UUID().uuidString)"
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let st = BridgeState(paths: BridgePaths(home: dir))
    try FileManager.default.createDirectory(atPath: st.paths.stateDir, withIntermediateDirectories: true)
    XCTAssertTrue(st.openCmuxAtLoginOn)
    try st.setOpenCmuxAtLogin(false)
    XCTAssertFalse(st.openCmuxAtLoginOn)
    try st.setOpenCmuxAtLogin(true)
    XCTAssertTrue(st.openCmuxAtLoginOn)
  }

  func testSettingsShowsTheToggle() {
    let v = SettingsModel.view(SettingsInput(remoteAccessOn: false, version: "0.0.1", home: "/Users/x",
                                             uploadDir: "/Users/x/HyprMux-Uploads", uploadDirIsDefault: true))
    XCTAssertEqual(v.openCmuxAtLoginTitle, "Open cmux at login")
    XCTAssertTrue(v.openCmuxAtLoginOn)
    let off = SettingsModel.view(SettingsInput(remoteAccessOn: false, version: "0.0.1", home: "/Users/x",
                                               uploadDir: "/Users/x/HyprMux-Uploads", uploadDirIsDefault: true,
                                               openCmuxAtLoginOn: false))
    XCTAssertFalse(off.openCmuxAtLoginOn)
  }

  // MARK: S4 first run no longer calls runPermissionSetup(.firstRun)

  final class FakeLaunch: LaunchSetupEnv {
    var calls: [String] = []
    var done = false
    var inUse = false
    func checkPermissions() { calls.append("check") }
    func runPermissionSetup(_ t: PermissionSetupTrigger) { calls.append("setup:\(t)") }
    var setupDone: Bool { done }
    func markSetupDone() { done = true; calls.append("markDone") }
    func alreadyInUse() -> Bool { inUse }
    func scheduleSetupWindow() { calls.append("show") }
  }

  func testFirstRunShowsChecklistWithoutPermissionSetup() {
    let f = FakeLaunch()
    LaunchSetup.run(f)
    XCTAssertEqual(f.calls, ["check", "show"])
    XCTAssertFalse(f.calls.contains { $0.hasPrefix("setup:") })
  }

  func testUpgradeInUseMarksDoneSilently() {
    let f = FakeLaunch()
    f.inUse = true
    LaunchSetup.run(f)
    XCTAssertEqual(f.calls, ["check", "markDone"])
  }

  func testSetupDoneNeitherShowsNorAsks() {
    let f = FakeLaunch()
    f.done = true
    LaunchSetup.run(f)
    XCTAssertEqual(f.calls, ["check"])
  }

  // MARK: S4d sign-in never re-asks for permissions; the checklist does

  func testSignInWithSetupNotDoneShowsChecklistWithoutPermissionSetup() {
    let f = FakeLaunch()
    LaunchSetup.afterSignIn(f)
    XCTAssertEqual(f.calls, ["show"])
    XCTAssertFalse(f.calls.contains { $0.hasPrefix("setup:") })
  }

  func testSignInWithSetupDoneDoesNothingNew() {
    let f = FakeLaunch()
    f.done = true
    LaunchSetup.afterSignIn(f)
    XCTAssertEqual(f.calls, [])
  }

  // MARK: Screen Recording deny-then-grant

  let denied = BridgeScreenTruth(capture: .denied, control: nil)
  let granted = BridgeScreenTruth(capture: .granted, control: nil)

  func testDenyThenGrantRestartsOnceThenTicks() {
    var r = ScreenGrantRecheck()
    var w = PermissionWatcher()
    _ = w.observe(RemoteDesktopPermissions.menuStatus(bridge: denied, localAccessibility: true))
    // Denied, preflight still off: nothing.
    XCTAssertFalse(r.observe(localPreflight: false, bridge: denied))
    XCTAssertFalse(SetupChecklist.screenGranted(denied))
    // The person turns the switch on: preflight true, bridge still settled on denied -> restart once.
    XCTAssertTrue(r.observe(localPreflight: true, bridge: denied))
    w.noteRestarted(.screenRecording)
    XCTAssertFalse(r.observe(localPreflight: true, bridge: denied))
    XCTAssertFalse(r.observe(localPreflight: true, bridge: nil))
    // The restarted bridge re-probes and reports granted: the row ticks, and no second restart.
    XCTAssertFalse(r.observe(localPreflight: true, bridge: granted))
    XCTAssertTrue(SetupChecklist.screenGranted(granted))
    XCTAssertFalse(w.observe(RemoteDesktopPermissions.menuStatus(bridge: granted, localAccessibility: true)))
  }

  func testLocalPreflightAloneNeverTicks() {
    var r = ScreenGrantRecheck()
    _ = r.observe(localPreflight: true, bridge: denied)
    XCTAssertFalse(SetupChecklist.screenGranted(denied))
  }

  func testUnknownBridgeTruthDoesNotRestart() {
    var r = ScreenGrantRecheck()
    XCTAssertFalse(r.observe(localPreflight: true, bridge: BridgeScreenTruth(capture: .unknown, control: nil)))
    XCTAssertFalse(r.observe(localPreflight: true, bridge: nil))
  }

  func testRevokeThenGrantAgainCanRestartAgain() {
    var r = ScreenGrantRecheck()
    XCTAssertTrue(r.observe(localPreflight: true, bridge: denied))
    XCTAssertFalse(r.observe(localPreflight: true, bridge: granted))
    XCTAssertTrue(r.observe(localPreflight: true, bridge: denied))
  }

  func testGrantWithoutRecheckStillRestartsOnceViaWatcher() {
    var w = PermissionWatcher()
    _ = w.observe(RemoteDesktopPermissions.menuStatus(bridge: denied, localAccessibility: true))
    XCTAssertTrue(w.observe(RemoteDesktopPermissions.menuStatus(bridge: granted, localAccessibility: true)))
  }
}
