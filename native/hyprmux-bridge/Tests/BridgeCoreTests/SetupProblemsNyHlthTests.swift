import XCTest
@testable import BridgeCore

/// NY-HLTH (2026-12-23): Show Steps showed "Remote access is not reachable" a second time. The alert body is
/// now the numbered steps the Bridge sends (lib/health.js STEPS), with the same text built in for known ids.
final class SetupProblemsNyHlthTests: XCTestCase {
  /// Literal GET /api/health row from lib/health.js check('tunnel', 'broken', …, 'steps') after NY-HLTH.
  let body = #"{"checks":[{"id":"tunnel","state":"broken","reason":"Remote access is not reachable","fix":"steps","skipped":false,"since":1766140000000,"steps":["Check that this Mac is connected to the internet.","Open the HyprMux Bridge menu and check that Allow Remote Access is ticked.","Choose Connect a Device… in the Bridge menu: it sets up remote access again.","Still not reachable: hold Option, open the Bridge menu and choose Restart.","Do not sign out of the Bridge: signing out removes remote access for this Mac."]}],"at":1766140000000}"#

  func testStepsFromTheBridgeAreNumberedAndNeverTheReason() throws {
    let r = try XCTUnwrap(HealthReport.parse(Data(body.utf8)))
    let c = r.checks[0]
    XCTAssertEqual(c.steps?.count, 5)
    let text = SetupProblems.stepsText(c)
    XCTAssertTrue(text.hasPrefix("1. Check that this Mac is connected to the internet.\n2. "))
    XCTAssertTrue(text.contains("3. Choose Connect a Device… in the Bridge menu"))
    XCTAssertFalse(text.contains(c.reason))
    XCTAssertNotEqual(SetupProblems.stepsAlertTitle, SetupProblems.lineText(c))
  }

  func testOldBridgeRowWithoutStepsUsesTheSameBuiltInText() throws {
    let old = HealthCheck(id: "tunnel", state: "broken", reason: "Remote access is not reachable", fix: "steps")
    XCTAssertEqual(SetupProblems.steps(old), SetupProblems.stepsFallback["tunnel"])
    let fromBridge = try XCTUnwrap(HealthReport.parse(Data(body.utf8))).checks[0]
    XCTAssertEqual(SetupProblems.steps(old), fromBridge.steps)
    XCTAssertFalse(SetupProblems.stepsText(old).contains(old.reason))
  }

  func testUnknownIdShowsTheReasonOnlyWhenTheLineDoesNotAlreadySayIt() {
    let same = HealthCheck(id: "x", state: "warn", reason: "r", fix: "steps")
    XCTAssertEqual(SetupProblems.steps(same), [])
    let hooks = HealthCheck(id: "hooks", state: "warn", reason: "detail", fix: "steps")
    XCTAssertEqual(SetupProblems.steps(hooks), ["detail"])
  }
}
