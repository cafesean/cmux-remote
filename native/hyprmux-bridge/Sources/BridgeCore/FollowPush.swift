import Foundation
import CryptoKit

/// P48-S11 (HMX-200): the `follow-pushed` marker in the state dir: sha256 hex of "serverId\nfollowTokenHash" the hub
/// last took in a ready ensure (0600, write-then-rename). A failed or garbled read is unknown: the core pass pushes
/// again (ensure is an idempotent refresh), never crashes.
public struct FollowPushMarker: Sendable {
  public let paths: BridgePaths
  public init(paths: BridgePaths) { self.paths = paths }

  public var path: String { paths.stateDir + "/follow-pushed" }

  public static func digest(serverId: String, tokenHash: String) -> String {
    SHA256.hash(data: Data((serverId + "\n" + tokenHash).utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// The stored digest, or nil (absent, unreadable or not 64 hex = unknown).
  public func read() -> String? {
    guard let s = FollowIdentity.readTrimmed(path), FollowIdentity.matches(s, "^[0-9a-f]{64}$") else { return nil }
    return s
  }

  @discardableResult
  public func write(_ digest: String) -> Bool {
    do { try BridgeState.mkdirPrivate(paths.stateDir); try BridgeState.writePrivate(path, digest + "\n"); return true } catch { return false }
  }
}

extension BridgeState {
  /// true while another ensure holds ensure.lock (menu or core process); a non-blocking probe, released at once.
  func ensureInFlight() -> Bool {
    let fd = open(paths.ensureLockPath, O_RDWR | O_CREAT, 0o600)
    guard fd >= 0 else { return false }
    defer { close(fd) }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { return errno == EWOULDBLOCK }
    flock(fd, LOCK_UN)
    return false
  }
}

extension BridgeSession {
  /// P48-S11: a Mac whose hub tunnel predates 0.6.6, or whose launch ensure timed out, never told the hub its serverId
  /// and followTokenHash. On a core pass, with Phone access on and signed in, when both read and differ from the
  /// follow-pushed marker, run one ensure through the PhoneAccess.turnOn path. Ready writes the marker; anything else
  /// waits BridgeLimits.followPushBackoffSeconds, doubling per failure up to followPushBackoffMaxSeconds. The first
  /// push waits the same base after the first core pass (boot load settles). A rotation changes the hash, so the push
  /// runs again by itself. Skipped while another ensure holds ensure.lock and while this process sends {port} only
  /// (hub 400: the fields cannot land until the next launch).
  public func pushFollowIdentityIfNeeded(port: Int) {
    let now = clock.now()
    guard let notBefore = followPushNotBefore else {
      followPushNotBefore = now + BridgeLimits.followPushBackoffSeconds
      return
    }
    guard now >= notBefore, state.phoneAccessOn, bearer != nil, !ensureBodyMode.isPortOnly else { return }
    let f = FollowIdentity(paths: state.paths)
    guard let sid = f.serverId(), let hash = f.tokenHash() else { return }
    let marker = FollowPushMarker(paths: state.paths)
    let digest = FollowPushMarker.digest(serverId: sid, tokenHash: hash)
    guard followPushedDigest != digest, marker.read() != digest, !state.ensureInFlight() else { return }
    let s = setPhoneAccess(true, port: port)
    let logs = state.paths.logsDir
    if case .ready = s {
      // A 409 rotation inside the ensure changed the hash: store what the hub now holds.
      let pushed = f.tokenHash().map { FollowPushMarker.digest(serverId: sid, tokenHash: $0) } ?? digest
      let ok = marker.write(pushed)
      followPushedDigest = pushed
      followPushFailures = 0
      CoreLog.append("follow-push", [("result", "ready"), ("marker", ok ? "written" : "failed")], logsDir: logs)
      return
    }
    followPushFailures += 1
    let wait = min(BridgeLimits.followPushBackoffSeconds * pow(2, Double(min(followPushFailures - 1, 30))),
                   BridgeLimits.followPushBackoffMaxSeconds)
    followPushNotBefore = clock.now() + wait
    CoreLog.append("follow-push", [("result", s.map(PhoneAccess.code) ?? "none"), ("retry_s", String(Int(wait)))], logsDir: logs)
  }
}
