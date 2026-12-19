import AppKit
import XCTest
@testable import BridgeCore

/// p57 H6: the Bridge menu shows setup problems; its item opens a window with the same lines and buttons
/// (mockups/health-lines.html, Bridge part). Fixtures copy the literal shape server.js GET /api/health sends today
/// (lib/health.js check(): { id, state, reason, fix, skipped, since } inside { checks, at }).
final class SetupProblemsP57H6Tests: XCTestCase {
  /// Literal reasons from lib/health.js; ids in the specs §2.1 order (push joined before single-copy, H4).
  static let healthJSON = """
  {"checks":[
   {"id":"cmux","state":"ok","reason":"cmux is reachable","fix":null,"skipped":false,"since":1766140000000},
   {"id":"cmux-version","state":"warn","reason":"cmux 0.60.0 is older than 0.64.0: update cmux","fix":"steps","skipped":false,"since":1766140000000},
   {"id":"panes","state":"ok","reason":"Waits on cmux","fix":null,"skipped":true,"since":1766140000000},
   {"id":"status-source","state":"ok","reason":"3 Claude sessions, all with a status source","fix":null,"skipped":false,"since":1766140000000},
   {"id":"hooks","state":"warn","reason":"Claude hooks are not installed (status still works from transcripts)","fix":"button","skipped":false,"since":1766140000000},
   {"id":"permissions","state":"ok","reason":"not checked","fix":null,"skipped":false,"since":1766140000000},
   {"id":"tunnel","state":"ok","reason":"Remote access is reachable","fix":null,"skipped":false,"since":1766140000000},
   {"id":"push","state":"ok","reason":"no push batch yet","fix":null,"skipped":false,"since":1766140000000},
   {"id":"single-copy","state":"ok","reason":"running from Applications","fix":null,"skipped":false,"since":1766140000000}
  ],"at":1766140001234}
  """

  func testDecodesTheLiteralHealthAnswer() throws {
    let r = try XCTUnwrap(HealthReport.parse(Data(Self.healthJSON.utf8)))
    XCTAssertEqual(r.checks.count, 9)
    XCTAssertEqual(r.at, 1766140001234)
    XCTAssertEqual(r.checks[1].fix, "steps")
    XCTAssertNil(r.checks[0].fix)
    XCTAssertEqual(r.checks[2].skipped, true)
    let p = SetupProblems.problems(r.checks)
    XCTAssertEqual(p.map(\.id), ["cmux-version", "hooks"], "ok and skipped rows are not problems")
    XCTAssertNil(HealthReport.parse(Data("{\"error\":\"no_machine\"}".utf8)))
    XCTAssertNil(HealthReport.parse(Data("not json".utf8)))
  }

  func testUnknownFieldsAndMissingOptionalsStillDecode() throws {
    let j = #"{"checks":[{"id":"x","state":"broken","reason":"r","extra":1}],"at":1}"#
    let r = try XCTUnwrap(HealthReport.parse(Data(j.utf8)))
    XCTAssertEqual(SetupProblems.problems(r.checks).count, 1)
  }

  func testMenuTitleAndItemForZeroAndTwoProblems() throws {
    XCTAssertNil(SetupProblems.menuTitle(count: 0))
    XCTAssertEqual(SetupProblems.menuTitle(count: 1), "1 Setup Problem…")
    XCTAssertEqual(SetupProblems.menuTitle(count: 2), "2 Setup Problems…")
    XCTAssertEqual(MenuBarStatus.problemTitle(count: 0), "")
    XCTAssertEqual(MenuBarStatus.problemTitle(count: 2), "⚠︎")

    let zero = MenuModel.items(MenuInput(status: "Online", version: "0.6.39"))
    XCTAssertFalse(zero.contains { if case .action(_, .openSetupProblems, _) = $0 { return true }; return false })

    let two = MenuModel.items(MenuInput(status: "Online", version: "0.6.39", setupProblems: 2))
    let i = try XCTUnwrap(two.firstIndex(of: .action("2 Setup Problems…", .openSetupProblems)))
    let c = try XCTUnwrap(two.firstIndex(of: .action(MenuModel.connectTitle, .connectDevice)))
    XCTAssertLessThan(i, c, "above Connect a Device…")
    XCTAssertTrue(two.contains(.action(SetupProblems.copyTitle, .copyDiagnostics)))
    XCTAssertTrue(zero.contains(.action(SetupProblems.copyTitle, .copyDiagnostics)))
  }

  func testButtonLabelsMatchTheApp() {
    // Lead ruling (matches app H5): fix=button labels by check id.
    XCTAssertEqual(SetupProblems.buttonTitle(fix: "button", id: "hooks"), "Install")
    XCTAssertEqual(SetupProblems.buttonTitle(fix: "button", id: "permissions"), "Open Settings")
    XCTAssertEqual(SetupProblems.buttonTitle(fix: "button", id: "tunnel"), "Reconnect")
    XCTAssertEqual(SetupProblems.buttonTitle(fix: "button", id: "cmux"), "Open cmux")
    XCTAssertEqual(SetupProblems.buttonTitle(fix: "button", id: "other"), "Fix")
    XCTAssertEqual(SetupProblems.lineText(HealthCheck(id: "hooks", state: "warn", reason: "r", fix: "button")), "Session status hooks are missing")
    XCTAssertEqual(SetupProblems.lineText(HealthCheck(id: "push", state: "warn", reason: "r", fix: "steps")), "Phone alerts are not set up")
    XCTAssertEqual(SetupProblems.lineText(HealthCheck(id: "tunnel", state: "broken", reason: "Remote access is not reachable", fix: "auto")), "Remote access is not reachable")
    XCTAssertEqual(SetupProblems.buttonTitle(fix: "steps"), "Show Steps")
    XCTAssertNil(SetupProblems.buttonTitle(fix: "auto"))
    XCTAssertNil(SetupProblems.buttonTitle(fix: nil))
    XCTAssertEqual(SetupProblems.windowTitle, "Setup Problems")
    XCTAssertEqual(SetupProblems.copyTitle, "Copy Diagnostics")
  }

  func testDiagnosticsCarryNoPathHostOrToken() {
    let home = "/Users/someone/Library/Application Support/HyprMux"
    let host = "mac-7f3a.example.test"
    // Built at run time so no secret-shaped literal sits in the public repo (made-up values).
    let token = "hm" + "_live_" + String(repeating: "9f8e7d6c", count: 4)
    let jwt = ["ey" + "JhbGciOiJub25lIn0", "ey" + "JzdWIiOiJ4In0", String(repeating: "c2ln", count: 6)].joined(separator: ".")
    let checks = [
      HealthCheck(id: "hooks", state: "warn", reason: "settings at \(home)/settings.json unreadable", fix: "button"),
      HealthCheck(id: "tunnel", state: "broken", reason: "https://\(host)/healthz answered 530", fix: "steps"),
      HealthCheck(id: "push", state: "warn", reason: "Expo said InvalidCredentials for \(token) and \(jwt)", fix: nil),
      HealthCheck(id: "cmux", state: "ok", reason: "cmux is reachable", fix: nil),
    ]
    let d = SetupProblems.diagnostics(bridgeVersion: "0.6.39", osVersion: "macOS 26.5", checks: checks)
    for leak in [home, "/Users/", "someone", host, "example.test", token, jwt, "eyJ", "settings.json"] {
      XCTAssertFalse(d.contains(leak), "diagnostics leaked \(leak):\n\(d)")
    }
    XCTAssertTrue(d.contains("HyprMux Bridge 0.6.39"))
    XCTAssertTrue(d.contains("hooks: warn"))
    XCTAssertTrue(d.contains("tunnel: broken"))
    XCTAssertTrue(d.contains("cmux: ok"))
    XCTAssertTrue(d.contains("InvalidCredentials"), "the error word itself stays")
  }

  /// Visual proof without screen capture: the window content rendered offscreen. H6_PNG_OUT names the PNG file.
  @MainActor func testRendersTheWindowOffscreen() throws {
    let r = try XCTUnwrap(HealthReport.parse(Data(Self.healthJSON.utf8)))
    let fixture = [HealthCheck(id: "hooks", state: "warn", reason: "Claude hooks are not installed (status still works from transcripts)", fix: "button"),
                   HealthCheck(id: "push", state: "warn", reason: "Expo push: InvalidCredentials", fix: "steps")]
    XCTAssertEqual(SetupProblems.problems(r.checks).count, 2)
    let v = SetupProblemsView(problems: fixture, onFix: { _ in }, onCopy: {})
    v.layoutForRender()
    let buttons = v.allButtons().map(\.title)
    XCTAssertEqual(buttons, ["Install", "Show Steps", "Copy Diagnostics"])
    let labels = v.allLabels()
    XCTAssertEqual(labels, ["Session status hooks are missing", "Phone alerts are not set up"])
    // Mockup sizes (Chrome render of health-lines.html .win): <button> is border-box, so Install = min-width 84
    // and Show Steps = its text + 26 (about 99, wider than Install, as drawn); row 10 + 26.2 + 10 (+1 hairline).
    let w = v.allButtons().map { $0.intrinsicContentSize.width }
    XCTAssertEqual(w[0], 84, accuracy: 0.5)
    XCTAssertEqual(w[1], 99, accuracy: 3, "Show Steps as the mockup draws it")
    XCTAssertEqual(v.allButtons()[0].intrinsicContentSize.height, 26.2, accuracy: 0.5)
    XCTAssertEqual(MockStyle.rowHeight + 1, 47.2, accuracy: 0.5)
    XCTAssertEqual(v.frame.height, (MockStyle.rowHeight + 1) * 2 + MockStyle.rowHeight, accuracy: 1.5)
    let png = try XCTUnwrap(v.pngData())
    XCTAssertGreaterThan(png.count, 1000)
    if let out = ProcessInfo.processInfo.environment["H6_PNG_OUT"] {
      try png.write(to: URL(fileURLWithPath: out))
      try XCTUnwrap(v.pngData(dark: true)).write(to: URL(fileURLWithPath: out.replacingOccurrences(of: ".png", with: "-dark.png")))
    }
  }
}
