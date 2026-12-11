import Foundation
#if canImport(Security)
import Security
#endif

public enum BridgeError: Error, Equatable { case io(String) }

/// Shared state dir (same paths as the HyprMux app host, so .env PORT is kept).
public struct BridgePaths: Sendable {
  public let home: String
  public init(home: String) { self.home = home }

  public static func current() -> BridgePaths {
    if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir { return BridgePaths(home: String(cString: dir)) }
    return BridgePaths(home: NSHomeDirectory())
  }

  public var stateDir: String { home + "/Library/Application Support/HyprMux" }
  /// No spaces allowed in socket paths ("Application Support" has one): Caches, recreated by the runtime.
  public var runDir: String { home + "/Library/Caches/com.hyprmux.bridge/run" }
  public var launchAgentsDir: String { home + "/Library/LaunchAgents" }
  public var logsDir: String { stateDir + "/logs" }
  public var envPath: String { stateDir + "/.env" }
  public var devicesPath: String { stateDir + "/devices.json" }
  public var tunnelTokenPath: String { stateDir + "/tunnel-token" }
  public var hostOwnerPath: String { stateDir + "/host-owner" }
  public var lastRunVersionPath: String { stateDir + "/last-run-version" }
  public var phoneAccessPath: String { stateDir + "/phone-access" }
  /// HMX23-04: present = "Install updates automatically" is OFF (absent = ON, the default).
  public var autoUpdateOffPath: String { stateDir + "/auto-update-off" }
  /// HMX23-04: the version an automatic install just put in place (read once by the relaunched menu app).
  public var updatedToPath: String { stateDir + "/updated-to" }
  /// p56 D3a: present = "Open cmux at login" is OFF (absent = ON, the default).
  public var openCmuxAtLoginOffPath: String { stateDir + "/open-cmux-at-login-off" }
  /// p56 D3a: the login key of the last login the menu app ran the open-cmux check in.
  public var cmuxLoginOpenPath: String { stateDir + "/cmux-login-open" }
  /// HMX23-05: the version whose one-time LaunchServices cleanup (stale Bridge registrations) already ran.
  public var lsCleanupVersionPath: String { stateDir + "/ls-cleanup-version" }
  /// The owner sub whose Sign Out turned Phone access off; a same-account sign-in turns it back on.
  public var phoneAccessRestorePath: String { stateDir + "/phone-access-restore" }
  public var coreStatusPath: String { stateDir + "/core-status.json" }
  /// The owner sub whose hub app session (POST /apps/hyprmux/session) succeeded.
  public var hubSessionPath: String { stateDir + "/hub-session" }
  public var tunnelLogPath: String { logsDir + "/tunnel.log" }
  public var ensureLockPath: String { stateDir + "/ensure.lock" }
  public var ensureGenPath: String { stateDir + "/ensure-gen" }
}

public struct BridgeState: Sendable {
  public static let retiredSuffix = ".c3-retired"
  public let paths: BridgePaths
  public init(paths: BridgePaths) { self.paths = paths }

  private var fm: FileManager { .default }

  /// Make the state + run dirs (0700) and .env (0600) if missing. Never rewrites an existing .env.
  public func ensure() throws {
    try Self.mkdirPrivate(paths.stateDir)
    try Self.mkdirPrivate(paths.runDir)
    if fm.fileExists(atPath: paths.envPath) {
      guard chmod(paths.envPath, 0o600) == 0 else { throw BridgeError.io("chmod .env") }
      try appendMissingKeys()
      return
    }
    let bridgeSecret = try Self.randomHex(24)
    let sock = paths.runDir + "/bridge.sock"
    let lines = [
      "# HyprMux Bridge server (written on first run; 0600).",
      "PORT=\(try Self.freePort())",
      "HOST=127.0.0.1",
      "SERVER_TOKEN=\(try Self.randomHex(24))",
      "BRIDGE_SOCKET=\(sock)",
      "BRIDGE_SECRET=\(bridgeSecret)",
      "CMUX_MACHINE_URL=unix:\(sock)",
      "CMUX_MACHINE_SECRET=\(bridgeSecret)",
      "CMUX_MACHINE_LABEL=\(shortHostName())",
      Self.envLine("DEVICES_FILE", paths.devicesPath),
    ] + defaultKeyLines()
    try Self.writePrivate(paths.envPath, lines.joined(separator: "\n") + "\n")
  }

  /// p42: plan enforcement in server.js is on only when it knows the Bridge state dir and the hub.
  public static let hubBase = "https://hub.appmatic.io"
  func planKeyLines() -> [String] { [Self.envLine("HMX_PLAN_STATE_DIR", paths.stateDir), "HMX_HUB_URL=\(Self.hubBase)"] }

  /// 0.2.7: Remote Desktop on. lib/mac-screen.js serves the Mac screen only with these set; the Free plan's
  /// view-only limit is enforced by server.js plan policy (402 PLAN_LIMIT remoteDesktop on input), not here.
  public static let screenKeyLines = ["SCREEN_VIEW=1", "SCREEN_CONTROL=1"]

  /// Keys every Bridge .env must carry; appended to an existing file only when the key is missing.
  /// HMX-137 S1: the fixed loopback port the server answers `GET /api/pair/hello` on (lib/discovery.js), so the
  /// HyprMux app on this Mac finds this Bridge although its server port was picked at random.
  public static let discoveryPort = 47380
  public static let discoveryKeyLines = ["HMX_DISCOVERY_PORT=\(discoveryPort)"]
  func defaultKeyLines() -> [String] { planKeyLines() + Self.screenKeyLines + Self.discoveryKeyLines }

  /// KEY=value, double-quoted when the value has a space ("Application Support"), so a shell `source` of the
  /// file works too. loadenv.js and readEnv() strip the quotes.
  /// p45 review: a value written from a folder pick must stay ONE line and survive the quoting: any control
  /// character (newline, CR, NUL, anything below 0x20, DEL) or a double quote is refused. The error carries no path.
  static func checkEnvValue(_ value: String) throws {
    if value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f || $0 == "\"" }) {
      throw BridgeError.io("folder path has a character the settings file cannot hold")
    }
  }

  static func envLine(_ key: String, _ value: String) -> String {
    value.contains(" ") ? "\(key)=\"\(value)\"" : "\(key)=\(value)"
  }

  /// An existing env file keeps every line as written; only missing default keys are appended, never rewritten
  /// (a user's SCREEN_CONTROL=0 stays). Runs before the upgrade restart (menu launch and core launch both call
  /// ensure() first), so restarted agents read the appended keys.
  func appendMissingKeys() throws {
    let text = try envTextForEdit()
    let have = Set(text.split(separator: "\n").compactMap { $0.split(separator: "=", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces) } })
    let add = defaultKeyLines().filter { !have.contains(String($0.split(separator: "=", maxSplits: 1)[0])) }
    if add.isEmpty { return }
    let sep = text.isEmpty || text.hasSuffix("\n") ? "" : "\n"
    try Self.writePrivate(paths.envPath, text + sep + add.joined(separator: "\n") + "\n")
  }

  /// First Bridge launch on a Mac that ran the app host: retire its pairings and tunnel token (.env kept),
  /// then mark this Mac as Bridge-owned. Idempotent.
  public func retireC3IfFirstLaunch() throws {
    if fm.fileExists(atPath: paths.hostOwnerPath) { return }
    for p in [paths.devicesPath, paths.tunnelTokenPath] where fm.fileExists(atPath: p) {
      let dst = p + Self.retiredSuffix
      if fm.fileExists(atPath: dst) { try fm.removeItem(atPath: dst) }
      guard rename(p, dst) == 0 else { throw BridgeError.io("retire \(p)") }
    }
    try Self.writePrivate(paths.hostOwnerPath, "bridge\n")
  }

  /// Written only by the Bridge's own tunnel ensure (after first launch retired the old one).
  public func hasOwnTunnelToken() -> Bool {
    fm.fileExists(atPath: paths.hostOwnerPath) && fm.fileExists(atPath: paths.tunnelTokenPath)
  }

  public func writeTunnelToken(_ token: String) throws {
    guard !token.contains("\n") else { throw BridgeError.io("newline") }
    try Self.writePrivate(paths.tunnelTokenPath, token)
  }

  public func readTunnelToken() -> String? { try? String(contentsOfFile: paths.tunnelTokenPath, encoding: .utf8) }

  /// B7: the env file text an editor rewrites. Missing = empty; present but unreadable (I/O error, invalid UTF-8)
  /// throws, so no writer ever replaces a real env file with only its own keys.
  func envTextForEdit() throws -> String {
    guard fm.fileExists(atPath: paths.envPath) else { return "" }
    return try String(contentsOfFile: paths.envPath, encoding: .utf8)
  }

  public var phoneAccessOn: Bool { fm.fileExists(atPath: paths.phoneAccessPath) }

  public func setPhoneAccess(_ on: Bool) throws {
    if on { try Self.writePrivate(paths.phoneAccessPath, "on\n") } else { try? fm.removeItem(atPath: paths.phoneAccessPath) }
  }

  /// HMX23-04: Settings › General "Install updates automatically" (default ON).
  public var autoInstallOn: Bool { !fm.fileExists(atPath: paths.autoUpdateOffPath) }

  public func setAutoInstall(_ on: Bool) throws {
    if on { try? fm.removeItem(atPath: paths.autoUpdateOffPath) } else { try Self.writePrivate(paths.autoUpdateOffPath, "off\n") }
  }

  /// p56 D3a: Settings › General "Open cmux at login" (default ON).
  public var openCmuxAtLoginOn: Bool { !fm.fileExists(atPath: paths.openCmuxAtLoginOffPath) }

  public func setOpenCmuxAtLogin(_ on: Bool) throws {
    if on { try? fm.removeItem(atPath: paths.openCmuxAtLoginOffPath) } else { try Self.writePrivate(paths.openCmuxAtLoginOffPath, "off\n") }
  }

  public func writeUpdatedTo(_ version: String) throws { try Self.writePrivate(paths.updatedToPath, version + "\n") }

  public func readLastRunVersion() -> String? {
    (try? String(contentsOfFile: paths.lastRunVersionPath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public func writeLastRunVersion(_ v: String) throws { try Self.writePrivate(paths.lastRunVersionPath, v + "\n") }

  /// Set one key in the env file: the existing `KEY=` line is replaced in place (later duplicates dropped), else the
  /// line is appended. Every other line stays as written; atomic write, 0600. Returns true when the file changed.
  @discardableResult
  public func setEnvValue(_ key: String, _ value: String) throws -> Bool {
    guard !key.contains("="), !key.contains("\n"), !value.contains("\n") else { throw BridgeError.io("env value") }
    let text = try envTextForEdit()
    var lines = text.components(separatedBy: "\n")
    if lines.last == "" { lines.removeLast() }
    let want = "\(key)=\(value)"
    var found = false
    var out: [String] = []
    for l in lines {
      let k = l.split(separator: "=", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces) }
      if k == key, !l.trimmingCharacters(in: .whitespaces).hasPrefix("#") {
        if found { continue }
        found = true
        out.append(want)
      } else { out.append(l) }
    }
    if !found { out.append(want) }
    let next = out.joined(separator: "\n") + "\n"
    if next == text { return false }
    try Self.writePrivate(paths.envPath, next)
    return true
  }

  /// k95: the folder dropped files are saved to (Bridge menu "Upload Folder…"). One UPLOAD_DIR line: replaced in
  /// place, else appended; every other line is kept as written. The daemon reads it on its next start.
  public func setUploadDir(_ dir: String) throws { try setEnvKey("UPLOAD_DIR", dir) }
  /// k236 Settings "Clear": drops the UPLOAD_DIR line, so the Bridge default folder is used again.
  public func clearUploadDir() throws { try setEnvKey("UPLOAD_DIR", nil) }
  /// True while an UPLOAD_DIR line is set (Settings enables Clear).
  public var uploadDirIsSet: Bool { !(readEnv()["UPLOAD_DIR"] ?? "").isEmpty }

  /// One KEY= line in the env file: replaced in place (duplicates dropped), else appended; nil removes it. Every
  /// other line is kept as written; the file stays 0600.
  func setEnvKey(_ key: String, _ value: String?) throws {
    let text = try envTextForEdit()
    var lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    if lines.last == "" { lines.removeLast() }
    let isKey = { (l: String) in l.trimmingCharacters(in: .whitespaces).hasPrefix(key + "=") }
    if let value {
      try Self.checkEnvValue(value)   // before any read-modify-write: a refused value writes nothing
      let line = Self.envLine(key, value)
      if let i = lines.firstIndex(where: isKey) {
        lines[i] = line
        lines.removeAll { $0 != line && isKey($0) }
      } else { lines.append(line) }
    } else { lines.removeAll(where: isKey) }
    try Self.writePrivate(paths.envPath, lines.joined(separator: "\n") + (lines.isEmpty ? "" : "\n"))
  }

  /// p45 S7 (D11): the Mac's session task-file folder (Bridge menu "Session Tasks Folder…"), one
  /// HYPERMUX_TASKS_DIR line; the node Bridge reads it on its next start (lib/tasks.js tasksDir). Only an
  /// absolute, existing, readable directory is accepted; otherwise this throws and nothing is written. The
  /// error text never carries the path. It lives in the state-dir env file, so it survives Bridge upgrades.
  public static let tasksDirKey = "HYPERMUX_TASKS_DIR"
  public func setTasksDir(_ dir: String) throws {
    guard dir.hasPrefix("/") else { throw BridgeError.io("tasks folder must be an absolute path") }
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: dir, isDirectory: &isDir) else { throw BridgeError.io("tasks folder does not exist") }
    guard isDir.boolValue else { throw BridgeError.io("tasks folder is not a folder") }
    guard access(dir, R_OK | X_OK) == 0 else { throw BridgeError.io("tasks folder is not readable") }
    try setEnvKey(Self.tasksDirKey, dir)
  }
  /// "Clear": removes the line (unset = no outline fields, the app shows the flat list).
  public func clearTasksDir() throws { try setEnvKey(Self.tasksDirKey, nil) }
  /// The folder set, or nil when unset/empty. Shown only in the local menu, never logged or sent.
  public func tasksDir() -> String? { readEnv()[Self.tasksDirKey].flatMap { $0.isEmpty ? nil : $0 } }

  /// The upload folder in use: the env file's UPLOAD_DIR, else the Bridge default (~/HyprMux-Uploads,
  /// lib/hm-home.js bridgeUploadDefault).
  public func uploadDir() -> String { readEnv()["UPLOAD_DIR"] ?? paths.home + "/HyprMux-Uploads" }

  public func readEnv() -> [String: String] {
    guard let text = try? String(contentsOfFile: paths.envPath, encoding: .utf8) else { return [:] }
    var out: [String: String] = [:]
    for raw in text.split(separator: "\n") {
      let line = raw.trimmingCharacters(in: .whitespaces)
      if line.isEmpty || line.hasPrefix("#") { continue }
      guard let eq = line.firstIndex(of: "=") else { continue }
      var v = String(line[line.index(after: eq)...])
      if v.count >= 2, let q = v.first, q == "\"" || q == "'", v.last == q { v = String(v.dropFirst().dropLast()) }
      out[String(line[..<eq])] = v
    }
    return out
  }

  // MARK: helpers

  public static func mkdirPrivate(_ path: String) throws {
    let fm = FileManager.default
    if !fm.fileExists(atPath: path) {
      try fm.createDirectory(atPath: path, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    guard chmod(path, 0o700) == 0 else { throw BridgeError.io("chmod \(path)") }
  }

  public static func writePrivate(_ path: String, _ text: String) throws {
    let tmp = path + ".tmp"
    guard FileManager.default.createFile(atPath: tmp, contents: Data(text.utf8), attributes: [.posixPermissions: 0o600]) else {
      throw BridgeError.io("write \(path)")
    }
    guard chmod(tmp, 0o600) == 0, rename(tmp, path) == 0 else { throw BridgeError.io("rename \(path)") }
  }

  public static func randomHex(_ bytes: Int) throws -> String {
    var buf = [UInt8](repeating: 0, count: bytes)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes, &buf) == errSecSuccess else { throw BridgeError.io("random") }
    return buf.map { String(format: "%02x", $0) }.joined()
  }

  /// A free loopback TCP port (bind :0, read it back). Picked once and kept in .env.
  public static func freePort() throws -> Int {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw BridgeError.io("socket") }
    defer { close(fd) }
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    addr.sin_port = 0
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let bound = withUnsafeMutablePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) == 0 && getsockname(fd, $0, &len) == 0 }
    }
    guard bound else { throw BridgeError.io("bind") }
    return Int(UInt16(bigEndian: addr.sin_port))
  }
}

/// gethostname(2), first label (ProcessInfo.hostName does DNS lookups and can block).
public func shortHostName() -> String {
  var buf = [CChar](repeating: 0, count: 256)
  guard gethostname(&buf, buf.count) == 0 else { return "This Mac" }
  let name = String(cString: buf).components(separatedBy: ".").first ?? ""
  return name.isEmpty ? "This Mac" : name
}
