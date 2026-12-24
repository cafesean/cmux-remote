import Foundation

/// k236: the Bridge Settings window as data (sections General + Folders). main.swift only renders it.
/// Every action the old menu folder items had stays reachable here: Change… (choose), Clear (tasks folder off),
/// plus Show in Finder and Clear for the upload folder (back to the default folder).
public enum SettingsFolder: Equatable, Sendable { case upload, tasks }

public enum SettingsAction: Equatable, Sendable {
  case toggleRemoteAccess, checkUpdate, toggleAutoInstall, toggleOpenCmuxAtLogin
  /// p58 U6: the same switch as the menu's "Allow Unlock from iPad".
  case toggleUnlockFromIPad
  case change(SettingsFolder), showInFinder(SettingsFolder), clear(SettingsFolder)
}

public struct SettingsButton: Equatable, Sendable {
  public let title: String
  public let action: SettingsAction
  public let enabled: Bool
}

public struct SettingsFolderRow: Equatable, Sendable {
  public let folder: SettingsFolder
  public let title: String
  /// The path shown (home folder as ~), or "Not set".
  public let path: String
  public let hint: String
  public let buttons: [SettingsButton]
}

public struct SettingsInput: Equatable, Sendable {
  public var remoteAccessOn: Bool
  public var version: String
  public var home: String
  public var uploadDir: String
  /// True while no UPLOAD_DIR line is set (the Bridge default folder is in use).
  public var uploadDirIsDefault: Bool
  public var tasksDir: String?
  /// The last update check / install result line; nil = not checked yet.
  public var updateLine: String?
  /// An update install is running: Check for Updates… is disabled until it ends.
  public var updating: Bool
  /// HMX23-04: "Install updates automatically" (default ON).
  public var autoInstallOn: Bool
  /// p56 D3a: "Open cmux at login" (default ON).
  public var openCmuxAtLoginOn: Bool
  /// p58 U6: the Mac unlock switch; nil = not read (no row).
  public var unlockSwitch: UnlockSwitchState?
  public var unlockDetail: String?

  public init(remoteAccessOn: Bool, version: String, home: String, uploadDir: String, uploadDirIsDefault: Bool,
              tasksDir: String? = nil, updateLine: String? = nil, updating: Bool = false, autoInstallOn: Bool = true,
              openCmuxAtLoginOn: Bool = true, unlockSwitch: UnlockSwitchState? = nil, unlockDetail: String? = nil) {
    self.unlockSwitch = unlockSwitch; self.unlockDetail = unlockDetail
    self.autoInstallOn = autoInstallOn
    self.openCmuxAtLoginOn = openCmuxAtLoginOn
    self.remoteAccessOn = remoteAccessOn; self.version = version; self.home = home; self.uploadDir = uploadDir
    self.uploadDirIsDefault = uploadDirIsDefault; self.tasksDir = tasksDir; self.updateLine = updateLine; self.updating = updating
  }
}

public struct SettingsView: Equatable, Sendable {
  public let sections: [String]
  public let remoteAccessTitle: String
  public let remoteAccessOn: Bool
  public let checkUpdates: SettingsButton
  public let autoInstallTitle: String
  public let autoInstallOn: Bool
  public let openCmuxAtLoginTitle: String
  public let openCmuxAtLoginOn: Bool
  public let versionLine: String
  public let updateLine: String?
  public let folders: [SettingsFolderRow]
  /// p58 U6: checkbox "Allow Unlock from iPad" plus its state as text ("Allow Unlock from iPad: On" + detail); nil = no row.
  public let unlock: SettingsUnlockRow?
}

public struct SettingsUnlockRow: Equatable, Sendable {
  public let title: String
  public let on: Bool
  /// The state as text, same words as the menu item ("On" / "Off" / "Not Set Up"), plus the detail line.
  public let stateLine: String
  public let action: SettingsAction
}

public enum SettingsModel {
  public static let windowTitle = "HyprMux Bridge Settings"
  public static let sections = ["General", "Folders"]
  public static let notSet = "Not set"
  public static let autoInstallTitle = "Install updates automatically"
  public static let uploadHint = "Where files you drop from your phone are saved."
  public static let tasksHint = "Optional. Lets the app show each session's task. Clear turns it off."

  /// "/Users/x/HyprMux-Uploads" -> "~/HyprMux-Uploads" (display only).
  public static func display(_ path: String, home: String) -> String {
    guard !home.isEmpty else { return path }
    if path == home { return "~" }
    let h = home.hasSuffix("/") ? home : home + "/"
    return path.hasPrefix(h) ? "~/" + path.dropFirst(h.count) : path
  }

  public static func view(_ i: SettingsInput) -> SettingsView {
    let upload = SettingsFolderRow(folder: .upload, title: "Upload folder", path: display(i.uploadDir, home: i.home),
                                   hint: uploadHint, buttons: [
                                     SettingsButton(title: "Change…", action: .change(.upload), enabled: true),
                                     SettingsButton(title: "Show in Finder", action: .showInFinder(.upload), enabled: true),
                                     SettingsButton(title: "Clear", action: .clear(.upload), enabled: !i.uploadDirIsDefault),
                                   ])
    let set = i.tasksDir != nil
    let tasks = SettingsFolderRow(folder: .tasks, title: "Session tasks folder",
                                  path: i.tasksDir.map { display($0, home: i.home) } ?? notSet, hint: tasksHint, buttons: [
                                    SettingsButton(title: "Change…", action: .change(.tasks), enabled: true),
                                    SettingsButton(title: "Show in Finder", action: .showInFinder(.tasks), enabled: set),
                                    SettingsButton(title: "Clear", action: .clear(.tasks), enabled: set),
                                  ])
    return SettingsView(sections: sections, remoteAccessTitle: MenuModel.remoteAccessTitle, remoteAccessOn: i.remoteAccessOn,
                        checkUpdates: SettingsButton(title: MenuModel.checkUpdatesTitle, action: .checkUpdate, enabled: !i.updating),
                        autoInstallTitle: autoInstallTitle, autoInstallOn: i.autoInstallOn,
                        openCmuxAtLoginTitle: CmuxLoginOpen.toggleTitle, openCmuxAtLoginOn: i.openCmuxAtLoginOn,
                        versionLine: "HyprMux Bridge \(i.version)", updateLine: i.updateLine, folders: [upload, tasks],
                        unlock: i.unlockSwitch.map { u in
                          SettingsUnlockRow(title: UnlockSwitch.title, on: u == .on,
                                            stateLine: UnlockSwitch.stateWord(u) + (i.unlockDetail.map { ". " + $0 } ?? ""),
                                            action: .toggleUnlockFromIPad)
                        })
  }
}
