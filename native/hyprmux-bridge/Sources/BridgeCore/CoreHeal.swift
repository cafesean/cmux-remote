import Foundation

/// B1/B2: core loop pass re-registers the required agents while the coordinator's last result failed.
/// Never unregisters anything; waits BridgeLimits.healRetrySeconds between attempts.
public final class CoreHeal {
  let coordinator: AgentCoordinator
  let clock: BridgeClock
  let logsDir: String
  var lastAttempt: TimeInterval

  public init(coordinator: AgentCoordinator, clock: BridgeClock, logsDir: String) {
    self.coordinator = coordinator
    self.clock = clock
    self.logsDir = logsDir
    lastAttempt = clock.now()
  }

  public func pass() {
    guard case .failed? = coordinator.lastPhase else { return }
    let now = clock.now()
    guard now - lastAttempt >= BridgeLimits.healRetrySeconds else { return }
    lastAttempt = now
    guard coordinator.legacy.loadedLabels().isEmpty else { return }
    let phase = coordinator.registerRequired()
    if case .failed(let why) = phase {
      CoreLog.append("agent-heal", [("result", "failed"), ("agent", AgentCoordinator.failedAgent(why) ?? "-")], logsDir: logsDir)
    } else {
      CoreLog.append("agent-heal", [("result", "ok")], logsDir: logsDir)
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
