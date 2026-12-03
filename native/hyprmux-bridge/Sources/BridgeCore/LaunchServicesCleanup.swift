import Foundation

/// HMX23-05 (HMX-199): every bundle the updater moved to the Trash stayed registered with LaunchServices, so the
/// macOS Apps view listed one "HyprMux Bridge" icon per past update. The installer now unregisters each trashed copy
/// and registers the new one; at the first launch of each version the Bridge unregisters every other registered
/// bundle with its bundle id (copies older installs left). Files are never touched: unregister only.
public protocol LSRegisterIO {
  /// `lsregister -dump` output; nil = the tool failed or timed out.
  func dump() -> String?
  /// `lsregister -u <path>`; true = exit 0.
  func unregister(_ path: String) -> Bool
  /// `lsregister -f <path>`; true = exit 0.
  func register(_ path: String) -> Bool
}

public enum LSRegister {
  public static let tool = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  /// The only variables passed to lsregister.
  public static let envAllowList = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG"]

  public static func environment(_ from: [String: String]) -> [String: String] {
    var env = from.filter { envAllowList.contains($0.key) }
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    return env
  }

  /// Paths of the records in an `lsregister -dump` whose top-level `identifier:` equals `bundleID`, minus the
  /// running bundle (and anything inside it). Records are separated by dash lines; a name alone never matches.
  public static func bundlePaths(inDump dump: String, bundleID: String, excluding running: String) -> [String] {
    let keep = normalize(running)
    var out: [String] = []
    var path: String?
    var id: String?
    func flush() {
      if id == bundleID, let p = path.map(normalize), p != keep, !p.hasPrefix(keep + "/"), !out.contains(p) { out.append(p) }
      path = nil; id = nil
    }
    for raw in dump.split(separator: "\n", omittingEmptySubsequences: false) {
      if raw.hasPrefix("--------") { flush(); continue }
      if raw.hasPrefix("path:") { path = stripRef(value(raw, "path:")) }
      else if raw.hasPrefix("identifier:") { id = value(raw, "identifier:") }
    }
    flush()
    return out
  }

  static func value(_ line: Substring, _ key: String) -> String {
    line.dropFirst(key.count).trimmingCharacters(in: .whitespaces)
  }

  /// `/Applications/X.app (0xcc60)` -> `/Applications/X.app`.
  static func stripRef(_ s: String) -> String {
    guard s.hasSuffix(")"), let open = s.range(of: " (0x", options: .backwards) else { return s }
    let hex = s[open.upperBound..<s.index(before: s.endIndex)]
    return !hex.isEmpty && hex.allSatisfy(\.isHexDigit) ? String(s[..<open.lowerBound]) : s
  }

  static func normalize(_ p: String) -> String {
    var s = URL(fileURLWithPath: p).standardizedFileURL.path
    while s.count > 1, s.hasSuffix("/") { s.removeLast() }
    return s
  }
}

/// The real lsregister: absolute path, argument array (no shell), allow-listed environment, bounded wait.
public struct SystemLSRegister: LSRegisterIO {
  public let timeout: TimeInterval
  public init(timeout: TimeInterval = BridgeLimits.lsregisterTimeoutSeconds) { self.timeout = timeout }

  public func dump() -> String? {
    guard let r = run(["-dump"]), r.status == 0 else { return nil }
    return String(decoding: r.out, as: UTF8.self)
  }

  public func unregister(_ path: String) -> Bool { run(["-u", path])?.status == 0 }
  public func register(_ path: String) -> Bool { run(["-f", path])?.status == 0 }

  func run(_ args: [String]) -> (status: Int32, out: Data)? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: LSRegister.tool)
    p.arguments = args
    p.environment = LSRegister.environment(ProcessInfo.processInfo.environment)
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    final class Box: @unchecked Sendable { var data = Data() }
    let box = Box()
    let read = DispatchSemaphore(value: 0)
    do { try p.run() } catch { return nil }
    DispatchQueue.global(qos: .utility).async {
      box.data = pipe.fileHandleForReading.readDataToEndOfFile()
      read.signal()
    }
    guard read.wait(timeout: .now() + timeout) == .success else { p.terminate(); return nil }
    p.waitUntilExit()
    return (p.terminationStatus, box.data)
  }
}

/// Once per version (marker file in the state dir): unregister every other registered copy of this bundle id.
public struct LaunchServicesCleanup {
  public let io: LSRegisterIO
  public let bundleID: String
  public let running: String
  public let version: String
  public let markerPath: String
  public let log: (String, [(String, String?)]) -> Void

  public init(io: LSRegisterIO, bundleID: String, running: String, version: String, markerPath: String,
              log: @escaping (String, [(String, String?)]) -> Void = { _, _ in }) {
    self.io = io; self.bundleID = bundleID; self.running = running; self.version = version
    self.markerPath = markerPath; self.log = log
  }

  public var alreadyRan: Bool {
    (try? String(contentsOfFile: markerPath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) == version
  }

  /// Returns the paths it unregistered; nil = skipped (already ran for this version) or the dump failed (retried
  /// at the next launch: no marker written).
  @discardableResult
  public func runIfNewVersion() -> [String]? {
    guard !alreadyRan else { return nil }
    guard let dump = io.dump() else {
      log("ls-cleanup", [("result", "dump_failed")])
      return nil
    }
    let stale = LSRegister.bundlePaths(inDump: dump, bundleID: bundleID, excluding: running)
    let done = stale.filter { io.unregister($0) }
    log("ls-cleanup", [("result", done.count == stale.count ? "ok" : "partial"), ("version", version),
                       ("unregistered", String(done.count)), ("failed", String(stale.count - done.count))])
    try? BridgeState.writePrivate(markerPath, version + "\n")
    return done
  }
}
