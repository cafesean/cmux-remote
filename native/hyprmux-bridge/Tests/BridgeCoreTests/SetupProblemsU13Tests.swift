import XCTest
@testable import BridgeCore

/// p58 U13: the "turn on HyprMux Bridge" step follows the macOS major. On 27 the Bridge row does not add itself to
/// System & App Protection Override: "+" > Recently Requested > HyprMux Bridge > Override System Protections.
final class SetupProblemsU13Tests: XCTestCase {
  let old = "In System Settings > Privacy & Security, turn on HyprMux Bridge."

  func testMacOS27PicksTheOverrideSystemProtectionsSteps() throws {
    let s = try XCTUnwrap(SetupProblems.fallbackSteps("permissions", macOSMajor: 27))
    XCTAssertFalse(s.contains(old))
    XCTAssertTrue(s.contains { $0.contains("Recently Requested > HyprMux Bridge, click Override System Protections") })
  }

  func testMacOS26AndOlderKeepTheToggleStep() throws {
    for m in [26, 15] {
      let s = try XCTUnwrap(SetupProblems.fallbackSteps("permissions", macOSMajor: m))
      XCTAssertTrue(s.contains(old), "\(m)")
      XCTAssertEqual(s, SetupProblems.stepsFallback["permissions"])
    }
    XCTAssertEqual(SetupProblems.fallbackSteps("tunnel", macOSMajor: 27), SetupProblems.stepsFallback["tunnel"])
  }
}
