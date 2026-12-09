import XCTest
@testable import BridgeCore

/// k37: every path that starts, stops or restarts an agent (the tunnel above all) writes one core.log line with
/// the reason and the caller BEFORE it acts, so a cloudflared "graceful shutdown due to signal terminated" can be
/// traced to the path that sent it.
final class TunnelStopReasonK37Tests: WiredTests {
  func coreLog() -> String { (try? String(contentsOfFile: state.paths.logsDir + "/core.log", encoding: .utf8)) ?? "" }

  func wantTunnel() throws {
    try state.setPhoneAccess(true)
    try state.writeTunnelToken("tok-x")
  }

  /// Coordinator whose launchctl says every Bridge label is NOT loaded (exit 113).
  func notLoadedCoordinator() -> AgentCoordinator {
    let r = StubRunner()
    for a in BridgeAgent.allCases { r.bootedOut.insert(a.label) }
    return AgentCoordinator(agents: agents, legacy: LegacyGuard(launchctl: Launchctl(runner: r, uid: 501),
                                                                launchAgentsDir: home + "/none"), state: state)
  }

  func testMenuPollRestartOfNotLoadedTunnelLogsReasonCallerAndStatus() throws {
    try wantTunnel()
    for a in BridgeAgent.required(tunnel: true) { try agents.register(a) }
    agents.log = []
    _ = notLoadedCoordinator().tick()
    XCTAssertTrue(agents.log.contains("-tunnel"), "\(agents.log)")
    XCTAssertTrue(coreLog().contains("agent-restart agent=tunnel reason=launchd_not_loaded caller=menu_poll status=113"), coreLog())
  }

  func testTunnelDroppedAsUnwantedLogsWhichInputDroppedIt() throws {
    try wantTunnel()
    _ = coord.registerRequired(caller: "core_heal")
    XCTAssertTrue(agents.registered.contains(.tunnel))
    try FileManager.default.removeItem(atPath: state.paths.tunnelTokenPath)
    _ = coord.registerRequired(caller: "core_heal")
    XCTAssertFalse(agents.registered.contains(.tunnel))
    XCTAssertTrue(coreLog().contains("agent-stop agent=tunnel reason=not_wanted caller=core_heal phone_access=1 own_token=0"), coreLog())
  }

  func testFirstRegisterLogsAgentStart() throws {
    try wantTunnel()
    _ = coord.tick()
    XCTAssertTrue(coreLog().contains("agent-start agent=tunnel reason=not_registered caller=menu_poll"), coreLog())
    let n = coreLog().count
    _ = coord.tick()
    XCTAssertEqual(coreLog().count, n, "a no-op poll writes nothing")
  }

  func testReregisterAndStopLogEachAgentWithCaller() throws {
    try wantTunnel()
    _ = coord.registerRequired()
    _ = coord.reregisterRequired(skipping: [.core], caller: "menu_restart")
    XCTAssertTrue(coreLog().contains("agent-restart agent=tunnel reason=reregister caller=menu_restart"), coreLog())
    XCTAssertFalse(coreLog().contains("agent-restart agent=core reason=reregister"), coreLog())
    coord.unregisterAll()
    XCTAssertTrue(coreLog().contains("agent-stop agent=tunnel reason=stop_bridge caller=menu_stop"), coreLog())
  }

  func testLineIsWrittenBeforeTheAgentIsTouched() throws {
    try wantTunnel()
    _ = coord.registerRequired()
    final class Spy: AgentService {
      let inner: FakeAgents; let logPath: String; var sawLine = false
      init(_ i: FakeAgents, _ p: String) { inner = i; logPath = p }
      func register(_ a: BridgeAgent) throws { try inner.register(a) }
      func unregister(_ a: BridgeAgent) throws {
        let text = (try? String(contentsOfFile: logPath, encoding: .utf8)) ?? ""
        if a == .tunnel { sawLine = text.contains("agent-restart agent=tunnel reason=reregister") }
        try inner.unregister(a)
      }
      func isRegistered(_ a: BridgeAgent) -> Bool { inner.isRegistered(a) }
    }
    let spy = Spy(agents, state.paths.logsDir + "/core.log")
    let c = AgentCoordinator(agents: spy, legacy: coord.legacy, state: state)
    _ = c.reregisterRequired(caller: "upgrade_restart")
    XCTAssertTrue(spy.sawLine, "the reason line must be in core.log before the tunnel is unregistered")
  }

  func testPhoneAccessOffLogsBeforeStopping() throws {
    try wantTunnel()
    _ = session.setPhoneAccess(false, port: 1)
    XCTAssertTrue(coreLog().contains("agent-stop agent=tunnel reason=phone_access_off caller=set_phone_access"), coreLog())
  }
}
