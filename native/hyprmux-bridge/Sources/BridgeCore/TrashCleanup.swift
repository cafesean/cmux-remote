import Foundation

/// Every replace install moves the old bundle to the Trash (UpdateInstaller `trash`), and macOS re-registers bundles
/// in the Trash after LaunchServicesCleanup unregisters them, so Spotlight and the Apps view list one Bridge per past
/// update. After a clean start of the installed bundle (bundle-of-record check passed, launch check healthy) the core
/// deletes those trashed copies. Owner decision: the Bridge deletes its old copies after a clean update.
///
/// Deleted: only items directly inside the user's Trash that are `.app` bundles whose Info.plist CFBundleIdentifier
/// is the Bridge's, that are not the installed bundle of record, and that no live process runs from (a stale agent
/// may still run from a trashed copy). Undo for users: re-download the previous release.
public protocol TrashCleanupIO {
  /// Absolute paths of the items directly inside `dir`; nil = the Trash could not be listed.
  func trashItems(in dir: String) -> [String]?
  /// CFBundleIdentifier from `<path>/Contents/Info.plist`; nil = not an app bundle.
  func bundleIdentifier(_ path: String) -> String?
  /// Executable path (proc_pidpath) of every live process we can read; nil = the process list failed.
  func runningExecutables() -> [String]?
  /// FileManager.removeItem; true = removed.
  func remove(_ path: String) -> Bool
}

public struct SystemTrashIO: TrashCleanupIO {
  public init() {}

  public static var trashDir: String {
    (try? FileManager.default.url(for: .trashDirectory, in: .userDomainMask, appropriateFor: nil, create: false).path)
      ?? NSHomeDirectory() + "/.Trash"
  }

  public func trashItems(in dir: String) -> [String]? {
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return nil }
    return names.map { (dir as NSString).appendingPathComponent($0) }
  }

  public func bundleIdentifier(_ path: String) -> String? {
    (NSDictionary(contentsOfFile: path + "/Contents/Info.plist")?["CFBundleIdentifier"]) as? String
  }

  public func runningExecutables() -> [String]? {
    let n = proc_listallpids(nil, 0)
    guard n > 0 else { return nil }
    // Room for processes started between the two calls.
    var pids = [Int32](repeating: 0, count: Int(n) * 2)
    let got = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<Int32>.size))
    guard got > 0 else { return nil }
    return pids.prefix(Int(got)).filter { $0 > 0 }.compactMap { Launchctl.executablePath(pid: $0) }
  }

  public func remove(_ path: String) -> Bool { (try? FileManager.default.removeItem(atPath: path)) != nil }
}

public struct TrashCleanup {
  public let io: TrashCleanupIO
  public let bundleID: String
  public let trashDir: String
  public let installedPath: String
  /// Extra candidates (LaunchServicesCleanup's paths): used when the Trash itself cannot be listed. Each still
  /// passes every check below.
  public let extraPaths: [String]
  public let log: (String, [(String, String?)]) -> Void

  public init(io: TrashCleanupIO, bundleID: String, trashDir: String, installedPath: String, extraPaths: [String] = [],
              log: @escaping (String, [(String, String?)]) -> Void = { _, _ in }) {
    self.io = io; self.bundleID = bundleID; self.trashDir = trashDir; self.installedPath = installedPath
    self.extraPaths = extraPaths; self.log = log
  }

  /// Clean start = this core is the installed bundle of record and its launch check passed. Anything else deletes
  /// nothing: an update that did not start may need a trashed copy.
  public static func isCleanStart(staleAtLaunch: Bool, installedPresent: Bool, outcome: VersionGuard.Outcome?) -> Bool {
    guard !staleAtLaunch, installedPresent, let outcome else { return false }
    return outcome == .healthy || outcome == .reregistered
  }

  /// nil = not a clean start (nothing deleted, nothing logged). Logs one `trash-cleanup` line, counts only.
  @discardableResult
  public func run(cleanStart: Bool) -> (removed: Int, kept: Int)? {
    guard cleanStart else { return nil }
    let norm = LSRegister.normalize
    let trash = norm(trashDir)
    let installed = norm(installedPath)
    let listed = io.trashItems(in: trashDir)
    var candidates: [String] = []
    for p in (listed ?? []) + extraPaths {
      let n = norm(p)
      guard !candidates.contains(n), (n as NSString).deletingLastPathComponent == trash,
            (n as NSString).pathExtension == "app", io.bundleIdentifier(n) == bundleID else { continue }
      candidates.append(n)
    }
    // Unknown process list: a live Bridge might run from any of them, so keep all.
    guard let running = io.runningExecutables() else {
      log("trash-cleanup", [("result", "partial"), ("removed", "0"), ("kept", String(candidates.count))])
      return (0, candidates.count)
    }
    var removed = 0
    var kept = 0
    var failed = false
    for c in candidates {
      // The installed bundle of record is never deleted, even if it sits in the Trash.
      if c == installed || BundleOfRecord.isInside(installed, c) { kept += 1; continue }
      if running.contains(where: { BundleOfRecord.isInside(norm($0), c) }) { kept += 1; continue }
      if io.remove(c) { removed += 1 } else { kept += 1; failed = true }
    }
    let result = failed || listed == nil ? "partial" : "ok"
    log("trash-cleanup", [("result", result), ("removed", String(removed)), ("kept", String(kept))])
    return (removed, kept)
  }
}
