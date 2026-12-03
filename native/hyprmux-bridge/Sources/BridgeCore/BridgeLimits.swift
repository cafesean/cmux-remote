import Foundation

/// HMX21-05: the self-heal retry limits in one place (one LIMITS.md row each). Every retry runs on the core loop
/// pass (CheckoutPoller.interval); none of these starts a loop of its own.
public enum BridgeLimits {
  /// Seconds between core-pass re-registers of the required agents while the last register / reregister failed.
  public static let healRetrySeconds: TimeInterval = 30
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

  // HMX23-02 (k195): Check for Updates + Install.
  /// The published update feed (latest.json: version, url, sha256), served by the provision Worker.
  public static let updateFeedURL = URL(string: "https://hyprmux.com/bridge/latest.json")!
  /// Seconds before a feed read counts as failed ("Couldn't check for updates").
  public static let updateFeedTimeoutSeconds: TimeInterval = 10
  /// Seconds before the signed DMG download counts as failed (nothing is installed).
  public static let updateDownloadTimeoutSeconds: TimeInterval = 300
  /// Seconds hdiutil may take to attach the downloaded DMG.
  public static let updateMountTimeoutSeconds: TimeInterval = 60
  /// Seconds the relaunch helper waits for this process to quit before opening the new bundle.
  public static let updateRelaunchDelaySeconds: TimeInterval = 1
}
