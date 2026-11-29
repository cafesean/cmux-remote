import XCTest
@testable import ScreenStreamCore

/// HMX k220-K2 three-hop, hop 2->3: the Bridge videoItem output (test/fixtures/k220-three-hop.json, asserted equal to
/// the live videoItem by test/hmx-k220-keys.test.js) -> InputItem.from -> InputPlanner.plan -> posted keycode + flags.
/// k220-K3: the HMKeyTap combo list.
final class K220KeysTests: XCTestCase {
  func fixture() throws -> [[String: Any]] {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: root.appendingPathComponent("test/fixtures/k220-three-hop.json"))
    let o = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    return try XCTUnwrap(o["cases"] as? [[String: Any]])
  }

  func testThreeHopBridgeItemPlansTheKeycodeAndFlags() throws {
    let cases = try fixture()
    XCTAssertEqual(cases.map { $0["name"] as? String }, ["cmd+q", "cmd+1", "cmd+shift+n", "f5", "cmd+s", "opt+tab"])
    for c in cases {
      let name = c["name"] as! String
      let bridge = try XCTUnwrap(c["bridge"] as? [String: Any])
      let it = try XCTUnwrap(InputItem.from(bridge, gen: 1, epoch: 1), name)
      let code = UInt16((c["code"] as! NSNumber).intValue), flags = UInt64((c["flags"] as! NSNumber).intValue)
      let plan = InputPlanner.plan(it, display: nil, secureInput: false, leftHeld: false)
      XCTAssertEqual(try plan.get(), [.key(code: code, down: true, flags: flags), .key(code: code, down: false, flags: flags)], name)
    }
  }

  func testUnknownKeyOrModifierStillRefused() {
    for (k, m) in [("f13", [String]()), ("q", ["hyper"])] {
      let it = InputItem(gen: 1, epoch: 1, seq: 1, t: "key", key: k, mods: m)
      XCTAssertEqual(InputPlanner.plan(it, display: nil, secureInput: false, leftHeld: false), .failure(.badkey), "\(m)+\(k)")
    }
  }

  func testTapCapturesTheK3SystemCombos() {
    let c = KeyCombo.cmd, s = KeyCombo.shift, ct = KeyCombo.ctrl
    let fn: UInt64 = 0x800000, numpad: UInt64 = 0x200000   // arrow keys carry these bits too
    let want: [(UInt16, UInt64, String)] = [
      (48, c, "cmd+tab"), (48, c | s, "cmd+shift+tab"), (49, c, "cmd+space"), (50, c, "cmd+`"),
      (126, ct | fn | numpad, "ctrl+up"), (125, ct | fn | numpad, "ctrl+down"), (123, ct | fn | numpad, "ctrl+left"),
      (124, ct | fn | numpad, "ctrl+right"), (20, c | s, "cmd+shift+3"), (21, c | s, "cmd+shift+4"), (23, c | s, "cmd+shift+5"),
      (12, c | ct, "cmd+ctrl+q"),
      (12, c, "cmd+q"), (4, c, "cmd+h"), (4, c | KeyCombo.opt, "cmd+opt+h"), (46, c, "cmd+m"), (3, c | ct, "cmd+ctrl+f"),
    ]
    for (k, f, name) in want { XCTAssertEqual(KeyCombo.match(keycode: k, flags: f), name, name) }
    XCTAssertEqual(Set(want.map { $0.2 }), Set(KeyCombo.all))
    XCTAssertEqual(KeyCombo.all.count, 17)
  }

  func testTapNeverTakesForceQuitOrOtherAppCombos() {
    let c = KeyCombo.cmd, o = KeyCombo.opt, s = KeyCombo.shift, ct = KeyCombo.ctrl
    XCTAssertNil(KeyCombo.match(keycode: 53, flags: c | o))        // ⌥⌘Esc Force Quit stays local, always
    XCTAssertNil(KeyCombo.match(keycode: 53, flags: c | o | s))
    XCTAssertNil(KeyCombo.match(keycode: 1, flags: c))             // ⌘S: reaches the app, goes through K1
    XCTAssertNil(KeyCombo.match(keycode: 46, flags: c | s))        // ⌘⇧M: exact mods only
    XCTAssertNil(KeyCombo.match(keycode: 126, flags: 0x800000))    // plain ↑ (fn bit only)
    XCTAssertNil(KeyCombo.match(keycode: 126, flags: ct | s))      // ⌃⇧↑: exact mods only
    XCTAssertNil(KeyCombo.match(keycode: 20, flags: c))            // ⌘3 without shift
    XCTAssertNil(KeyCombo.match(keycode: 12, flags: c | ct | o))   // ⌃⌥⌘Q
  }

  func testTapTakesCombosOnlyWhileTheViewerIsFrontmost() {
    XCTAssertTrue(KeyCombo.viewerIsFrontmost("com.hyprmux.app"))
    XCTAssertFalse(KeyCombo.viewerIsFrontmost("com.apple.Safari"))
    XCTAssertFalse(KeyCombo.viewerIsFrontmost(nil))
  }
}
