import XCTest
@testable import BridgeCore

/// p64 PF8 "Allow Password Fill from iPhone and iPad": the Mac switch file Node reads, default off, the menu item.
/// The literal file bytes and the path below are grepped by the Node side test.
final class FillSwitchP64Tests: XCTestCase {
  var dir: String!
  var file: String { dir + "/fill-switch.json" }

  override func setUp() { dir = NSTemporaryDirectory() + "p64sw-" + UUID().uuidString }
  override func tearDown() { try? FileManager.default.removeItem(atPath: dir) }

  func text(_ p: String) -> String { String(decoding: FileManager.default.contents(atPath: p) ?? Data(), as: UTF8.self) }

  func testPathIsBesideTheUnlockSwitch() {
    XCTAssertEqual(FillSwitch.path(home: "/Users/u", env: [:]), "/Users/u/.config/cmux-remote/fill-switch.json")
    XCTAssertEqual(FillSwitch.path(home: "/Users/u", env: ["HYPERMUX_HOME": "/srv/hm"]), "/srv/hm/fill-switch.json")
    XCTAssertEqual(FillSwitch.path(home: "/Users/u", env: ["HYPERMUX_HOME": "rel/x"]), "/Users/u/.config/cmux-remote/fill-switch.json")
  }

  func testDefaultOffAndReadFailsClosed() throws {
    XCTAssertEqual(FillSwitch.read(path: file), FillSwitchRecord(state: .unset))
    XCTAssertFalse(FillSwitch.read(path: file).isOn, "absent = off")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let cases: [(String, FillSwitchRecord)] = [
      (#"{"enabledBy":"owner","mac":"on","v":1}"#, FillSwitchRecord(state: .on)),
      (#"{"mac":"off_by_owner","v":1}"#, FillSwitchRecord(state: .offByOwner)),
      (#"{"mac":"unset","v":1}"#, FillSwitchRecord(state: .unset)),
      // Only this menu turns it on: an "on" not written by the owner here reads as off.
      (#"{"enabledBy":"a1b2c3d4e5f6","mac":"on","v":1}"#, FillSwitchRecord(state: .unset, unreadable: true)),
      (#"{"mac":"on","v":1}"#, FillSwitchRecord(state: .unset, unreadable: true)),
      (#"{"mac":"on","v":2,"enabledBy":"owner"}"#, FillSwitchRecord(state: .unset, unreadable: true)),
      ("{not json", FillSwitchRecord(state: .unset, unreadable: true)),
    ]
    for (raw, want) in cases {
      try Data(raw.utf8).write(to: URL(fileURLWithPath: file))
      XCTAssertEqual(FillSwitch.read(path: file), want, raw)
      XCTAssertEqual(FillSwitch.read(path: file).isOn, want.state == .on, raw)
    }
  }

  func testOneClickWritesTheLiteralFiles() throws {
    XCTAssertEqual(FillSwitch.next(.unset), .on)
    XCTAssertEqual(FillSwitch.next(.on), .offByOwner)
    XCTAssertEqual(FillSwitch.next(.offByOwner), .on)
    XCTAssertEqual(try FillSwitch.toggle(path: file).state, .on)
    XCTAssertEqual(text(file), #"{"enabledBy":"owner","mac":"on","v":1}"#)
    XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: file)[.posixPermissions] as? NSNumber)?.intValue, 0o600)
    XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: dir)[.posixPermissions] as? NSNumber)?.intValue, 0o700)
    XCTAssertEqual(try FillSwitch.toggle(path: file).state, .offByOwner)
    XCTAssertEqual(text(file), #"{"mac":"off_by_owner","v":1}"#)
    XCTAssertEqual(try FillSwitch.toggle(path: file).state, .on)
    XCTAssertEqual(text(file), #"{"enabledBy":"owner","mac":"on","v":1}"#)
    XCTAssertThrowsError(try FillSwitch.write(.on, path: "rel/fill-switch.json"))
  }

  func testUnreadableFileIsKeptAsideOnce() throws {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try Data("{broken".utf8).write(to: URL(fileURLWithPath: file))
    XCTAssertEqual(try FillSwitch.toggle(path: file).state, .on)
    XCTAssertEqual(text(file + ".unreadable"), "{broken")
  }

  func testWords() {
    XCTAssertEqual(FillSwitch.title, "Allow Password Fill from iPhone and iPad")
    XCTAssertEqual(FillSwitch.menuTitle(.on), "Allow Password Fill from iPhone and iPad: On")
    XCTAssertEqual(FillSwitch.menuTitle(.offByOwner), "Allow Password Fill from iPhone and iPad: Off")
    XCTAssertEqual(FillSwitch.menuTitle(.unset), "Allow Password Fill from iPhone and iPad: Off", "unset shows Off")
  }

  func testMenuItemSitsUnderTheUnlockItemNoDetailLine() {
    let base = MenuInput(status: "Online", remoteAccessOn: true, version: "0.6.49")
    XCTAssertFalse(MenuModel.items(base).contains { if case .action(_, .toggleFillFromDevices, _) = $0 { return true }; return false },
                   "not read = no item")
    for s in [FillSwitchState.on, .offByOwner, .unset] {
      var i = base
      i.unlockSwitch = .on; i.unlockDetail = "Turned on from this Mac"; i.fillSwitch = s
      let m = MenuModel.items(i)
      guard let u = m.firstIndex(of: .action("Allow Unlock from iPad: On", .toggleUnlockFromIPad, checked: true)) else { return XCTFail("unlock") }
      XCTAssertEqual(m[u + 1], .info("Turned on from this Mac"))
      XCTAssertEqual(m[u + 2], .action(FillSwitch.menuTitle(s), .toggleFillFromDevices, checked: s == .on))
      XCTAssertEqual(m[u + 3], .separator, "no detail line under the fill item")
    }
    // Without the unlock item the fill item sits right under remote access.
    var i = base; i.fillSwitch = .unset
    let m = MenuModel.items(i)
    guard let r = m.firstIndex(of: .action(MenuModel.remoteAccessTitle, .toggleRemoteAccess, checked: true)) else { return XCTFail("remote") }
    XCTAssertEqual(m[r + 1], .action("Allow Password Fill from iPhone and iPad: Off", .toggleFillFromDevices, checked: false))
  }
}
