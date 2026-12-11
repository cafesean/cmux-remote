import Foundation
#if canImport(Security)
import Security
#endif

/// p56 D3a (restart promise): once per login the menu app opens cmux in the background when it is installed and the
/// Bridge cannot reach it, so a restart needs no click for the terminal path. cmux is opened through NSWorkspace
/// (activates = false) by the already-running menu app, never through a second launchd job for cmux.
public protocol CmuxLoginEnv {
  /// Settings › General "Open cmux at login" (default on).
  var toggleOn: Bool { get }
  /// Names this login session (boot + security session); a new login gives a new key.
  func loginKey() -> String
  func lastKey() -> String?
  func saveKey(_ key: String)
  func installed() -> Bool
  /// Waits for the local server's /healthz (true = it answered 200).
  func serverUp() -> Bool
  /// GET /api/cmux/tree status; nil = the server did not answer.
  func treeStatus() -> Int?
  /// NSWorkspace openApplication with activates = false.
  func openInBackground()
  func wait(_ seconds: TimeInterval)
}

public enum CmuxLoginOutcome: Equatable, Sendable {
  case off, alreadyThisLogin, notInstalled, serverDown, ready
  case opened(readyAfter: Bool)

  public var logValue: String {
    switch self {
    case .off: return "off"
    case .alreadyThisLogin: return "already_this_login"
    case .notInstalled: return "not_installed"
    case .serverDown: return "server_down"
    case .ready: return "ready"
    case .opened(let r): return r ? "opened_ready" : "opened_not_ready"
    }
  }
}

public enum CmuxLoginOpen {
  public static let toggleTitle = "Open cmux at login"
  /// Re-check after opening cmux (specs D3a).
  public static let recheckSeconds: TimeInterval = 10

  /// Runs off the main thread. The login key is saved before any other step, so it runs once per login whatever
  /// the result; never when the toggle is off or cmux is not installed.
  @discardableResult
  public static func run(_ env: CmuxLoginEnv) -> CmuxLoginOutcome {
    guard env.toggleOn else { return .off }
    let key = env.loginKey()
    guard env.lastKey() != key else { return .alreadyThisLogin }
    env.saveKey(key)
    guard env.installed() else { return .notInstalled }
    guard env.serverUp() else { return .serverDown }
    if env.treeStatus() == 200 { return .ready }
    env.openInBackground()
    env.wait(recheckSeconds)
    return .opened(readyAfter: env.treeStatus() == 200)
  }

  /// Boot time + the security (audit) session id: stable for one login, new after logout/login or a restart.
  public static func liveLoginKey() -> String {
    var tv = timeval()
    var size = MemoryLayout<timeval>.size
    var mib: [Int32] = [CTL_KERN, KERN_BOOTTIME]
    let boot = sysctl(&mib, 2, &tv, &size, nil, 0) == 0 ? String(tv.tv_sec) : "0"
    var sid: SecuritySessionId = 0
    #if canImport(Security)
    var attrs = SessionAttributeBits()
    _ = SessionGetInfo(callerSecuritySession, &sid, &attrs)
    #endif
    return "\(boot)-\(sid)"
  }
}

/// p56 S4: what the menu app does about setup at launch. First run no longer asks for TCC grants here
/// (runPermissionSetup(.firstRun) is gone); the setup checklist asks instead.
public protocol LaunchSetupEnv: AnyObject {
  func checkPermissions()
  func runPermissionSetup(_ trigger: PermissionSetupTrigger)
  var setupDone: Bool { get }
  func markSetupDone()
  func alreadyInUse() -> Bool
  func scheduleSetupWindow()
}

public enum LaunchSetup {
  public static func run(_ env: LaunchSetupEnv) {
    env.checkPermissions()
    if !env.setupDone, env.alreadyInUse() { env.markSetupDone() }
    if SetupChecklist.autoShow(setupDone: env.setupDone) { env.scheduleSetupWindow() }
  }

  /// p56 S4d: right after a sign-in completes. The setup checklist owns the permission asks, so a sign-in never fires
  /// TCC prompts (runPermissionSetup(.signIn) is gone from this path): setup not done shows the checklist at its next
  /// open row (Connect a Device last); setup done does nothing new.
  public static func afterSignIn(_ env: LaunchSetupEnv) {
    if !env.setupDone { env.scheduleSetupWindow() }
  }
}

/// p56 S4: the bridge settles its capture truth once (lib/mac-screen.js `lastCapture`: probed only while null, and a
/// known denial never captures again, D253). After deny-then-grant it would keep answering canCapture false, so the
/// Screen Recording row never ticks. The menu app re-reads its own preflight every poll; when the grant is now on and
/// the bridge still says denied, the server + bridge restart once, and the fresh bridge re-probes. The row still ticks
/// only on the bridge's truth (D5b).
public struct ScreenGrantRecheck: Sendable {
  private var fired = false
  public init() {}

  /// true = restart the capturing agents now.
  public mutating func observe(localPreflight: Bool, bridge: BridgeScreenTruth?) -> Bool {
    if bridge?.capture == .granted { fired = false; return false }
    guard localPreflight, bridge?.capture == .denied, !fired else { return false }
    fired = true
    return true
  }
}
