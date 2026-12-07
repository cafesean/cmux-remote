import Foundation

/// B1/B2 + HMX-212: the core loop pass keeps every required agent running from the INSTALLED bundle.
/// Every BridgeLimits.healRetrySeconds it checks, against the bundle of record (never this process's Bundle.main):
/// - this core is not the installed copy (bundle moved to the Trash / replaced in place): hand over to the installed
///   bundle (`--reconcile`), never register from here (SMAppService would bind the agents to this stale copy);
/// - otherwise re-register the required set while the last result failed, and restart any required agent that is
///   not running from the installed bundle (dead, or still the old copy). Never unregisters the wanted set.
/// - B30-01: after BridgeLimits.healMaxFailures heals in a row failed, hand over to the installed bundle instead of
///   repeating them (this process's own SMAppService calls are not working); a successful heal resets the count.
public final class CoreHeal {
  let coordinator: AgentCoordinator
  let clock: BridgeClock
  let logsDir: String
  let record: BundleOfRecord?
  let selfAgent: BridgeAgent?
  let handover: () -> Void
  var lastAttempt: TimeInterval
  /// Heals in a row that ended failed (reset by a successful heal or a handover).
  public private(set) var consecutiveFailures = 0

  public init(coordinator: AgentCoordinator, clock: BridgeClock, logsDir: String, record: BundleOfRecord? = nil,
              selfAgent: BridgeAgent? = nil, handover: @escaping () -> Void = {}) {
    self.coordinator = coordinator
    self.clock = clock
    self.logsDir = logsDir
    self.record = record
    self.selfAgent = selfAgent
    self.handover = handover
    lastAttempt = clock.now()
  }

  /// Required agents (except this process) not running from the installed bundle; empty without a record.
  func offAgents() -> [BridgeAgent] {
    guard let record, record.installedPresent else { return [] }
    let lc = coordinator.legacy.launchctl
    return coordinator.required.filter { $0 != selfAgent && !lc.isRunning($0.label, inside: record.installedPath) }
  }

  public func pass() {
    let now = clock.now()
    guard now - lastAttempt >= BridgeLimits.healRetrySeconds else { return }
    guard coordinator.legacy.loadedLabels().isEmpty else { return }
    if let record, record.selfIsStale() {
      lastAttempt = now
      CoreLog.append("bundle-handover", [("running", record.runningVersion), ("at", "loop")], logsDir: logsDir)
      handover()
      return
    }
    let failed: Bool
    if case .failed? = coordinator.lastPhase { failed = true } else { failed = false }
    let off = offAgents()
    guard failed || !off.isEmpty else { return }
    lastAttempt = now
    let phase = coordinator.heal(restarting: off)
    let restarted = off.isEmpty ? "-" : off.map(\.rawValue).joined(separator: ".")
    if case .failed(let why) = phase {
      consecutiveFailures += 1
      CoreLog.append("agent-heal", [("result", "failed"), ("agent", AgentCoordinator.failedAgent(why) ?? "-"),
                                    ("restarted", restarted)], logsDir: logsDir)
      if consecutiveFailures >= BridgeLimits.healMaxFailures {
        CoreLog.append("agent-heal", [("result", "handover"), ("failures", String(consecutiveFailures))], logsDir: logsDir)
        consecutiveFailures = 0
        handover()
      }
    } else {
      consecutiveFailures = 0
      CoreLog.append("agent-heal", [("result", "ok"), ("restarted", restarted)], logsDir: logsDir)
    }
  }
}

/// B4: builds the core session on the core loop pass; a failure is logged with its reason and retried after
/// BridgeLimits.sessionRetrySeconds; after BridgeLimits.sessionMaxFailures `shouldExit` asks core to exit so
/// launchd relaunches it.
public final class CoreSessionLoader<T> {
  let clock: BridgeClock
  let logsDir: String
  let make: () throws -> T
  var value: T?
  var lastAttempt: TimeInterval = -.infinity
  public private(set) var failures = 0

  public init(clock: BridgeClock, logsDir: String, make: @escaping () throws -> T) {
    self.clock = clock
    self.logsDir = logsDir
    self.make = make
  }

  public var shouldExit: Bool { value == nil && failures >= BridgeLimits.sessionMaxFailures }

  public func current() -> T? {
    if let value { return value }
    let now = clock.now()
    guard now - lastAttempt >= BridgeLimits.sessionRetrySeconds else { return nil }
    lastAttempt = now
    do {
      let v = try make()
      value = v
      if failures > 0 { CoreLog.append("core-session", [("result", "ok"), ("after", String(failures))], logsDir: logsDir) }
      return v
    } catch {
      failures += 1
      CoreLog.append("core-session-unavailable", [("reason", "install_key_read"), ("code", String((error as NSError).code)),
                                                  ("failures", String(failures))], logsDir: logsDir)
      return nil
    }
  }
}

/// Sign-in browser step: a cancel right after the window opened (a cold browser launch that lost the URL and
/// showed a blank page) re-opens the same sign-in once.
public enum SignInBrowserRetry {
  public static func shouldRetry(cancelled: Bool, elapsed: TimeInterval, attempt: Int) -> Bool {
    cancelled && elapsed < BridgeLimits.signInQuickCancelSeconds && attempt < BridgeLimits.signInBrowserRetries
  }
}
