import Foundation

/// HMX-216: a quarantined Bridge opened in place (from the DMG, Downloads, or /Applications before its quarantine
/// was cleared) runs from a Gatekeeper AppTranslocation copy under /private/var/folders/…/AppTranslocation/. That
/// copy is never the bundle of record: agents registered from it are judged stale every heal pass (tunnel restarted
/// over and over, pairing fails). So the menu app checks this first, before any SMAppService call, and either
/// relaunches the original (quarantine cleared) or asks to move it to /Applications. It never registers agents itself.
public enum TranslocationPlan: Equatable {
  /// Not translocated: carry on.
  case none
  /// Translocated, and the original is the installed bundle: clear its quarantine and relaunch it.
  case relaunchInstalled(original: String)
  /// Translocated from anywhere else (or the original is unknown): copy `source` to /Applications first.
  case moveToApplications(source: String)
}

/// The Security framework seam (SecTranslocateIsTranslocatedURL / SecTranslocateCreateOriginalPathForURL); tests
/// fake both.
public struct TranslocationProbe {
  public var isTranslocated: (URL) -> Bool
  public var originalURL: (URL) -> URL?

  public init(isTranslocated: @escaping (URL) -> Bool, originalURL: @escaping (URL) -> URL?) {
    self.isTranslocated = isTranslocated
    self.originalURL = originalURL
  }
}

public enum Translocation {
  public static let quarantineAttribute = "com.apple.quarantine"

  public static func plan(running: URL, probe: TranslocationProbe, installedPath: String,
                          bundleExists: (String) -> Bool) -> TranslocationPlan {
    guard probe.isTranslocated(running) else { return .none }
    guard let original = probe.originalURL(running)?.standardizedFileURL.path else {
      return .moveToApplications(source: running.path)
    }
    if original == installedPath && bundleExists(installedPath) { return .relaunchInstalled(original: original) }
    return .moveToApplications(source: original)
  }

  /// Log value for a bundle path: the installed path as is, any other place by bundle name only (no user folders).
  public static func logPath(_ path: String, installedPath: String) -> String {
    path == installedPath ? path : (path as NSString).lastPathComponent
  }
}

public protocol TranslocationIO {
  /// Remove com.apple.quarantine from the bundle and every file in it; false when any removal failed.
  func clearQuarantine(bundlePath: String) -> Bool
  /// Copy a bundle to `to`, moving any bundle already there to the Trash first; false on failure.
  func copyBundle(from: String, to: String) -> Bool
  /// Run /usr/bin/open with these arguments.
  func open(_ args: [String])
}

public struct TranslocationHeal {
  public enum Result: Equatable {
    case notTranslocated
    /// The original was relaunched; this copy quits.
    case relaunched
    /// Ask the user to move the Bridge to Applications (copy from `source`).
    case moveNeeded(source: String)
    /// Move to Applications did not finish; this copy quits without registering anything.
    case failed
  }

  let io: TranslocationIO
  let installedPath: String
  let log: (String, [(String, String?)]) -> Void

  public init(io: TranslocationIO, installedPath: String, log: @escaping (String, [(String, String?)]) -> Void) {
    self.io = io
    self.installedPath = installedPath
    self.log = log
  }

  /// `/usr/bin/open` arguments that start the bundle as a new instance (not a re-activation of this quitting copy).
  public static func relaunchArguments(bundlePath: String) -> [String] { ["-n", bundlePath] }

  public func runAtLaunch(_ plan: TranslocationPlan) -> Result {
    switch plan {
    case .none:
      return .notTranslocated
    case .relaunchInstalled(let original):
      guard io.clearQuarantine(bundlePath: original) else {
        record("xattr_failed", original)
        return .moveNeeded(source: original)
      }
      io.open(Self.relaunchArguments(bundlePath: original))
      record("relaunched", original)
      return .relaunched
    case .moveToApplications(let source):
      record("move_needed", source)
      return .moveNeeded(source: source)
    }
  }

  /// The alert's Move to Applications: copy (unless the source already is the installed path), clear quarantine
  /// on the installed copy, relaunch it.
  public func moveToApplications(source: String) -> Result {
    if source != installedPath {
      guard io.copyBundle(from: source, to: installedPath) else {
        record("copy_failed", installedPath)
        return .failed
      }
    }
    guard io.clearQuarantine(bundlePath: installedPath) else {
      record("xattr_failed", installedPath)
      return .failed
    }
    io.open(Self.relaunchArguments(bundlePath: installedPath))
    record("relaunched", installedPath)
    return .relaunched
  }

  private func record(_ result: String, _ path: String) {
    log("translocation", [("result", result), ("path", Translocation.logPath(path, installedPath: installedPath))])
  }
}

// MARK: - Live seams

extension TranslocationProbe {
  private typealias IsTranslocatedFn = @convention(c) (CFURL, UnsafeMutablePointer<Bool>,
                                                       UnsafeMutablePointer<Unmanaged<CFError>?>?) -> DarwinBoolean
  private typealias OriginalPathFn = @convention(c) (CFURL, UnsafeMutablePointer<Unmanaged<CFError>?>?)
    -> Unmanaged<CFURL>?

  /// The SecTranslocate calls are not in the public SDK headers; they are looked up in Security.framework. When a
  /// symbol is missing, a path inside an AppTranslocation folder counts as translocated with no known original.
  public static func live() -> TranslocationProbe {
    let handle = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY)
    let isSym = handle.flatMap { dlsym($0, "SecTranslocateIsTranslocatedURL") }
    let origSym = handle.flatMap { dlsym($0, "SecTranslocateCreateOriginalPathForURL") }
    let isFn = isSym.map { unsafeBitCast($0, to: IsTranslocatedFn.self) }
    let origFn = origSym.map { unsafeBitCast($0, to: OriginalPathFn.self) }
    return TranslocationProbe(
      isTranslocated: { url in
        guard let isFn else { return url.path.contains("/AppTranslocation/") }
        var translocated = false
        guard isFn(url as CFURL, &translocated, nil).boolValue else { return url.path.contains("/AppTranslocation/") }
        return translocated
      },
      originalURL: { url in
        guard let origFn, let out = origFn(url as CFURL, nil) else { return nil }
        return out.takeRetainedValue() as URL
      })
  }
}

public struct SystemTranslocationIO: TranslocationIO {
  public init() {}

  public func clearQuarantine(bundlePath: String) -> Bool {
    let fm = FileManager.default
    guard fm.fileExists(atPath: bundlePath) else { return false }
    var paths = [bundlePath]
    if let e = fm.enumerator(atPath: bundlePath) {
      for case let rel as String in e { paths.append(bundlePath + "/" + rel) }
    }
    var ok = true
    for p in paths where removexattr(p, Translocation.quarantineAttribute, XATTR_NOFOLLOW) != 0 && errno != ENOATTR {
      ok = false
    }
    return ok
  }

  public func copyBundle(from: String, to: String) -> Bool {
    let fm = FileManager.default
    do {
      if fm.fileExists(atPath: to) { try fm.trashItem(at: URL(fileURLWithPath: to), resultingItemURL: nil) }
      try fm.copyItem(atPath: from, toPath: to)
      return true
    } catch { return false }
  }

  public func open(_ args: [String]) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    p.arguments = args
    try? p.run()
    p.waitUntilExit()
  }
}
