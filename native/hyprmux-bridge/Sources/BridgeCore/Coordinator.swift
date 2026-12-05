import Foundation

/// Registers the Bridge agents (the required set); a failing agent never takes the others down (HMX21-05).
public final class AgentCoordinator {
  public enum Phase: Equatable {
    case waitingForLegacy([String])
    case registered([BridgeAgent])
    case failed(String)
  }

  let agents: AgentService
  let legacy: LegacyGuard
  let state: BridgeState

  public init(agents: AgentService, legacy: LegacyGuard, state: BridgeState) {
    self.agents = agents
    self.legacy = legacy
    self.state = state
  }

  public var wantsTunnel: Bool { state.phoneAccessOn && state.hasOwnTunnelToken() }
  public var required: [BridgeAgent] { BridgeAgent.required(tunnel: wantsTunnel) }

  /// One poll (every LegacyGuard.pollInterval while waiting).
  @discardableResult
  public func tick() -> Phase {
    let loaded = legacy.loadedLabels()
    if !loaded.isEmpty {
      unregisterAll()
      return .waitingForLegacy(loaded)
    }
    return registerRequired()
  }

  /// The last register / reregister result in this process; CoreHeal retries while it is `.failed`.
  public private(set) var lastPhase: Phase?
  func recordPhase(_ p: Phase) { lastPhase = p }

  /// "<agent>: <error>" for the first agent that failed (the menu shows it).
  static func failure(_ a: BridgeAgent, _ error: Error) -> String { "\(a.rawValue): \(error)" }
  /// The agent named by a `.failed` message, nil when none.
  public static func failedAgent(_ why: String) -> String? {
    let name = String(why.prefix { $0 != ":" })
    return BridgeAgent(rawValue: name) == nil ? nil : name
  }

  /// Register the required set. B1 (HMX21-05): one agent's error never unregisters the others: each agent is tried,
  /// the ones that registered stay, the result names the first failing agent and the core loop retries (CoreHeal).
  /// Drops the tunnel agent when not wanted.
  public func registerRequired() -> Phase {
    let want = required
    var firstFailure: String?
    for a in want {
      do {
        try agents.register(a)
        // 0.3.6 (mini 2026-11-23: daemon + core gone after an uninstall/reinstall): SMAppService can say .enabled
        // while launchd holds no job for the label, and register() skips an enabled agent. Re-register it so the
        // next poll heals it. A loaded job that keeps exiting stays loaded (KeepAlive), so this never thrashes.
        // A launchctl that could not be spawned is "unknown", never "not loaded" (no restart).
        if legacy.launchctl.isKnownNotLoaded(a.label) { try agents.restart(a) }
      } catch {
        if firstFailure == nil { firstFailure = Self.failure(a, error) }
      }
    }
    for a in BridgeAgent.allCases where !want.contains(a) && agents.isRegistered(a) { try? agents.unregister(a) }
    let phase: Phase = firstFailure.map { .failed($0) } ?? .registered(want)
    lastPhase = phase
    return phase
  }

  /// Restart (unregister + register) each required agent exactly once. `skipping` = the agent the caller runs
  /// as (core): unregistering it would kill the caller before it can record health, and launchd relaunches it
  /// (KeepAlive) into the same re-register: a restart loop. The running caller is already this bundle's copy.
  /// B2 (HMX21-05): a failure never unregisters the other agents; the failing one is retried by CoreHeal.
  public func reregisterRequired(skipping: Set<BridgeAgent> = []) -> Phase {
    let want = required
    var firstFailure: String?
    for a in want where !skipping.contains(a) {
      do { try agents.restart(a) } catch { if firstFailure == nil { firstFailure = Self.failure(a, error) } }
    }
    let phase: Phase = firstFailure.map { .failed($0) } ?? .registered(want)
    lastPhase = phase
    return phase
  }

  /// Menu "Stop Bridge": unregister all four (manual rollback path).
  public func unregisterAll() {
    for a in BridgeAgent.allCases where agents.isRegistered(a) { try? agents.unregister(a) }
  }
}
