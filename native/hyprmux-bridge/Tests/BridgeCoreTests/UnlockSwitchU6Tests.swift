import XCTest
@testable import BridgeCore

/// p58 U6 "Allow Unlock from iPad": the Mac switch file Node reads (lib/unlock-run.js readSwitch), the menu item and
/// the Settings row. The literal file bytes here are replayed by test/p58-u6-unlock-switch-menu.test.js on the Node side.
final class UnlockSwitchU6Tests: XCTestCase {
  var dir: String!
  var file: String { dir + "/unlock-switch.json" }

  override func setUp() {
    dir = NSTemporaryDirectory() + "u6sw-" + UUID().uuidString
  }
  override func tearDown() { try? FileManager.default.removeItem(atPath: dir) }

  func text(_ p: String) -> String { String(decoding: FileManager.default.contents(atPath: p) ?? Data(), as: UTF8.self) }

  func testPathIsTheFolderNodeReads() {
    XCTAssertEqual(UnlockSwitch.path(home: "/Users/u", env: [:]), "/Users/u/.config/cmux-remote/unlock-switch.json")
    XCTAssertEqual(UnlockSwitch.path(home: "/Users/u", env: ["HYPERMUX_HOME": "/srv/hm"]), "/srv/hm/unlock-switch.json")
    // hm-home ignores a relative or blank HYPERMUX_HOME.
    XCTAssertEqual(UnlockSwitch.path(home: "/Users/u", env: ["HYPERMUX_HOME": "rel/x"]), "/Users/u/.config/cmux-remote/unlock-switch.json")
    XCTAssertEqual(UnlockSwitch.path(home: "/Users/u", env: ["HYPERMUX_HOME": "  "]), "/Users/u/.config/cmux-remote/unlock-switch.json")
  }

  func testReadMatchesNodeRules() throws {
    XCTAssertEqual(UnlockSwitch.read(path: file), UnlockSwitchRecord(state: .unset))   // absent
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let cases: [(String, UnlockSwitchRecord)] = [
      (#"{"v":1,"mac":"on","enabledBy":"a1b2c3d4e5f6"}"#, UnlockSwitchRecord(state: .on, enabledBy: "a1b2c3d4e5f6")),
      (#"{"v":1,"mac":"off_by_owner"}"#, UnlockSwitchRecord(state: .offByOwner)),
      (#"{"v":1,"mac":"unset"}"#, UnlockSwitchRecord(state: .unset)),
      (#"{"v":2,"mac":"on"}"#, UnlockSwitchRecord(state: .unset, unreadable: true)),
      (#"{"v":1,"mac":"maybe"}"#, UnlockSwitchRecord(state: .unset, unreadable: true)),
      ("{not json", UnlockSwitchRecord(state: .unset, unreadable: true)),
    ]
    for (raw, want) in cases {
      try Data(raw.utf8).write(to: URL(fileURLWithPath: file))
      XCTAssertEqual(UnlockSwitch.read(path: file), want, raw)
    }
  }

  func testThreeStatesOneClickAndLiteralFile() throws {
    XCTAssertEqual(UnlockSwitch.next(.unset), .on)
    XCTAssertEqual(UnlockSwitch.next(.on), .offByOwner)
    XCTAssertEqual(UnlockSwitch.next(.offByOwner), .on)

    // Clean install: the folder does not exist yet; the click creates it 0700 and the file 0600.
    XCTAssertEqual(try UnlockSwitch.toggle(path: file), UnlockSwitchRecord(state: .on, enabledBy: "owner"))
    XCTAssertEqual(text(file), #"{"enabledBy":"owner","mac":"on","v":1}"#)
    let fa = try FileManager.default.attributesOfItem(atPath: file)
    XCTAssertEqual((fa[.posixPermissions] as? NSNumber)?.intValue, 0o600)
    let da = try FileManager.default.attributesOfItem(atPath: dir)
    XCTAssertEqual((da[.posixPermissions] as? NSNumber)?.intValue, 0o700)

    XCTAssertEqual(try UnlockSwitch.toggle(path: file).state, .offByOwner)
    XCTAssertEqual(text(file), #"{"mac":"off_by_owner","v":1}"#)
    XCTAssertEqual(UnlockSwitch.read(path: file), UnlockSwitchRecord(state: .offByOwner))

    XCTAssertEqual(try UnlockSwitch.toggle(path: file).state, .on)
    XCTAssertEqual(text(file), #"{"enabledBy":"owner","mac":"on","v":1}"#)
  }

  func testSetupEnabledOnTurnsOffWithOneClick() throws {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    // What Node setup_commit writes (lib/unlock-run.js writeSwitch(dir, 'on', deviceId)).
    try Data(#"{"v":1,"mac":"on","enabledBy":"a1b2c3d4e5f6"}"#.utf8).write(to: URL(fileURLWithPath: file))
    XCTAssertEqual(try UnlockSwitch.toggle(path: file).state, .offByOwner)
  }

  func testUnreadableFileIsKeptAsideOnceBeforeTheClickReplacesIt() throws {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try Data("{broken".utf8).write(to: URL(fileURLWithPath: file))
    XCTAssertEqual(try UnlockSwitch.toggle(path: file).state, .on)
    XCTAssertEqual(text(file + ".unreadable"), "{broken")
    XCTAssertEqual(UnlockSwitch.read(path: file).state, .on)
  }

  func testRelativePathRefused() {
    XCTAssertThrowsError(try UnlockSwitch.write(.on, path: "rel/unlock-switch.json"))
  }

  func testDeviceNameFromDevicesFile() {
    let json = Data(#"{"devices":[{"id":"a1b2c3d4e5f6","deviceName":"Test iPad","keyHash":"x"}]}"#.utf8)
    XCTAssertEqual(UnlockSwitch.deviceName(id: "a1b2c3d4e5f6", devicesJSON: json), "Test iPad")
    XCTAssertNil(UnlockSwitch.deviceName(id: "zzz", devicesJSON: json))
    XCTAssertNil(UnlockSwitch.deviceName(id: "owner", devicesJSON: json))
    XCTAssertNil(UnlockSwitch.deviceName(id: nil, devicesJSON: json))
    XCTAssertNil(UnlockSwitch.deviceName(id: "a1b2c3d4e5f6", devicesJSON: Data("{".utf8)))
  }

  func testStateWordsAndDetailLines() {
    XCTAssertEqual(UnlockSwitch.menuTitle(.on), "Allow Unlock from iPad: On")
    XCTAssertEqual(UnlockSwitch.menuTitle(.offByOwner), "Allow Unlock from iPad: Off")
    XCTAssertEqual(UnlockSwitch.menuTitle(.unset), "Allow Unlock from iPad: Not Set Up")
    XCTAssertEqual(UnlockSwitch.detailLine(UnlockSwitchRecord(state: .on, enabledBy: "a1"), enabledByName: "Test iPad"), "Enabled by Test iPad")
    XCTAssertEqual(UnlockSwitch.detailLine(UnlockSwitchRecord(state: .on, enabledBy: "owner"), enabledByName: nil), "Turned on from this Mac")
    XCTAssertNil(UnlockSwitch.detailLine(UnlockSwitchRecord(state: .on, enabledBy: "a1"), enabledByName: nil))
    XCTAssertEqual(UnlockSwitch.detailLine(UnlockSwitchRecord(state: .offByOwner), enabledByName: nil), "iPads cannot unlock this Mac.")
    XCTAssertEqual(UnlockSwitch.detailLine(UnlockSwitchRecord(state: .unset), enabledByName: nil),
                   "Set up unlock in HyprMux on your iPad, or turn it on here.")
  }

  func testMenuItemSitsUnderRemoteAccessWithStateAsText() {
    let base = MenuInput(status: "Online", remoteAccessOn: true, version: "0.6.49")
    // Not read = no item (old inputs and tests unchanged).
    XCTAssertFalse(MenuModel.items(base).contains { if case .action(_, .toggleUnlockFromIPad, _) = $0 { return true }; return false })
    for (s, title, detail) in [(UnlockSwitchState.on, "Allow Unlock from iPad: On", "Enabled by Test iPad"),
                               (.offByOwner, "Allow Unlock from iPad: Off", "iPads cannot unlock this Mac."),
                               (.unset, "Allow Unlock from iPad: Not Set Up", "Set up unlock in HyprMux on your iPad, or turn it on here.")] {
      var i = base; i.unlockSwitch = s; i.unlockDetail = detail
      let m = MenuModel.items(i)
      guard let r = m.firstIndex(of: .action(MenuModel.remoteAccessTitle, .toggleRemoteAccess, checked: true)) else { return XCTFail("remote") }
      XCTAssertEqual(m[r + 1], .action(title, .toggleUnlockFromIPad, checked: s == .on))
      XCTAssertEqual(m[r + 2], .info(detail))
      XCTAssertEqual(m[r + 3], .separator)
    }
  }

  func testSettingsRowSameActionSameWords() {
    let none = SettingsModel.view(SettingsInput(remoteAccessOn: true, version: "0.6.49", home: "/Users/u", uploadDir: "/Users/u/HyprMux-Uploads",
                                                uploadDirIsDefault: true))
    XCTAssertNil(none.unlock)
    let v = SettingsModel.view(SettingsInput(remoteAccessOn: true, version: "0.6.49", home: "/Users/u", uploadDir: "/Users/u/HyprMux-Uploads",
                                             uploadDirIsDefault: true, unlockSwitch: .offByOwner,
                                             unlockDetail: "iPads cannot unlock this Mac."))
    XCTAssertEqual(v.unlock, SettingsUnlockRow(title: "Allow Unlock from iPad", on: false,
                                               stateLine: "Off. iPads cannot unlock this Mac.", action: .toggleUnlockFromIPad))
  }
}
