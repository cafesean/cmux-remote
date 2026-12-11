import Foundation

/// p56 S2c (proof s7sig4d): CmuxAccess.ensure ran only from the setup window, so cmux installed after setup closed
/// kept socketControlMode=cmuxOnly and the Bridge saw 0 sessions forever. The core loop pass runs the same ensure
/// every BridgeLimits.cmuxAccessRetrySeconds, only when cmux is installed and the Bridge's own server answered
/// (ensure itself acts only when cmux does not answer the Bridge), with the same decision rules: a mode the person
/// chose is never touched. A decision is logged when it changes or when the config was written.
public final class CmuxAccessHeal {
  let access: CmuxAccess
  let installed: () -> Bool
  let reach: () -> CmuxReachability?
  let clock: BridgeClock
  let logsDir: String
  var lastAttempt: TimeInterval = -.infinity
  var lastLogged: String?

  public init(access: CmuxAccess, installed: @escaping () -> Bool, reach: @escaping () -> CmuxReachability?,
              clock: BridgeClock, logsDir: String) {
    self.access = access
    self.installed = installed
    self.reach = reach
    self.clock = clock
    self.logsDir = logsDir
  }

  public func pass() {
    let now = clock.now()
    guard now - lastAttempt >= BridgeLimits.cmuxAccessRetrySeconds else { return }
    lastAttempt = now
    guard installed(), let r = reach() else { return }
    let (decision, applied) = access.ensure(r)
    if decision == .ok { lastLogged = nil; return }
    let line = decision.logValue
    guard applied != nil || line != lastLogged else { return }
    lastLogged = line
    CoreLog.append("cmux-access", [("decision", line), ("applied", applied?.logValue), ("at", "core_pass")],
                   logsDir: logsDir)
  }
}

extension CmuxAccessDecision {
  /// The core.log value (never carries a value read from cmux.json).
  public var logValue: String {
    switch self {
    case .ok: return "ok"
    case .setAutomation: return "set_automation"
    case .leave(let why): return "leave: \(why)"
    }
  }
}

extension CmuxAccessApplied {
  public var logValue: String {
    switch self {
    case .written(_, let reloaded): return reloaded ? "written_reloaded" : "written"
    case .refused(let why): return "refused: \(why)"
    }
  }
}
