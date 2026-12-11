import XCTest
@testable import BridgeCore

final class FakeHelperRunner: ScreenHelperRunner {
  var calls: [(bin: String, args: [String], timeout: TimeInterval)] = []
  var pending: [(Int32?) -> Void] = []
  var autoFinish: Int32?? = .some(0)
  func run(_ bin: String, _ args: [String], timeout: TimeInterval, done: @escaping (Int32?) -> Void) {
    calls.append((bin, args, timeout))
    if let code = autoFinish { done(code) } else { pending.append(done) }
  }
}

/// p56 S4g: the Screen Recording ask runs `hm-screen-stream --request` (the capturing process), not the menu app.
final class ScreenHelperRequestS4gTests: XCTestCase {
  let bin = "/Applications/HyprMux Bridge.app/Contents/MacOS/hm-screen-stream"

  func probe(_ runner: FakeHelperRunner, base: FakeSetupProbe, exists: Bool = true,
             log: @escaping (String, [(String, String?)]) -> Void = { _, _ in }) -> HelperPermissionProbe {
    HelperPermissionProbe(base: base, helperPath: bin, runner: runner, exists: { _ in exists }, log: log)
  }

  func tmp(_ name: String) -> String {
    FileManager.default.temporaryDirectory.appendingPathComponent("p56s4g-\(UUID().uuidString)").appendingPathComponent(name).path
  }

  func testHelperPathIsNextToTheExecutableLikeTheRuntime() {
    XCTAssertEqual(ScreenHelperRequest.helperPath(executablePath: "/Applications/HyprMux Bridge.app/Contents/MacOS/HyprMuxBridge"),
                   bin)
    XCTAssertNil(ScreenHelperRequest.helperPath(executablePath: nil))
    XCTAssertNil(ScreenHelperRequest.helperPath(executablePath: ""))
  }

  func testScreenRecordingAskRunsHelperRequestNotMenuApp() {
    let runner = FakeHelperRunner(), base = FakeSetupProbe()
    var logged: [String] = []
    let p = probe(runner, base: base) { e, _ in logged.append(e) }
    var doneCount = 0
    p.request(.screenRecording) { doneCount += 1 }
    XCTAssertEqual(runner.calls.map(\.bin), [bin])
    XCTAssertEqual(runner.calls.first?.args, ["--request"])
    XCTAssertEqual(runner.calls.first?.timeout, ScreenHelperRequest.waitSeconds)
    XCTAssertEqual(base.requests, [])   // no in-process CGRequestScreenCaptureAccess
    XCTAssertEqual(doneCount, 1)
    XCTAssertEqual(logged, ["screen-request", "screen-request-done"])
  }

  func testAccessibilityStaysInProcess() {
    let runner = FakeHelperRunner(), base = FakeSetupProbe()
    probe(runner, base: base).request(.accessibility)
    XCTAssertTrue(runner.calls.isEmpty)
    XCTAssertEqual(base.requests, [.accessibility])
  }

  func testMissingHelperFallsBackToInProcessAsk() {
    let runner = FakeHelperRunner(), base = FakeSetupProbe()
    var fields: [(String, String?)] = []
    probe(runner, base: base, exists: false) { _, f in fields = f }.request(.screenRecording)
    XCTAssertTrue(runner.calls.isEmpty)
    XCTAssertEqual(base.requests, [.screenRecording])
    XCTAssertEqual(fields.first(where: { $0.0 == "reason" })?.1, "helper_missing")
    let noPath = HelperPermissionProbe(base: base, helperPath: nil, runner: runner, exists: { _ in true })
    noPath.request(.screenRecording)
    XCTAssertTrue(runner.calls.isEmpty)
  }

  func testStatusIsTheBaseRead() {
    let p = probe(FakeHelperRunner(), base: FakeSetupProbe())
    XCTAssertEqual(p.status(), PermissionStatus(screenRecording: true, accessibility: false))
  }

  func testChecklistTurnOnOpensPaneOnlyAfterHelperReturns() {
    let runner = FakeHelperRunner(); runner.autoFinish = .none
    let base = FakeSetupProbe(), p = probe(runner, base: base)
    var progress = SetupProgress()
    let marker = SetupMarker(path: tmp("remote-desktop-setup-asked"))
    var opened: [URL] = []
    SetupPermissionFlow.turnOn(.screenRecording, progress: &progress, probe: p, marker: marker) { opened.append($0) }
    XCTAssertEqual(runner.calls.first?.args, ["--request"])
    XCTAssertTrue(progress.wasAsked(.screenRecording))
    XCTAssertTrue(marker.exists)
    XCTAssertTrue(opened.isEmpty)          // pane waits for the helper (the app is in the list by then)
    runner.pending.removeFirst()(0)
    XCTAssertEqual(opened.count, 1)
    XCTAssertEqual(opened.last?.absoluteString.hasSuffix("Privacy_ScreenCapture"), true)
    // Second press: pane only, no second helper run.
    SetupPermissionFlow.turnOn(.screenRecording, progress: &progress, probe: p, marker: marker) { opened.append($0) }
    XCTAssertEqual(runner.calls.count, 1)
    XCTAssertEqual(opened.count, 2)
    XCTAssertEqual(base.requests, [])
  }

  func testChecklistTurnOnOpensPaneEvenWhenHelperTimesOut() {
    let runner = FakeHelperRunner(); runner.autoFinish = .some(nil)
    var progress = SetupProgress()
    var opened = 0
    SetupPermissionFlow.turnOn(.screenRecording, progress: &progress, probe: probe(runner, base: FakeSetupProbe()),
                               marker: SetupMarker(path: tmp("m"))) { _ in opened += 1 }
    XCTAssertEqual(opened, 1)
  }

  func testMenuAllowScreenRecordingAsksThroughHelperEveryPress() {
    let runner = FakeHelperRunner(), base = FakeSetupProbe(), p = probe(runner, base: base)
    var opened: [URL] = []
    RemoteDesktopPermissions.menuAllow(.screenRecording, probe: p) { opened.append($0) }
    RemoteDesktopPermissions.menuAllow(.screenRecording, probe: p) { opened.append($0) }
    XCTAssertEqual(runner.calls.map(\.args), [["--request"], ["--request"]])
    XCTAssertEqual(opened.count, 2)
    XCTAssertEqual(opened.first?.absoluteString.hasSuffix("Privacy_ScreenCapture"), true)
    XCTAssertEqual(base.requests, [])
  }

  func testMenuAllowAccessibilityOnlyOpensPane() {
    let runner = FakeHelperRunner(), base = FakeSetupProbe(), p = probe(runner, base: base)
    var opened: [URL] = []
    RemoteDesktopPermissions.menuAllow(.accessibility, probe: p) { opened.append($0) }
    XCTAssertTrue(runner.calls.isEmpty)
    XCTAssertEqual(base.requests, [])
    XCTAssertEqual(opened.first?.absoluteString.hasSuffix("Privacy_Accessibility"), true)
  }
}
