import Foundation
import Security

/// HMX23-02 (k195): Install for Check for Updates. Download the DMG the feed names, verify its sha256 against the
/// feed, mount it, copy the app beside the destination, verify its code signature + Team ID (same team as the
/// running bundle) and version, then swap: old bundle(s) to the Trash, the new one into /Applications. Every
/// failure before the swap leaves the installed app untouched; a failed swap puts the old bundle back. There is
/// only ever one copy of the app afterwards. The caller relaunches (core's BundleSwap + VersionGuard restart agents).
public protocol UpdateIO {
  func download(_ url: URL, timeout: TimeInterval) throws -> URL
  func sha256(of file: URL) throws -> String
  func attach(dmg: URL) throws -> URL
  func detach(_ mount: URL)
  func copy(_ src: URL, to dst: URL) throws
  /// The Team ID of a validly signed bundle; nil = unsigned or signature invalid.
  func teamID(of app: URL) -> String?
  func bundleVersion(of app: URL) -> String?
  func exists(_ url: URL) -> Bool
  /// Moves to the Trash; returns where it went.
  func trash(_ url: URL) throws -> URL
  func move(_ src: URL, to dst: URL) throws
  func remove(_ url: URL)
  /// HMX23-05: LaunchServices forgets a bundle path (lsregister -u); true = ok. Never fails the update.
  func lsUnregister(_ app: URL) -> Bool
  /// HMX23-05: LaunchServices registers a bundle path (lsregister -f); true = ok. Never fails the update.
  func lsRegister(_ app: URL) -> Bool
}

public enum UpdateInstallError: Error, Equatable {
  case noChecksum, download, checksumMismatch, mount, appMissing, copy, signature, wrongVersion, swap

  public var text: String {
    switch self {
    case .noChecksum: return "The update has no checksum, so it was not installed."
    case .download: return "Couldn't download the update."
    case .checksumMismatch: return "The download didn't match the published checksum, so it was not installed."
    case .mount: return "Couldn't open the downloaded update."
    case .appMissing: return "The update doesn't contain HyprMux Bridge."
    case .copy: return "Couldn't copy the update."
    case .signature: return "The update isn't signed by the HyprMux developer, so it was not installed."
    case .wrongVersion: return "The downloaded app isn't the version the update feed named."
    case .swap: return "Couldn't replace the app. The current version is still installed."
    }
  }
}

public struct UpdateInstaller {
  public let io: UpdateIO
  /// The bundle running now (Bundle.main.bundleURL).
  public let running: URL
  /// Where the app is installed: /Applications/<bundle name>.
  public let destination: URL
  public let downloadTimeout: TimeInterval
  /// CoreLog sink (event, fields).
  public let log: (String, [(String, String?)]) -> Void

  public init(io: UpdateIO, running: URL, destination: URL,
              downloadTimeout: TimeInterval = BridgeLimits.updateDownloadTimeoutSeconds,
              log: @escaping (String, [(String, String?)]) -> Void = { _, _ in }) {
    self.io = io; self.running = running; self.destination = destination; self.downloadTimeout = downloadTimeout
    self.log = log
  }

  public static func isSHA256(_ s: String?) -> Bool {
    guard let s, s.count == 64 else { return false }
    return s.allSatisfy { $0.isHexDigit }
  }

  /// The staged copy sits next to the destination (same volume: the final step is a rename).
  public var staged: URL {
    destination.deletingLastPathComponent().appendingPathComponent("." + destination.lastPathComponent + ".update")
  }

  /// Returns the installed bundle URL.
  public func install(_ offer: UpdateOffer) -> Result<URL, UpdateInstallError> {
    guard Self.isSHA256(offer.sha256), let want = offer.sha256?.lowercased() else { return .failure(.noChecksum) }
    guard let dmg = try? io.download(offer.url, timeout: downloadTimeout) else { return .failure(.download) }
    defer { io.remove(dmg) }
    guard let got = try? io.sha256(of: dmg), got.lowercased() == want else { return .failure(.checksumMismatch) }
    guard let mount = try? io.attach(dmg: dmg) else { return .failure(.mount) }
    defer { io.detach(mount) }
    let app = mount.appendingPathComponent(destination.lastPathComponent)
    guard io.exists(app) else { return .failure(.appMissing) }
    io.remove(staged)
    guard (try? io.copy(app, to: staged)) != nil else { io.remove(staged); return .failure(.copy) }
    guard let team = io.teamID(of: staged), team == io.teamID(of: running) else { io.remove(staged); return .failure(.signature) }
    guard io.bundleVersion(of: staged) == offer.version else { io.remove(staged); return .failure(.wrongVersion) }
    return swap()
  }

  /// Old bundle(s) to the Trash (the running one and anything at the destination), new one into place. Any
  /// failure moves the trashed bundles back and drops the staged copy.
  func swap() -> Result<URL, UpdateInstallError> {
    var olds = [running.standardizedFileURL]
    if destination.standardizedFileURL != olds[0] { olds.append(destination.standardizedFileURL) }
    var trashed: [(from: URL, to: URL)] = []
    func rollback() {
      for t in trashed.reversed() { try? io.move(t.to, to: t.from) }
      io.remove(staged)
    }
    for o in olds where io.exists(o) {
      guard let t = try? io.trash(o) else { rollback(); return .failure(.swap) }
      trashed.append((o, t))
    }
    guard (try? io.move(staged, to: destination)) != nil else { rollback(); return .failure(.swap) }
    reregister(trashed: trashed.map(\.to))
    return .success(destination)
  }

  /// HMX23-05: after a successful swap, LaunchServices forgets each trashed bundle (else every update adds an
  /// "HyprMux Bridge" icon to the Apps view) and registers the new one. Logged; never fails the update.
  func reregister(trashed: [URL]) {
    let failed = trashed.filter { !io.lsUnregister($0) }.count
    let registered = io.lsRegister(destination)
    log("update-lsregister", [("result", failed == 0 && registered ? "ok" : "partial"),
                              ("unregistered", String(trashed.count - failed)), ("failed", String(failed)),
                              ("registered", registered ? "yes" : "no")])
  }
}

/// The real file system, URLSession, hdiutil and Security framework.
public struct SystemUpdateIO: UpdateIO {
  public init() {}
  let fm = FileManager.default

  public func download(_ url: URL, timeout: TimeInterval) throws -> URL {
    let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    let dir = fm.temporaryDirectory.appendingPathComponent("hyprmux-update-\(UUID().uuidString)")
    try fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let out = dir.appendingPathComponent("HyprMuxBridge.dmg")
    final class Box: @unchecked Sendable { var ok = false }
    let box = Box()
    let sem = DispatchSemaphore(value: 0)
    URLSession.shared.downloadTask(with: req) { tmp, r, _ in
      if let tmp, (r as? HTTPURLResponse)?.statusCode == 200, (try? FileManager.default.moveItem(at: tmp, to: out)) != nil { box.ok = true }
      sem.signal()
    }.resume()
    guard sem.wait(timeout: .now() + timeout + 1) == .success, box.ok else { try? fm.removeItem(at: dir); throw UpdateInstallError.download }
    return out
  }

  public func sha256(of file: URL) throws -> String {
    let out = try run("/usr/bin/shasum", ["-a", "256", file.path], timeout: BridgeLimits.updateMountTimeoutSeconds)
    guard let h = out.split(separator: " ").first.map(String.init), UpdateInstaller.isSHA256(h) else { throw UpdateInstallError.checksumMismatch }
    return h
  }

  public func attach(dmg: URL) throws -> URL {
    let mount = dmg.deletingLastPathComponent().appendingPathComponent("mnt")
    try fm.createDirectory(at: mount, withIntermediateDirectories: true)
    _ = try run("/usr/bin/hdiutil", ["attach", dmg.path, "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount.path],
                timeout: BridgeLimits.updateMountTimeoutSeconds)
    return mount
  }

  public func detach(_ mount: URL) {
    _ = try? run("/usr/bin/hdiutil", ["detach", mount.path, "-force"], timeout: BridgeLimits.updateMountTimeoutSeconds)
  }

  public func copy(_ src: URL, to dst: URL) throws {
    // ditto keeps the signature's extended attributes and symlinks intact.
    _ = try run("/usr/bin/ditto", [src.path, dst.path], timeout: BridgeLimits.updateMountTimeoutSeconds)
  }

  public func teamID(of app: URL) -> String? {
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code else { return nil }
    let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate)
    guard SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess else { return nil }
    var info: CFDictionary?
    guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let d = info as? [String: Any] else { return nil }
    return d[kSecCodeInfoTeamIdentifier as String] as? String
  }

  public func bundleVersion(of app: URL) -> String? { BundleSwap.onDiskVersion(bundlePath: app.path) }
  public func exists(_ url: URL) -> Bool { fm.fileExists(atPath: url.path) }

  public func trash(_ url: URL) throws -> URL {
    var out: NSURL?
    try fm.trashItem(at: url, resultingItemURL: &out)
    guard let u = out as URL? else { throw UpdateInstallError.swap }
    return u
  }

  public func move(_ src: URL, to dst: URL) throws { try fm.moveItem(at: src, to: dst) }
  public func lsUnregister(_ app: URL) -> Bool { SystemLSRegister().unregister(app.path) }
  public func lsRegister(_ app: URL) -> Bool { SystemLSRegister().register(app.path) }

  public func remove(_ url: URL) {
    try? fm.removeItem(at: url)
    // download(): the DMG sits alone in its own temp folder.
    let dir = url.deletingLastPathComponent()
    if dir.lastPathComponent.hasPrefix("hyprmux-update-") { try? fm.removeItem(at: dir) }
  }

  func run(_ tool: String, _ args: [String], timeout: TimeInterval) throws -> String {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tool)
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    let done = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in done.signal() }
    try p.run()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    if done.wait(timeout: .now() + timeout) == .timedOut { p.terminate(); throw UpdateInstallError.mount }
    guard p.terminationStatus == 0 else { throw UpdateInstallError.mount }
    return String(decoding: data, as: UTF8.self)
  }
}
