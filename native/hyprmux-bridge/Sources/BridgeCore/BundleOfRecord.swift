import Foundation

/// HMX-212: the bundle of record is the INSTALLED Bridge, read fresh from disk on every check, never the running
/// process's `Bundle.main`. A replace that moves the old app to the Trash (hand install or UpdateInstaller) leaves
/// every agent, core included, running the trashed copy; judged against its own `Bundle.main` that copy looks
/// healthy forever, and an SMAppService call from it binds the agents to the Trash again. So:
/// - every "is this agent ours" check uses `installedPath`;
/// - a process that is not the installed copy (`selfIsStale`) never registers anything itself: it hands over to
///   the installed bundle (`--reconcile`), whose SMAppService restarts every required agent from /Applications.
public struct BundleOfRecord {
  public static let defaultInstalledPath = "/Applications/HyprMux Bridge.app"
  public static let reconcileArgument = "--reconcile"

  public let installedPath: String
  public let runningVersion: String
  /// This process's executable path now (proc_pidpath of our pid follows a move to the Trash).
  let selfExecutable: () -> String?
  /// The installed bundle's CFBundleShortVersionString on disk now; nil when absent or mid-copy.
  let installedVersion: () -> String?

  public init(installedPath: String, runningVersion: String,
              selfExecutable: @escaping () -> String?, installedVersion: @escaping () -> String?) {
    self.installedPath = installedPath
    self.runningVersion = runningVersion
    self.selfExecutable = selfExecutable
    self.installedVersion = installedVersion
  }

  public static func live(installedPath: String = defaultInstalledPath, runningVersion: String) -> BundleOfRecord {
    BundleOfRecord(installedPath: installedPath, runningVersion: runningVersion,
                   selfExecutable: { Launchctl.executablePath(pid: getpid()) },
                   installedVersion: { BundleSwap.onDiskVersion(bundlePath: installedPath) })
  }

  /// The installed bundle exists and is readable (nil = not installed or mid-copy: nothing to judge against).
  public var installedPresent: Bool { installedVersion() != nil }

  public static func isInside(_ path: String, _ bundlePath: String) -> Bool {
    path.hasPrefix(bundlePath.hasSuffix("/") ? bundlePath : bundlePath + "/")
  }

  /// True when this process is not the installed copy: its executable lives outside the installed bundle (the old
  /// app was moved away), or the installed bundle on disk is another version (replaced in place). Installed bundle
  /// unreadable = false (mid-copy, or a dev build with no installed copy: wait, never hand over to nothing).
  public func selfIsStale() -> Bool {
    guard let onDisk = installedVersion() else { return false }
    if BundleSwap.replaced(running: runningVersion, onDisk: onDisk) { return true }
    guard let exe = selfExecutable() else { return false }
    return !Self.isInside(exe, installedPath)
  }
}

extension AgentCoordinator {
  /// HMX-212 heal: register the required set, then restart each `off` agent (not running from the installed
  /// bundle, or not running at all). B1: one failure never stops the others; the first failure is the phase.
  @discardableResult
  public func heal(restarting off: [BridgeAgent]) -> Phase {
    var phase = registerRequired()
    for a in off where required.contains(a) {
      do { try agents.restart(a) } catch {
        if case .registered = phase { phase = .failed(Self.failure(a, error)) }
      }
    }
    recordPhase(phase)
    return phase
  }

  /// `--reconcile` (run from the installed bundle): restart every required agent from this bundle. Core last:
  /// unregistering it ends the stale core that asked for this, and nothing after it depends on that process.
  @discardableResult
  public func reconcileFromInstalled() -> Phase {
    let want = required
    var firstFailure: String?
    for a in want.filter({ $0 != .core }) + (want.contains(.core) ? [.core] : []) {
      do { try agents.restart(a) } catch { if firstFailure == nil { firstFailure = Self.failure(a, error) } }
    }
    for a in BridgeAgent.allCases where !want.contains(a) && agents.isRegistered(a) { try? agents.unregister(a) }
    let phase: Phase = firstFailure.map { .failed($0) } ?? .registered(want)
    recordPhase(phase)
    return phase
  }
}
