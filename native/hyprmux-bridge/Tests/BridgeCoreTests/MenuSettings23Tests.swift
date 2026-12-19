import XCTest
@testable import BridgeCore

/// HMX23-01 (k236): compact menu; the three folder items moved into the Settings window (General + Folders).
final class MenuSettings23Tests: XCTestCase {
  func titles(_ items: [MenuItem]) -> [String] {
    items.map {
      switch $0 {
      case .info(let t, _): return "(\(t))"
      case .action(let t, _, let c): return c ? "✓\(t)" : t
      case .prominent(let t, _): return "*\(t)"
      case .submenu(let t, _): return t + ">"
      case .separator: return "-"
      }
    }
  }

  func testMenuMatchesMockupOrder() {
    let m = MenuModel.items(MenuInput(status: "Online", signedIn: true, email: "user@example.test", plan: "pro",
                                      remoteAccessOn: true, version: "0.6.4"))
    XCTAssertEqual(titles(m), ["(HyprMux Bridge 0.6.4)", "user@example.test · Pro>", "Connect a Device…", "Devices…", "Copy Diagnostics", "-",
                               "✓Allow Remote Access", "-", "Set Up…", "Settings…", "Check for Updates…", "-", "Quit HyprMux Bridge"])
  }

  func testNoFolderItemsInMenuEvenWhenTasksFolderSet() {
    let m = MenuModel.items(MenuInput(status: "Online", version: "0.6.4", optionHeld: true, tasksFolderSet: true))
    for a in [MenuAction.chooseUploadFolder, .chooseTasksFolder, .clearTasksFolder] {
      XCTAssertFalse(m.contains { if case .action(_, a, _) = $0 { return true }; return false }, "\(a)")
    }
    XCTAssertTrue(m.contains(.action("Settings…", .openSettings)))
  }

  func testStandardShortcuts() {
    XCTAssertEqual(MenuModel.keyEquivalent(.openSettings), ",")
    XCTAssertEqual(MenuModel.keyEquivalent(.quit), "q")
    XCTAssertEqual(MenuModel.keyEquivalent(.checkUpdate), "")
  }

  func testSettingsViewDefaultUploadFolder() {
    let v = SettingsModel.view(SettingsInput(remoteAccessOn: true, version: "0.6.4", home: "/Users/x",
                                             uploadDir: "/Users/x/HyprMux-Uploads", uploadDirIsDefault: true))
    XCTAssertEqual(v.sections, ["General", "Folders"])
    XCTAssertTrue(v.remoteAccessOn)
    XCTAssertEqual(v.versionLine, "HyprMux Bridge 0.6.4")
    XCTAssertEqual(v.checkUpdates, SettingsButton(title: "Check for Updates…", action: .checkUpdate, enabled: true))
    XCTAssertNil(v.updateLine)
    XCTAssertEqual(v.folders[0].path, "~/HyprMux-Uploads")
    XCTAssertEqual(v.folders[0].buttons, [
      SettingsButton(title: "Change…", action: .change(.upload), enabled: true),
      SettingsButton(title: "Show in Finder", action: .showInFinder(.upload), enabled: true),
      SettingsButton(title: "Clear", action: .clear(.upload), enabled: false),
    ])
    XCTAssertEqual(v.folders[1].path, "Not set")
    XCTAssertEqual(v.folders[1].buttons.map(\.enabled), [true, false, false])
  }

  func testSettingsViewCustomFoldersAndUpdating() {
    let v = SettingsModel.view(SettingsInput(remoteAccessOn: false, version: "0.6.4", home: "/Users/x", uploadDir: "/Volumes/Data/drop",
                                             uploadDirIsDefault: false, tasksDir: "/Users/x/work/tasks",
                                             updateLine: "Installing version 9.9.9…", updating: true))
    XCTAssertEqual(v.folders[0].path, "/Volumes/Data/drop")
    XCTAssertEqual(v.folders[0].buttons.map(\.enabled), [true, true, true])
    XCTAssertEqual(v.folders[1].path, "~/work/tasks")
    XCTAssertEqual(v.folders[1].buttons.map(\.enabled), [true, true, true])
    XCTAssertFalse(v.checkUpdates.enabled)
    XCTAssertEqual(v.updateLine, "Installing version 9.9.9…")
  }

  func testDisplayPath() {
    XCTAssertEqual(SettingsModel.display("/Users/x", home: "/Users/x"), "~")
    XCTAssertEqual(SettingsModel.display("/Users/xy/a", home: "/Users/x"), "/Users/xy/a")
  }

  func testClearUploadDirDropsLineAndFallsBackToDefault() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("b23-\(UUID().uuidString)").path
    let state = BridgeState(paths: BridgePaths(home: root))
    try state.ensure()
    try state.setUploadDir(root + "/custom")
    XCTAssertTrue(state.uploadDirIsSet)
    try state.clearUploadDir()
    XCTAssertFalse(state.uploadDirIsSet)
    XCTAssertEqual(state.uploadDir(), root + "/HyprMux-Uploads")
  }
}
