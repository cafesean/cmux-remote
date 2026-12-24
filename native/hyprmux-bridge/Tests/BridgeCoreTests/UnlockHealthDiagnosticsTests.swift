import XCTest
@testable import BridgeCore

/// p58 U10: the `unlock` health row needs no SetupProblems mapping change: it decodes like any row, `off` is not a
/// problem (state ok), a not-ready row counts and shows its reason, and Copy Diagnostics carries it.
final class UnlockHealthDiagnosticsTests: XCTestCase {
  func testUnlockRowOffIsNotAProblemAndAppearsInDiagnostics() throws {
    let json = #"{"checks":[{"id":"unlock","state":"ok","reason":"Unlock from iPad is off on this Mac","fix":null,"skipped":false,"since":1,"value":"off"},{"id":"permissions","state":"ok","reason":"Mac is locked","fix":null,"skipped":true}],"at":1}"#
    let rep = try XCTUnwrap(HealthReport.parse(Data(json.utf8)))
    XCTAssertTrue(SetupProblems.problems(rep.checks).isEmpty)
    let d = SetupProblems.diagnostics(bridgeVersion: "0.0.0", osVersion: "macOS 26", checks: rep.checks)
    XCTAssertTrue(d.contains("unlock: ok - Unlock from iPad is off on this Mac"), d)
  }

  func testUnlockNotReadyCountsWithStepsButton() throws {
    let c = HealthCheck(id: "unlock", state: "warn", reason: "Unlock from iPad needs Accessibility for HyprMux Bridge", fix: "steps")
    XCTAssertEqual(SetupProblems.problems([c]), [c])
    XCTAssertEqual(SetupProblems.buttonTitle(fix: c.fix, id: c.id), SetupProblems.stepsTitle)
    XCTAssertEqual(SetupProblems.lineText(c), c.reason)
  }
}
