import Foundation

/// HMX23-04: the Bridge installs updates by itself. AutoUpdater runs one check (feed -> newer? -> safe moment? ->
/// the same verified UpdateInstaller path as Install); AutoUpdateScheduler fires it after a settle delay at launch,
/// then on a fixed interval (longer after repeated failures of the same version), and on wake. Every number is in
/// BridgeLimits. The caller relaunches after a successful install (BundleSwap / UpgradeRestart restart agents).

/// One install at a time, shared by the automatic path and the manual Install button.
public final class UpdateGate: @unchecked Sendable {
  private let lock = NSLock()
  private var busy = false
  public init() {}
  /// True = this caller owns the install until end().
  public func begin() -> Bool { lock.lock(); defer { lock.unlock() }; if busy { return false }; busy = true; return true }
  public func end() { lock.lock(); busy = false; lock.unlock() }
  public var isBusy: Bool { lock.lock(); defer { lock.unlock() }; return busy }
}

/// What the automatic path needs from the running Bridge.
public protocol AutoUpdateEnv {
  /// Settings › General "Install updates automatically".
  func autoInstallEnabled() -> Bool
  /// A Remote Desktop stream (or another live viewer session) is running now: installing would cut it off.
  func liveSessionActive() -> Bool
  func checkFeed() -> UpdateStatus
  func install(_ offer: UpdateOffer) -> Result<URL, UpdateInstallError>
  func log(_ event: String, _ fields: [(String, String)])
}

public enum AutoUpdateOutcome: Equatable, Sendable {
  case disabled
  /// Another install (manual or automatic) holds the gate.
  case busy
  case upToDate
  case couldNotCheck
  /// A live viewer session is active; retried at the next check.
  case deferredLiveSession(version: String)
  case installed(version: String, app: URL)
  case failed(version: String, error: UpdateInstallError)
}

public final class AutoUpdater: @unchecked Sendable {
  public let env: AutoUpdateEnv
  public let gate: UpdateGate
  public let interval: TimeInterval
  public let backoff: TimeInterval
  public let maxFailures: Int
  private let lock = NSLock()
  private var failedVersion: String?
  private var failures = 0
  private var lastLogged: String?

  public init(env: AutoUpdateEnv, gate: UpdateGate, interval: TimeInterval = BridgeLimits.autoUpdateIntervalSeconds,
              backoff: TimeInterval = BridgeLimits.autoUpdateBackoffSeconds, maxFailures: Int = BridgeLimits.autoUpdateMaxFailures) {
    self.env = env; self.gate = gate; self.interval = interval; self.backoff = backoff; self.maxFailures = maxFailures
  }

  /// Consecutive failed installs of the version that failed last.
  public var consecutiveFailures: Int { lock.lock(); defer { lock.unlock() }; return failures }

  /// Delay until the next scheduled check: the interval, or the backoff once maxFailures fired for one version.
  public func nextDelay() -> TimeInterval {
    lock.lock(); defer { lock.unlock() }
    return failures >= maxFailures ? backoff : interval
  }

  /// One automatic check. Never installs while disabled, busy or during a live session; never two at once.
  @discardableResult
  public func run() -> AutoUpdateOutcome {
    guard env.autoInstallEnabled() else { return .disabled }
    guard gate.begin() else { return .busy }
    defer { gate.end() }
    let status = env.checkFeed()
    switch status {
    case .upToDate:
      reset()
      return .upToDate
    case .couldNotCheck:
      logOnce("check-failed", "update-auto", [("result", "couldNotCheck")])
      return .couldNotCheck
    case .available(let offer):
      guard !env.liveSessionActive() else {
        logOnce("deferred-\(offer.version)", "update-auto", [("version", offer.version), ("result", "deferred"), ("why", "liveSession")])
        return .deferredLiveSession(version: offer.version)
      }
      switch env.install(offer) {
      case .success(let app):
        reset()
        env.log("update-auto", [("version", offer.version), ("result", "installed")])
        return .installed(version: offer.version, app: app)
      case .failure(let e):
        recordFailure(offer.version, e)
        return .failed(version: offer.version, error: e)
      }
    }
  }

  private func reset() { lock.lock(); failedVersion = nil; failures = 0; lastLogged = nil; lock.unlock() }

  private func recordFailure(_ version: String, _ e: UpdateInstallError) {
    lock.lock()
    if failedVersion == version { failures += 1 } else { failedVersion = version; failures = 1 }
    let n = failures, hit = failures == maxFailures
    lastLogged = nil
    lock.unlock()
    env.log("update-auto", [("version", version), ("result", "\(e)"), ("failures", String(n))])
    if hit {
      env.log("update-backoff", [("version", version), ("limit", "autoUpdateMaxFailures=\(maxFailures)"),
                                  ("delay", "autoUpdateBackoffSeconds=\(Int(backoff))")])
    }
  }

  /// The same repeating condition (offline feed, a deferral) is logged once until something else happens.
  private func logOnce(_ key: String, _ event: String, _ fields: [(String, String)]) {
    lock.lock()
    let fresh = lastLogged != key
    lastLogged = key
    lock.unlock()
    if fresh { env.log(event, fields) }
  }
}

/// Fires AutoUpdater.run at launch + settle, then every nextDelay(); trigger(after:) adds a one-off (wake).
/// `schedule` is injected (DispatchQueue.asyncAfter in the app, a recorder in tests).
public final class AutoUpdateScheduler: @unchecked Sendable {
  public typealias Schedule = (_ delay: TimeInterval, _ work: @escaping () -> Void) -> Void
  let updater: AutoUpdater
  let schedule: Schedule
  let settle: TimeInterval
  let onOutcome: (AutoUpdateOutcome) -> Void
  private let lock = NSLock()
  private var generation = 0

  public init(updater: AutoUpdater, settle: TimeInterval = BridgeLimits.autoUpdateSettleSeconds,
              schedule: @escaping Schedule, onOutcome: @escaping (AutoUpdateOutcome) -> Void = { _ in }) {
    self.updater = updater; self.settle = settle; self.schedule = schedule; self.onOutcome = onOutcome
  }

  /// Launch: first check after the settle delay, then the periodic chain.
  public func start() { arm(after: settle) }

  /// A one-off check (wake from sleep). Restarts the periodic chain from it so checks never stack.
  public func trigger(after delay: TimeInterval) { arm(after: delay) }

  private func arm(after delay: TimeInterval) {
    lock.lock(); generation += 1; let g = generation; lock.unlock()
    schedule(delay) { [weak self] in self?.fire(g) }
  }

  private func fire(_ g: Int) {
    lock.lock(); let current = g == generation; lock.unlock()
    guard current else { return }   // superseded by a later trigger
    let outcome = updater.run()
    onOutcome(outcome)
    if case .installed = outcome { return }   // the caller relaunches into the new version
    arm(after: updater.nextDelay())
  }
}

/// "Updated to X" once in the menu after an automatic install: the old process writes the marker before it
/// relaunches; the new one reads it, shows the line if it is now running that version, and deletes it.
public enum AutoUpdateNotice {
  public static func line(_ version: String) -> String { "Updated to \(version)" }

  public static func consume(markerPath: String, bundleVersion: String) -> String? {
    let fm = FileManager.default
    guard let raw = try? String(contentsOfFile: markerPath, encoding: .utf8) else { return nil }
    try? fm.removeItem(atPath: markerPath)
    let v = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return v == bundleVersion && !v.isEmpty ? line(v) : nil
  }
}

/// Live viewer session = the hm-screen-stream helper runs. lib/screen-stream.js starts it for the first video
/// Remote Desktop viewer and stops it STOP_AFTER_MS after the last one leaves, so its process is the stream.
public struct ScreenStreamProbe {
  public static let helperName = "hm-screen-stream"
  public init() {}

  public func active() -> Bool {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
    p.arguments = ["-x", "-U", String(getuid()), Self.helperName]
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return true }   // unknown = treat as live: defer, never cut a stream
    p.waitUntilExit()
    return p.terminationStatus == 0
  }
}
