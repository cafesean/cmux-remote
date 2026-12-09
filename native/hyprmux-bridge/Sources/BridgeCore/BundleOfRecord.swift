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
  /// B30-01: installed bundle present but this process's executable path unreadable = true. An update that renames
  /// the running bundle aside and deletes it (same version re-installed) leaves this process on a deleted executable
  /// whose path proc_pidpath no longer returns; SMAppService calls from it fail, so only the installed copy can heal.
  public func selfIsStale() -> Bool {
    guard let onDisk = installedVersion() else { return false }
    if BundleSwap.replaced(running: runningVersion, onDisk: onDisk) { return true }
    guard let exe = selfExecutable() else { return true }
    return !Self.isInside(exe, installedPath)
  }
}

extension BundleOfRecord {
  /// `/usr/bin/open` arguments that ask the installed bundle to restart every agent from itself. A LaunchServices
  /// launch: the reconcile runs outside the caller's job and process group, so it survives the caller's exit.
  public static func reconcileOpenArguments(bundlePath: String) -> [String] {
    ["-g", "-n", bundlePath, "--args", reconcileArgument]
  }

  /// B30-01: after an update install, the `/usr/bin/open` runs (in order) the menu app issues before it quits: the
  /// reconcile hand-over (agents restart from the new bundle even if the menu job's process group dies with it),
  /// then the new menu app (`-n`: a new instance, not a re-activation of this quitting one; the reconcile one-shot
  /// exits and never shows the menu).
  public static func relaunchOpenArguments(bundlePath: String) -> [[String]] {
    [reconcileOpenArguments(bundlePath: bundlePath), ["-n", bundlePath]]
  }
}

extension AgentCoordinator {
  /// HMX-212 heal: register the required set, then restart each `off` agent (not running from the installed
  /// bundle, or not running at all). B1: one failure never stops the others; the first failure is the phase.
  @discardableResult
  public func heal(restarting off: [BridgeAgent]) -> Phase {
    var phase = registerRequired(caller: "core_heal")
    for a in off where required.contains(a) {
      logAgent("agent-restart", a, reason: "not_running_from_installed", caller: "core_heal")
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
      logAgent("agent-restart", a, reason: "reconcile", caller: "reconcile")
      do { try agents.restart(a) } catch { if firstFailure == nil { firstFailure = Self.failure(a, error) } }
    }
    unregisterUnwanted(want, caller: "reconcile")
    let phase: Phase = firstFailure.map { .failed($0) } ?? .registered(want)
    recordPhase(phase)
    return phase
  }
}
