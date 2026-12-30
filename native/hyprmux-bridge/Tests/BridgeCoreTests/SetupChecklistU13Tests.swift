import XCTest
@testable import BridgeCore

/// p58 U13: the checklist's Accessibility row follows the macOS major, like SetupProblems.fallbackSteps. On 27 the
/// Bridge row does not add itself to System & App Protection Override, so "turn on HyprMux Bridge" is wrong there.
final class SetupChecklistU13Tests: XCTestCase {
  func state(ax: PermissionRowState) -> SetupState {
    SetupState(cmux: .ready, background: StartAtLoginStep(done: true, action: nil), screenRecording: .granted,
               accessibility: ax, signedIn: true, connect: .idle)
  }
  func axRow(_ ax: PermissionRowState, _ major: Int) -> SetupStep {
    SetupChecklist.steps(state(ax: ax), macOSMajor: major).first { $0.id == .accessibility }!
  }

  func testMacOS27AccessibilityRowNamesTheOverrideFlow() {
    let row = axRow(.notAsked, 27)
    XCTAssertFalse(row.title.contains("turn on"), row.title)
    XCTAssertTrue(row.title.contains("System & App Protection Override"), row.title)
    XCTAssertEqual(axRow(.askedOff, 27).detail, SetupProblems.axOverrideStep)
    XCTAssertTrue(SetupProblems.axOverrideStep.contains("Recently Requested > HyprMux Bridge, click Override System Protections"))
    // Same words as the checklist sentence; in the steps list it follows "Accessibility: " with a lower-case "in",
    // word for word the health row (lib/mac-screen.js TURN_ON_STEPS_AX_OVERRIDE, test/p58-u13-ax-settings-path.test.js).
    let s = SetupProblems.axOverrideStep
    XCTAssertTrue(SetupProblems.fallbackSteps("permissions", macOSMajor: 27)!.contains("Accessibility: " + s.prefix(1).lowercased() + s.dropFirst()))
  }

  func testMacOS26AndOlderKeepTheToggleWords() {
    for m in [26, 15] {
      XCTAssertEqual(axRow(.notAsked, m).title, "Accessibility — turn on HyprMux Bridge", "\(m)")
      XCTAssertEqual(axRow(.askedOff, m).detail, "Turn on the switch for HyprMux Bridge", "\(m)")
    }
  }

  func testScreenRecordingRowIsTheSameOn27() {
    let s = SetupState(cmux: .ready, background: StartAtLoginStep(done: true, action: nil), screenRecording: .askedOff,
                       accessibility: .notAsked, signedIn: true, connect: .idle)
    XCTAssertEqual(SetupChecklist.steps(s, macOSMajor: 27)[2], SetupChecklist.steps(s, macOSMajor: 26)[2])
  }
}
