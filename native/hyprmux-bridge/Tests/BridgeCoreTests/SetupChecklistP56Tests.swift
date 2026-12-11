import XCTest
@testable import BridgeCore

final class FakeSetupProbe: PermissionProbe {
  var requests: [RemoteDesktopPermission] = []
  var log: [String] = []
  func status() -> PermissionStatus { PermissionStatus(screenRecording: true, accessibility: false) }
  func request(_ p: RemoteDesktopPermission) { requests.append(p); log.append("request:\(p.rawValue)") }
}

/// p56 S4: setup checklist order, current step, buttons, permission flow, connect gate, setup-done, auto-show.
final class SetupChecklistP56Tests: XCTestCase {
  let bgDone = StartAtLoginStep(done: true, action: nil)

  func state(cmux: CmuxRowState = .ready, bg: StartAtLoginStep? = StartAtLoginStep(done: true, action: nil),
             screen: PermissionRowState = .granted, ax: PermissionRowState = .granted, signedIn: Bool = true,
             connect: ConnectRowState = .idle) -> SetupState {
    SetupState(cmux: cmux, background: bg, screenRecording: screen, accessibility: ax, signedIn: signedIn, connect: connect)
  }

  func tmp(_ name: String) -> String {
    FileManager.default.temporaryDirectory.appendingPathComponent("p56s4-\(UUID().uuidString)").appendingPathComponent(name).path
  }

  func testOrderIsFixed() {
    XCTAssertEqual(SetupChecklist.steps(state()).map(\.id),
                   [.cmux, .background, .screenRecording, .accessibility, .signIn, .connect])
  }

  func testCurrentIsFirstNotDoneNotSkipped() {
    XCTAssertEqual(SetupChecklist.current(state(cmux: .notInstalled, signedIn: false)), .cmux)
    XCTAssertEqual(SetupChecklist.current(state(bg: nil)), .background)
    XCTAssertEqual(SetupChecklist.current(state(screen: .notAsked)), .screenRecording)
    XCTAssertEqual(SetupChecklist.current(state(screen: .skipped, ax: .notAsked)), .accessibility)
    XCTAssertEqual(SetupChecklist.current(state(signedIn: false)), .signIn)
    XCTAssertEqual(SetupChecklist.current(state()), .connect)
    XCTAssertNil(SetupChecklist.current(state(connect: .shown)))
  }

  func testOnlyCurrentStepHasButtonAndActionsMap() {
    let rows = SetupChecklist.steps(state(cmux: .notInstalled, bg: StartAtLoginStep(done: false, action: .openSettings),
                                          screen: .notAsked, ax: .notAsked, signedIn: false))
    XCTAssertEqual(rows.filter { $0.primary != nil }.map(\.id), [.cmux])
    XCTAssertEqual(rows[0].primary?.action, .getCmux)
    XCTAssertEqual(rows[0].primary?.title, "Get cmux")
    func primary(_ s: SetupState, _ id: SetupStepID) -> SetupAction? { SetupChecklist.steps(s).first { $0.id == id }?.primary?.action }
    XCTAssertEqual(primary(state(cmux: .installedNotReady(code: 502)), .cmux), .openCmux)
    XCTAssertEqual(primary(state(bg: StartAtLoginStep(done: false, action: .openSettings)), .background), .openLoginItems)
    XCTAssertEqual(primary(state(screen: .notAsked), .screenRecording), .turnOn(.screenRecording))
    XCTAssertEqual(primary(state(ax: .notAsked), .accessibility), .turnOn(.accessibility))
    XCTAssertEqual(primary(state(signedIn: false), .signIn), .signIn)
    XCTAssertEqual(primary(state(), .connect), .connect)
  }

  func testCmuxRowNeverTicksWithoutTree200() {
    XCTAssertEqual(CmuxRowState.from(installed: false, treeStatus: 200), .notInstalled)
    XCTAssertEqual(CmuxRowState.from(installed: true, treeStatus: 502), .installedNotReady(code: 502))
    XCTAssertEqual(CmuxRowState.from(installed: true, treeStatus: 401), .installedNotReady(code: 401))
    XCTAssertEqual(CmuxRowState.from(installed: true, treeStatus: nil), .installedNotReady(code: nil))
    XCTAssertEqual(CmuxRowState.from(installed: true, treeStatus: 200), .ready)
    let row = SetupChecklist.steps(state(cmux: .installedNotReady(code: 502)))[0]
    XCTAssertEqual(row.status, .current)
    XCTAssertEqual(row.detail, "cmux didn't answer (502)")
  }

  func testPermissionStates() {
    XCTAssertEqual(PermissionRowState.from(granted: true, asked: false, skipped: true, restricted: true), .granted)
    XCTAssertEqual(PermissionRowState.from(granted: false, asked: true, skipped: false, restricted: true), .restricted)
    XCTAssertEqual(PermissionRowState.from(granted: false, asked: true, skipped: true, restricted: false), .skipped)
    XCTAssertEqual(PermissionRowState.from(granted: false, asked: true, skipped: false, restricted: false), .askedOff)
    XCTAssertEqual(PermissionRowState.from(granted: false, asked: false, skipped: false, restricted: false), .notAsked)
  }

  func testDeniedOffersOpenSettingsAndSkip() {
    let row = SetupChecklist.steps(state(screen: .askedOff))[2]
    XCTAssertEqual(row.primary?.action, .openSettings(.screenRecording))
    XCTAssertEqual(row.primary?.title, "Open Settings")
    XCTAssertEqual(row.secondary?.action, .skip(.screenRecording))
    XCTAssertTrue(row.detail?.contains("HyprMux Bridge") == true)
  }

  func testSkippedNeverBlocksSignInAndConnect() {
    let s = state(screen: .skipped, ax: .skipped, signedIn: false)
    XCTAssertEqual(SetupChecklist.current(s), .signIn)
    let rows = SetupChecklist.steps(s)
    XCTAssertEqual(rows[2].status, .skipped)
    XCTAssertEqual(rows[2].primary?.action, .turnOn(.screenRecording))   // "Off — Turn On" stays clickable
    XCTAssertTrue(SetupChecklist.shouldAutoConnect(state(screen: .skipped, ax: .skipped), startedThisOpen: false))
  }

  func testRestrictedNoButtonCountsAsSkipped() {
    let s = state(screen: .restricted, signedIn: false)
    let row = SetupChecklist.steps(s)[2]
    XCTAssertNil(row.primary)
    XCTAssertNil(row.secondary)
    XCTAssertEqual(row.detail, SetupChecklist.restrictedText)
    XCTAssertEqual(SetupChecklist.current(s), .signIn)
  }

  func testRelaunchKeepsSkippedAndAskedWithoutAutoPrompt() {
    let path = tmp("setup-progress.json")
    var p = SetupProgress()
    p.skip(.screenRecording)
    p.markAsked(.accessibility)
    p.save(path)
    let back = SetupProgress.load(path)
    XCTAssertTrue(back.wasSkipped(.screenRecording))
    XCTAssertTrue(back.wasAsked(.accessibility))
    XCTAssertEqual(PermissionRowState.from(granted: false, asked: back.wasAsked(.accessibility), skipped: false, restricted: false), .askedOff)
  }

  func testTurnOnRequestsBeforePaneOnceThenOnlyPane() {
    let probe = FakeSetupProbe()
    var p = SetupProgress()
    let marker = SetupMarker(path: tmp("remote-desktop-setup-asked"))
    var opened: [URL] = []
    SetupPermissionFlow.turnOn(.screenRecording, progress: &p, probe: probe, marker: marker) {
      probe.log.append("open"); opened.append($0)
    }
    XCTAssertEqual(probe.log, ["request:screenRecording", "open"])
    XCTAssertEqual(opened.last?.absoluteString.hasSuffix("Privacy_ScreenCapture"), true)
    XCTAssertTrue(marker.exists)
    SetupPermissionFlow.turnOn(.screenRecording, progress: &p, probe: probe, marker: marker) { _ in probe.log.append("open") }
    XCTAssertEqual(probe.requests, [.screenRecording])
    XCTAssertEqual(probe.log, ["request:screenRecording", "open", "open"])
    SetupPermissionFlow.turnOn(.accessibility, progress: &p, probe: probe, marker: marker) { opened.append($0) }
    XCTAssertEqual(probe.requests, [.screenRecording, .accessibility])
    XCTAssertEqual(opened.last?.absoluteString.hasSuffix("Privacy_Accessibility"), true)
  }

  func testScreenDoneOnlyOnBridgeCapture() {
    XCTAssertFalse(SetupChecklist.screenGranted(nil))
    XCTAssertFalse(SetupChecklist.screenGranted(BridgeScreenTruth(capture: .denied, control: true)))
    XCTAssertFalse(SetupChecklist.screenGranted(BridgeScreenTruth(capture: .unknown, control: true)))
    XCTAssertTrue(SetupChecklist.screenGranted(BridgeScreenTruth(capture: .granted, control: nil)))
  }

  func testSetupDoneOnlyOnLink() {
    for (r, s) in [(PairingStart.notRunning, "Bridge isn't running"), (.refused("no_public_address"), "x"),
                   (nil, "Sign in to connect a device."), (nil, "Free plan: 1 machine. Upgrade to connect this Mac.")] as [(PairingStart?, String)] {
      var g = SetupConnectGate(marker: SetupMarker(path: tmp("setup-done")))
      XCTAssertTrue(g.begin())
      XCTAssertEqual(g.finish(r, status: s), .failed(s))
      XCTAssertFalse(g.marker.exists)
      let row = SetupChecklist.steps(state(connect: .failed(s)))[5]
      XCTAssertEqual(row.primary?.title, "Try Again")
      XCTAssertEqual(row.detail, s)
    }
    var g = SetupConnectGate(marker: SetupMarker(path: tmp("setup-done")))
    XCTAssertTrue(g.begin())
    XCTAssertEqual(g.finish(.link("hyprmux://pair?u=example.test&c=ABC123"), status: "ok"), .shown)
    XCTAssertTrue(g.marker.exists)
  }

  func testOneConnectInFlight() {
    var g = SetupConnectGate(marker: SetupMarker(path: tmp("setup-done")))
    XCTAssertTrue(g.begin())
    XCTAssertFalse(g.begin())
    _ = g.finish(.notRunning, status: "n")
    XCTAssertTrue(g.begin())
  }

  func testAutoConnectOncePerOpenAndOnlyWhenReady() {
    XCTAssertTrue(SetupChecklist.shouldAutoConnect(state(), startedThisOpen: false))
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(), startedThisOpen: true))     // observer never re-starts
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(connect: .inFlight), startedThisOpen: false))
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(connect: .failed("x")), startedThisOpen: false))
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(signedIn: false), startedThisOpen: false))
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(cmux: .installedNotReady(code: 502)), startedThisOpen: false))
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(bg: nil), startedThisOpen: false))
    XCTAssertFalse(SetupChecklist.shouldAutoConnect(state(screen: .notAsked), startedThisOpen: false))
  }

  func testAutoShowAndUpgrade() {
    XCTAssertTrue(SetupChecklist.autoShow(setupDone: false))
    XCTAssertFalse(SetupChecklist.autoShow(setupDone: true))
    XCTAssertTrue(SetupChecklist.alreadyInUse(devicesJSON: Data(#"{"devices":[{"id":"d1"}]}"#.utf8), lastTunnelExists: false))
    XCTAssertTrue(SetupChecklist.alreadyInUse(devicesJSON: nil, lastTunnelExists: true))
    XCTAssertFalse(SetupChecklist.alreadyInUse(devicesJSON: Data(#"{"devices":[]}"#.utf8), lastTunnelExists: false))
    XCTAssertFalse(SetupChecklist.alreadyInUse(devicesJSON: nil, lastTunnelExists: false))
    XCTAssertFalse(SetupChecklist.alreadyInUse(devicesJSON: Data("not json".utf8), lastTunnelExists: false))
  }

  func testMenuHasSetUpItem() {
    let items = MenuModel.items(MenuInput(status: "Online", version: "0.0.0"))
    XCTAssertTrue(items.contains(.action(SetupChecklist.menuTitle, .openSetup)))
  }
}
