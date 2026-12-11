import XCTest
@testable import BridgeCore

/// Reachability that turns true once cmux socket access is written (cmux reloads its config).
final class FlipReach: CmuxReachability {
  var ok: Bool?
  var probes = 0
  init(_ ok: Bool?) { self.ok = ok }
  func cmuxReachable() -> Bool? { probes += 1; return ok }
}

/// p56 S2c (proof s7sig4d): cmux installed after the setup window closed kept socketControlMode=cmuxOnly and the
/// Bridge saw 0 sessions forever. The core's periodic pass runs the same ensure, with the same decision rules.
final class CmuxAccessHealP56Tests: XCTestCase {
  let home = "/Users/example"
  var path: String { home + "/.config/cmux/cmux.json" }
  var logsDir = ""

  override func setUp() {
    logsDir = NSTemporaryDirectory() + "cmux-heal-\(UUID().uuidString)"
    try? FileManager.default.createDirectory(atPath: logsDir, withIntermediateDirectories: true)
  }

  func heal(_ h: FakeCmuxAccessHost, installed: @escaping () -> Bool, reach: CmuxReachability?,
            clock: FakeClock, password: Bool = false) -> CmuxAccessHeal {
    CmuxAccessHeal(access: CmuxAccess(host: h, homeDirectory: home, hasSocketPassword: { password }),
                   installed: installed, reach: { reach }, clock: clock, logsDir: logsDir)
  }

  func coreLog() -> String { (try? String(contentsOfFile: logsDir + "/core.log", encoding: .utf8)) ?? "" }

  func testCmuxInstalledAfterSetupGetsAutomationOnALaterCorePass() {
    let h = FakeCmuxAccessHost()
    h.files[path] = "{\n  \"automation\": { \"socketControlMode\": \"cmuxOnly\" }\n}\n"
    var installed = false
    let reach = FlipReach(false)
    let clock = FakeClock()
    let hl = heal(h, installed: { installed }, reach: reach, clock: clock)
    hl.pass()
    XCTAssertTrue(h.writes.isEmpty, "cmux not installed yet: nothing touched")
    XCTAssertEqual(reach.probes, 0)
    installed = true
    hl.pass()
    XCTAssertTrue(h.writes.isEmpty, "next check waits for the retry interval")
    clock.t += BridgeLimits.cmuxAccessRetrySeconds
    hl.pass()
    XCTAssertEqual(h.writes, [path])
    XCTAssertTrue(h.files[path]!.contains("\"socketControlMode\": \"automation\""), h.files[path]!)
    XCTAssertEqual(h.reloads, 1)
    XCTAssertTrue(coreLog().contains("cmux-access"), coreLog())
    XCTAssertTrue(coreLog().contains("core_pass"), coreLog())
    // Next pass: the mode is now automation (a mode the Bridge never replaces): no second write.
    clock.t += BridgeLimits.cmuxAccessRetrySeconds
    hl.pass()
    XCTAssertEqual(h.writes, [path])
  }

  func testCorePassNeverTouchesAModeThePersonChose() {
    let h = FakeCmuxAccessHost()
    h.files[path] = "{ \"automation\": { \"socketControlMode\": \"password\" } }"
    let clock = FakeClock()
    let hl = heal(h, installed: { true }, reach: FlipReach(false), clock: clock, password: true)
    hl.pass()
    clock.t += BridgeLimits.cmuxAccessRetrySeconds
    hl.pass()
    XCTAssertTrue(h.writes.isEmpty)
    XCTAssertEqual(coreLog().components(separatedBy: "cmux-access").count - 1, 1, "an unchanged decision logs once")
  }

  func testCorePassDoesNothingWhenCmuxAnswersOrServerIsDown() {
    let h = FakeCmuxAccessHost()
    let clock = FakeClock()
    heal(h, installed: { true }, reach: FlipReach(true), clock: clock).pass()
    heal(h, installed: { true }, reach: FlipReach(nil), clock: clock).pass()
    heal(h, installed: { true }, reach: nil, clock: clock).pass()
    XCTAssertTrue(h.writes.isEmpty)
    XCTAssertEqual(h.reloads, 0)
  }
}
