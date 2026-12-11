import Foundation

/// p56 S4e: one Connect a Device attempt, decided here so a fake can drive it. The menu app's own tunnel ensure can
/// come back unreachable (hub busy right after sign-in) while core retries by itself and gets ready a little later.
/// On unreachable the window follows core's ensure (a bumped ensure generation with this Mac's tunnel token and
/// last-tunnel on disk, the same proof PhoneAccess's "joined" path uses) and goes on to pairing as soon as it is
/// ready, with no click. Any other failure, or no ready tunnel within the follow window, is a real failure (Try Again).
/// Starts no ensure of its own while following, and leaves the 4 s / 10 s ensure limits alone.
public protocol ConnectFlowEnv: AnyObject {
  /// Remote Access is on, this Mac holds its own tunnel token and PUBLIC_URL is the ensured host: skip the ensure.
  var publishedHost: String? { get }
  var tunnelUsable: Bool { get }
  /// The menu app's own ensure (Session.setPhoneAccess(true)); signInRequired when there is no session.
  func ensure() -> TunnelState?
  func ensureGeneration() -> Int
  /// The host core's last ready ensure left (own tunnel token + last-tunnel.json), nil otherwise.
  func ensuredHost() -> String?
  /// false once the person started another attempt or closed the window.
  func stillWanted() -> Bool
  /// The window line while following core.
  func showWaiting(_ status: String)
  func waitUntilUp(host: String?)
  func startPairing() -> PairingStart
  func wait(_ seconds: TimeInterval)
}

public enum ConnectFlow {
  public static let followingText = "Couldn't reach hub. Retrying…"

  /// The result the window shows: a pairing result (QR on .link) or nil with the failure text.
  public static func run(_ env: ConnectFlowEnv, followSeconds: TimeInterval = BridgeLimits.connectFollowSeconds,
                         every: TimeInterval = BridgeLimits.connectFollowIntervalSeconds) -> (PairingStart?, String) {
    var host = env.publishedHost
    if !env.tunnelUsable {
      let gen = env.ensureGeneration()
      let t = env.ensure()
      switch t {
      case .ready(_, let h)?: host = h
      case .unreachable?:
        env.showWaiting(followingText)
        guard let h = follow(env, since: gen, seconds: followSeconds, every: every) else {
          return (nil, failureText(t))
        }
        host = h
      default: return (nil, failureText(t))
      }
    }
    env.waitUntilUp(host: host)
    let result = env.startPairing()
    return (result, result.text)
  }

  static func follow(_ env: ConnectFlowEnv, since gen: Int, seconds: TimeInterval, every: TimeInterval) -> String? {
    var waited: TimeInterval = 0
    while true {
      if env.ensureGeneration() != gen, let h = env.ensuredHost() { return h }
      guard waited < seconds, env.stillWanted() else { return nil }
      env.wait(every)
      waited += every
    }
  }

  public static func failureText(_ t: TunnelState?) -> String {
    switch t {
    case .signInRequired?: return "Sign in to connect a device."
    case .limit?: return "Free plan: 1 machine. Upgrade to connect this Mac."
    case .fairUse?: return TunnelState.fairUseText
    case .unreachable?: return TunnelState.unreachableText
    default: return "Couldn't turn on Remote Access."
    }
  }
}
