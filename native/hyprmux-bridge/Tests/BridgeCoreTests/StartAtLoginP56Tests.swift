import XCTest
@testable import BridgeCore

final class FakeLoginItem: LoginItemService {
  var status: LoginItemStatus
  var registerCalls = 0
  var settingsOpened = 0
  init(_ status: LoginItemStatus = .notRegistered) { self.status = status }
  func register() throws { registerCalls += 1; status = .enabled }
  func openSystemSettingsLoginItems() { settingsOpened += 1 }
}

/// p56 S3: the menu app is a login item (registered once on first run); the step is done only when the menu app
/// and every required agent are enabled, and an approval wait offers Login Items.
final class StartAtLoginP56Tests: XCTestCase {
  func tmpMarker() -> SetupMarker {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("p56-\(UUID().uuidString)")
    return SetupMarker(path: dir.appendingPathComponent("login-item-registered").path)
  }

  func testFirstRunRegistersMainAppOnce() {
    let app = FakeLoginItem()
    let marker = tmpMarker()
    XCTAssertTrue(StartAtLogin.registerOnFirstRun(app, marker: marker))
    XCTAssertFalse(StartAtLogin.registerOnFirstRun(app, marker: marker))
    app.status = .notRegistered // the user removed it from Login Items: a later launch leaves that alone
    XCTAssertFalse(StartAtLogin.registerOnFirstRun(app, marker: marker))
    XCTAssertEqual(app.registerCalls, 1)
    XCTAssertTrue(marker.exists)
  }

  func testFirstRunSkipsRegisterWhenAlreadyEnabled() {
    let app = FakeLoginItem(.enabled)
    XCTAssertFalse(StartAtLogin.registerOnFirstRun(app, marker: tmpMarker()))
    XCTAssertEqual(app.registerCalls, 0)
  }

  func testDoneWhenMainAppAndEveryRequiredAgentEnabled() {
    let step = StartAtLogin.step(mainApp: FakeLoginItem(.enabled), required: BridgeAgent.required(tunnel: true),
                                 agentStatus: { _ in .enabled })
    XCTAssertEqual(step, StartAtLoginStep(done: true, action: nil))
    XCTAssertEqual(StartAtLogin.menuItems(step), [])
  }

  func testMainAppRequiresApprovalIsNotDoneAndOpensSettings() {
    let step = StartAtLogin.step(mainApp: FakeLoginItem(.requiresApproval), required: BridgeAgent.required(tunnel: false),
                                 agentStatus: { _ in .enabled })
    XCTAssertFalse(step.done)
    XCTAssertEqual(step.action, .openSettings)
  }

  func testAnyAgentRequiresApprovalIsNotDoneAndOpensSettings() {
    for waiting in BridgeAgent.required(tunnel: true) {
      let step = StartAtLogin.step(mainApp: FakeLoginItem(.enabled), required: BridgeAgent.required(tunnel: true),
                                   agentStatus: { $0 == waiting ? .requiresApproval : .enabled })
      XCTAssertEqual(step, StartAtLoginStep(done: false, action: .openSettings), "\(waiting)")
    }
  }

  func testNotRegisteredIsNotDoneWithoutAction() {
    let step = StartAtLogin.step(mainApp: .notRegistered, agents: [.enabled])
    XCTAssertEqual(step, StartAtLoginStep(done: false, action: nil))
  }

  func testOnlyRequiredAgentsCount() {
    // Tunnel off: a tunnel agent waiting for approval is not read, so the step is done.
    let step = StartAtLogin.step(mainApp: FakeLoginItem(.enabled), required: BridgeAgent.required(tunnel: false),
                                 agentStatus: { $0 == .tunnel ? .requiresApproval : .enabled })
    XCTAssertTrue(step.done)
  }

  func testMenuShowsLoginItemsActionUnderStatus() {
    let waiting = StartAtLoginStep(done: false, action: .openSettings)
    let items = MenuModel.items(MenuInput(status: "Needs approval", version: "0.0.0", startAtLogin: waiting))
    XCTAssertEqual(items[1], .action(StartAtLogin.approveTitle, .openLoginItems))
    let done = MenuModel.items(MenuInput(status: "Online", version: "0.0.0",
                                         startAtLogin: StartAtLoginStep(done: true, action: nil)))
    XCTAssertFalse(done.contains(.action(StartAtLogin.approveTitle, .openLoginItems)))
  }
}
