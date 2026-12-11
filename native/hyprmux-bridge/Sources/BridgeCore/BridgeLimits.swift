import Foundation

/// HMX21-05: the self-heal retry limits in one place (one LIMITS.md row each). Every retry runs on the core loop
/// pass (CheckoutPoller.interval); none of these starts a loop of its own.
public enum BridgeLimits {
  /// Seconds between core-pass re-registers of the required agents while the last register / reregister failed.
  public static let healRetrySeconds: TimeInterval = 30
  /// B30-01: consecutive failed core-pass heals after which core hands over to the installed bundle (`--reconcile`)
  /// instead of another unregister/register from itself (a core on a deleted bundle can never register).
  public static let healMaxFailures = 3
  /// Seconds between core-pass OIDC discovery attempts while the token endpoint is unknown (offline boot).
  public static let discoverRetrySeconds: TimeInterval = 60
  /// Seconds between core-pass session builds while the install key cannot be read from the Keychain.
  public static let sessionRetrySeconds: TimeInterval = 30
  /// Failed session builds after which core exits (1) so launchd relaunches it (KeepAlive).
  public static let sessionMaxFailures = 20
  /// A sign-in browser cancel this soon after the window opened counts as a lost first open (cold browser launch).
  public static let signInQuickCancelSeconds: TimeInterval = 10
  /// Automatic re-opens of the sign-in browser step after a quick cancel.
  public static let signInBrowserRetries = 1
  /// p56 S2d: longest an agent restart waits, after unregister, for SMAppService to stop reading .enabled before it
  /// registers again (launchd removes the job asynchronously; a register while still .enabled starts nothing).
  public static let agentUnregisterWaitSeconds: TimeInterval = 5
  /// Seconds between status reads during that wait.
  public static let agentUnregisterPollSeconds: TimeInterval = 0.1
  /// p56 S2c: seconds between core-pass cmux socket-access checks (CmuxAccessHeal): cmux installed after setup
  /// closed, or a mode reset to cmuxOnly, is fixed without the setup window.
  public static let cmuxAccessRetrySeconds: TimeInterval = 60

  // HMX23-02 (k195): Check for Updates + Install.
  /// The published update feed (latest.json: version, url, sha256), served by the provision Worker.
  public static let updateFeedURL = URL(string: "https://hyprmux.com/bridge/latest.json")!
  /// Seconds before a feed read counts as failed ("Couldn't check for updates").
  public static let updateFeedTimeoutSeconds: TimeInterval = 10
  /// Seconds before the signed DMG download counts as failed (nothing is installed).
  public static let updateDownloadTimeoutSeconds: TimeInterval = 300
  /// Seconds hdiutil may take to attach the downloaded DMG.
  public static let updateMountTimeoutSeconds: TimeInterval = 60
  /// Seconds one lsregister run (-dump, -u, -f) may take before it is abandoned (HMX23-05; logged, never fatal).
  public static let lsregisterTimeoutSeconds: TimeInterval = 60

  // HMX23-04: the Bridge installs updates by itself (AutoUpdater + AutoUpdateScheduler).
  /// Seconds after Bridge launch before the first automatic update check (agents and the tunnel settle first).
  public static let autoUpdateSettleSeconds: TimeInterval = 120
  /// Seconds between automatic update checks while the Bridge runs (also the retry after a failed check,
  /// a failed install or a deferral for a live Remote Desktop session).
  public static let autoUpdateIntervalSeconds: TimeInterval = 6 * 60 * 60
  /// Consecutive failed installs of the SAME feed version after which checks back off to the longer interval.
  public static let autoUpdateMaxFailures = 3
  /// Seconds between automatic update checks once autoUpdateMaxFailures fired for the current feed version.
  public static let autoUpdateBackoffSeconds: TimeInterval = 24 * 60 * 60
  /// Seconds after a wake from sleep before the wake-triggered update check (network comes back first).
  public static let autoUpdateWakeDelaySeconds: TimeInterval = 60

  // P48-S11 (HMX-200): the core pass pushes serverId + followTokenHash to the hub with one ensure (FollowPush.swift).
  /// Seconds after the first core pass (launch-ready) before the first follow-identity push, and the wait after
  /// the first failed push; each further failure doubles it.
  public static let followPushBackoffSeconds: TimeInterval = 120
  /// Longest wait between failed follow-identity pushes (the doubling stops here).
  public static let followPushBackoffMaxSeconds: TimeInterval = 60 * 60

  // p56 S2: the Bridge detects cmux and offers Get cmux (CmuxProbe.swift). The Bridge never downloads cmux.
  /// cmux's CFBundleIdentifier (read from /Applications/cmux.app/Contents/Info.plist).
  public static let cmuxBundleID = "com.cmuxterm.app"
  /// cmux's official download page, opened by Get cmux in the person's browser.
  public static let cmuxDownloadURL = URL(string: "https://cmux.com")!

  // p56 S2b: the Bridge gives itself cmux socket access on a fresh Mac (CmuxAccess.swift).
  /// cmux's global settings file, relative to the home folder (cmux accepts comments and trailing commas).
  public static let cmuxConfigRelativePath = ".config/cmux/cmux.json"
  /// The bundled cmux CLI (never Contents/MacOS/cmux, which is the GUI executable).
  public static let cmuxCLIPath = "/Applications/cmux.app/Contents/Resources/bin/cmux"
  /// cmux's defaults domain; the Settings window keeps socketControlMode there.
  public static let cmuxDefaultsDomain = "com.cmuxterm.app"
  /// The object and key in cmux.json that pick who may use the cmux socket.
  public static let cmuxAutomationObjectKey = "automation"
  public static let cmuxSocketModeKey = "socketControlMode"
  /// The mode that lets the Bridge's LaunchAgent (a process cmux did not start) use the socket.
  public static let cmuxAutomationMode = "automation"
  /// Modes the Bridge may replace with automation. A missing mode means cmux's default (cmuxOnly).
  public static let cmuxReplaceableModes: Set<String> = ["cmuxOnly", "off"]
  /// Longest wait for `cmux reload-config`.
  public static let cmuxReloadTimeoutSeconds: TimeInterval = 10

  // p56 S4e: Connect a Device follows core's tunnel ensure after its own came back unreachable (ConnectFlow).
  // This one is a wait in the connect attempt (off the main thread), not a core-pass retry; it starts no ensure.
  /// Longest the window follows core's ensure before "Couldn't reach hub" stands with Try Again.
  public static let connectFollowSeconds: TimeInterval = 120
  /// Seconds between re-reads of core's ensure result while following.
  public static let connectFollowIntervalSeconds: TimeInterval = 2
}
