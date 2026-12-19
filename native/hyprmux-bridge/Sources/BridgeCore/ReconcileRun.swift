import Foundation

/// `HyprMuxBridge --reconcile` (one shot from the installed bundle), in run order. RD2-h: the agents are
/// re-registered BEFORE anything that can touch the Keychain. A Keychain read that blocked (SecurityAgent prompt on
/// a key made by another build) kept the old launch constraint registered, so every agent exited 78.
public enum ReconcileRun {
  /// -> process exit status. prepareFiles = state dir + first-launch retire (no Keychain); loadKey runs last.
  public static func run(prepareFiles: () -> Void, stale: () -> Bool, legacyLoaded: () -> Bool,
                         reconcile: () -> AgentCoordinator.Phase, loadKey: () -> Void, version: String,
                         log: (String, [(String, String?)]) -> Void) -> Int32 {
    prepareFiles()
    guard !stale(), !legacyLoaded() else { log("reconcile", [("result", "skipped")]); return 1 }
    let phase = reconcile()
    if case .failed(let why) = phase {
      log("reconcile", [("result", "failed"), ("agent", AgentCoordinator.failedAgent(why) ?? "-")])
      loadKey()
      return 1
    }
    log("reconcile", [("result", "ok"), ("version", version)])
    loadKey()
    return 0
  }
}

extension InstallKeyStore {
  /// Load (or, only when the Keychain answered "no such item", create) the install key. A read that would need UI or
  /// was refused is unknown: nothing is minted and one `install-key result=unknown status=<n>` line is logged.
  @discardableResult
  public func loadLogged(log: (String, [(String, String?)]) -> Void) -> Bool {
    do { _ = try loadOrCreate(); return true } catch let e as KeychainUnknown {
      log("install-key", [("result", "unknown"), ("status", String(e.status))]); return false
    } catch {
      log("install-key", [("result", "failed")]); return false
    }
  }
}
