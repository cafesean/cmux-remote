import Foundation

/// The menu bar menu as data: BridgeState-derived input -> items. main.swift only renders it.
public enum MenuAction: Equatable, Sendable {
  case signIn, connectDevice, devices, toggleRemoteAccess, upgrade, managePlan, signOut, quit, openNotice
  case restart, openLogs, stopBridge, checkUpdate
  case allowScreenRecording, allowAccessibility
  case chooseUploadFolder
  case chooseTasksFolder, clearTasksFolder   // p45 S7 (D11)
  /// k236: the folder settings live in the Settings window (SettingsModel), not in the menu.
  case openSettings
  /// p56 S3: System Settings > Login Items (the menu app or an agent waits for approval).
  case openLoginItems
  /// p56 S4: reopen the setup checklist window.
  case openSetup
  /// p57 H6: the Setup Problems window (lines + Install / Show Steps) and the redacted diagnostics.
  case openSetupProblems, copyDiagnostics
  /// p58 U6: "Allow Unlock from iPad" (UnlockSwitch: unset -> on, on -> off_by_owner, off_by_owner -> on).
  case toggleUnlockFromIPad
  /// p64 PF8: "Allow Password Fill from iPhone and iPad" (FillSwitch, default off; only this click turns it on).
  case toggleFillFromDevices
}

public indirect enum MenuItem: Equatable, Sendable {
  /// Disabled line; tooltip optional.
  case info(String, tooltip: String? = nil)
  case action(String, MenuAction, checked: Bool = false)
  /// An action drawn to stand out (bold, accent color, symbol): Upgrade to Pro.
  case prominent(String, MenuAction)
  case submenu(String, [MenuItem])
  case separator
}

public struct MenuInput: Equatable, Sendable {
  /// Online / Starting / Needs approval / Stopped (MenuController.poll).
  public var status: String
  /// The ensured remote hostname (last-tunnel.json), for the status tooltip.
  public var hostname: String?
  public var signInVisible: Bool
  public var signedIn: Bool
  public var email: String?
  /// nil = not read yet (no Upgrade offered until the plan is known).
  public var plan: String?
  /// The hub gave a plan management link (entitlement manageUrl).
  public var canManagePlan: Bool
  /// A problem worth a line: legacy guard, sign-in failure, tunnel limit/unreachable, pending delete.
  public var problems: [String]
  /// The core's update/notice line (MenuNotice); nil = no real notice.
  public var notice: String?
  public var noticeOpens: Bool
  public var remoteAccessOn: Bool
  public var version: String
  /// Option held while the menu opened: show the Troubleshooting section.
  public var optionHeld: Bool
  /// Remote Desktop grants, re-read on menu open; nil = not read (no permission block).
  public var permissions: PermissionStatus?
  /// p45 S7: a session tasks folder is set (shows "Clear Session Tasks Folder").
  public var tasksFolderSet: Bool
  /// p56 S3: the start-at-login step; nil = not read (no line).
  public var startAtLogin: StartAtLoginStep?
  /// p57 H6: count of health checks not ok (GET /api/health); 0 = no item.
  public var setupProblems: Int
  /// p58 U6: the Mac unlock switch (unlock-switch.json); nil = not read (no item).
  public var unlockSwitch: UnlockSwitchState?
  /// p58 U6: the line under the switch (UnlockSwitch.detailLine); nil = none.
  public var unlockDetail: String?
  /// p64 PF8: the Mac fill switch (fill-switch.json); nil = not read (no item).
  public var fillSwitch: FillSwitchState?

  public init(status: String, hostname: String? = nil, signInVisible: Bool = true, signedIn: Bool = false, email: String? = nil,
              plan: String? = nil, canManagePlan: Bool = false, problems: [String] = [], notice: String? = nil,
              noticeOpens: Bool = false, remoteAccessOn: Bool = false, version: String, optionHeld: Bool = false,
              permissions: PermissionStatus? = nil, tasksFolderSet: Bool = false,
              startAtLogin: StartAtLoginStep? = nil, setupProblems: Int = 0,
              unlockSwitch: UnlockSwitchState? = nil, unlockDetail: String? = nil, fillSwitch: FillSwitchState? = nil) {
    self.status = status; self.hostname = hostname; self.signInVisible = signInVisible; self.signedIn = signedIn
    self.email = email; self.plan = plan; self.canManagePlan = canManagePlan; self.problems = problems; self.notice = notice
    self.noticeOpens = noticeOpens; self.remoteAccessOn = remoteAccessOn; self.version = version; self.optionHeld = optionHeld
    self.permissions = permissions; self.tasksFolderSet = tasksFolderSet; self.startAtLogin = startAtLogin
    self.setupProblems = setupProblems; self.unlockSwitch = unlockSwitch; self.unlockDetail = unlockDetail
    self.fillSwitch = fillSwitch
  }
}

public enum MenuModel {
  public static let connectTitle = "Connect a Device…"
  public static let remoteAccessTitle = "Allow Remote Access"
  public static let upgradeTitle = "Upgrade to Pro…"
  public static let tasksFolderTitle = "Session Tasks Folder…"
  public static let clearTasksFolderTitle = "Clear Session Tasks Folder"
  public static let upgradeSymbol = "arrow.up.circle.fill"
  public static let settingsTitle = "Settings…"
  public static let checkUpdatesTitle = "Check for Updates…"

  /// Standard macOS shortcuts (HIG): ⌘, opens Settings, ⌘Q quits. Empty = no shortcut.
  public static func keyEquivalent(_ a: MenuAction) -> String {
    switch a {
    case .openSettings: return ","
    case .quit: return "q"
    default: return ""
    }
  }

  /// "Stopped" reads as Offline; every other status word is shown as is.
  public static func statusWord(_ status: String) -> String { status == "Stopped" ? "Offline" : status }

  /// p57 H6 (mockups/health-lines.html): the first line names the app and its version; the status stays in the
  /// status item tooltip and the dimmed logo.
  public static func statusLine(_ i: MenuInput) -> String { "HyprMux Bridge \(i.version)" }

  /// Signed-in account line: the email, never the raw subject.
  public static func accountLine(email: String?, plan: String?) -> String {
    let who = email ?? "Signed in"
    guard let p = plan, !p.isEmpty else { return who }
    return "\(who) · \(p.prefix(1).uppercased() + p.dropFirst())"
  }

  public static func items(_ i: MenuInput) -> [MenuItem] {
    var out: [MenuItem] = [.info(statusLine(i), tooltip: i.hostname ?? (i.remoteAccessOn ? nil : "Remote access is off"))]
    if let t = SetupProblems.menuTitle(count: i.setupProblems) { out += [.separator, .action(t, .openSetupProblems), .separator] }
    let loginItems = StartAtLogin.menuItems(i.startAtLogin)
    if !loginItems.isEmpty { out += loginItems + [.separator] }
    if let p = i.permissions, !p.allGranted { out += RemoteDesktopPermissions.menuItems(p) + [.separator] }
    let signedIn = i.signInVisible && i.signedIn
    if i.signInVisible {
      if signedIn {
        var account: [MenuItem] = []
        if i.canManagePlan { account.append(.action("Manage Plan…", .managePlan)) }
        account.append(.action("Sign Out", .signOut))
        out.append(.submenu(accountLine(email: i.email, plan: i.plan), account))
        if let p = i.plan, p != "pro" { out.append(.prominent(upgradeTitle, .upgrade)) }
      } else {
        out.append(.action("Sign In…", .signIn))
      }
    }
    for p in i.problems { out.append(.info(p)) }
    if let n = i.notice { out.append(i.noticeOpens ? .action(n, .openNotice) : .info(n)) }
    out.append(.action(connectTitle, .connectDevice))
    if signedIn { out.append(.action("Devices…", .devices)) }
    out.append(.action(SetupProblems.copyTitle, .copyDiagnostics))
    out.append(.separator)
    out.append(.action(remoteAccessTitle, .toggleRemoteAccess, checked: i.remoteAccessOn))
    // p58 U6: the state is in the title as text ("On" / "Off" / "Not Set Up"); one click moves it (UnlockSwitch.next).
    if let u = i.unlockSwitch {
      out.append(.action(UnlockSwitch.menuTitle(u), .toggleUnlockFromIPad, checked: u == .on))
      if let d = i.unlockDetail { out.append(.info(d)) }
    }
    // p64 PF8: next to the unlock item; state as text, unset reads "Off", no detail line.
    if let f = i.fillSwitch { out.append(.action(FillSwitch.menuTitle(f), .toggleFillFromDevices, checked: f == .on)) }
    out.append(.separator)
    // k236: one Settings window holds the folders (Upload, Session Tasks) instead of three menu items.
    out.append(.action(SetupChecklist.menuTitle, .openSetup))
    out.append(.action(settingsTitle, .openSettings))
    // k195 (2026-11-26): "Doesn't the bridge need check for updates?" — always in the menu, not only with Option held.
    out.append(.action(checkUpdatesTitle, .checkUpdate))
    out.append(.separator)
    if i.optionHeld {
      out += [.info("Troubleshooting"), .action("Restart", .restart), .action("Open Logs", .openLogs),
              .action("Stop Bridge", .stopBridge), .info("Version \(i.version)"), .separator]
    }
    out.append(.action("Quit HyprMux Bridge", .quit))
    return out
  }
}
