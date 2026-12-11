import Foundation
#if canImport(ServiceManagement)
import ServiceManagement
#endif

/// The four LaunchAgents that live inside HyprMux Bridge.app/Contents/Library/LaunchAgents.
public enum BridgeAgent: String, CaseIterable, Sendable {
  case daemon, server, tunnel, core

  public static let bundleIdentifier = "com.hyprmux.bridge"
  public var label: String { "\(Self.bundleIdentifier).\(rawValue)" }
  public var plistName: String { label + ".plist" }

  /// The set that must run: daemon, server, core always; tunnel only while Phone access is on
  /// and this Bridge's own tunnel token exists.
  public static func required(tunnel: Bool) -> [BridgeAgent] {
    tunnel ? [.daemon, .server, .core, .tunnel] : [.daemon, .server, .core]
  }
}

/// Register / unregister seam (SMAppService in the app, a fake in tests).
public protocol AgentService: AnyObject {
  func register(_ agent: BridgeAgent) throws
  func unregister(_ agent: BridgeAgent) throws
  func isRegistered(_ agent: BridgeAgent) -> Bool
  /// p56 S2d: true while the service still reads .enabled (after an unregister launchd removes the job
  /// asynchronously). Default false: a service whose status follows unregister at once.
  func stillEnabled(_ agent: BridgeAgent) -> Bool
  /// Waits between status reads (a no-op in tests).
  func pause(_ seconds: TimeInterval)
}

/// p56 S2d: unregister did not take effect within BridgeLimits.agentUnregisterWaitSeconds, so register would
/// start nothing.
public struct AgentRestartError: Error, CustomStringConvertible {
  public let agent: BridgeAgent
  public var description: String { "still enabled after unregister" }
}

extension AgentService {
  public func stillEnabled(_ agent: BridgeAgent) -> Bool { false }
  public func pause(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }

  /// Unregister then register: launchd stops the job, then starts the copy from the current bundle.
  /// p56 S2d (s7sig4e): right after unregister SMAppService can still read .enabled, and register returns early
  /// while enabled, so the job was never started again (a dead tunnel stayed dead through six heals). Wait,
  /// bounded, until the status leaves .enabled; if it never does, throw so the heal counts a failure (and hands
  /// over after BridgeLimits.healMaxFailures) instead of logging a restart that did nothing.
  public func restart(_ agent: BridgeAgent) throws {
    try? unregister(agent)
    var waited: TimeInterval = 0
    while stillEnabled(agent) {
      guard waited < BridgeLimits.agentUnregisterWaitSeconds else { throw AgentRestartError(agent: agent) }
      pause(BridgeLimits.agentUnregisterPollSeconds)
      waited += BridgeLimits.agentUnregisterPollSeconds
    }
    try register(agent)
  }
}

#if canImport(ServiceManagement)
public final class SMAppServiceAgents: AgentService {
  public init() {}
  private func svc(_ a: BridgeAgent) -> SMAppService { SMAppService.agent(plistName: a.plistName) }

  public func register(_ agent: BridgeAgent) throws {
    let s = svc(agent)
    if s.status == .enabled { return }
    try s.register()
  }

  public func unregister(_ agent: BridgeAgent) throws {
    let s = svc(agent)
    if s.status == .notRegistered || s.status == .notFound { return }
    try s.unregister()
  }

  public func isRegistered(_ agent: BridgeAgent) -> Bool {
    let st = svc(agent).status
    return st == .enabled || st == .requiresApproval
  }

  public func stillEnabled(_ agent: BridgeAgent) -> Bool { svc(agent).status == .enabled }

  public func needsApproval() -> Bool {
    BridgeAgent.allCases.contains { svc($0).status == .requiresApproval }
  }
}
#endif

/// Runs a command and returns its exit status + stdout (launchctl only).
public protocol CommandRunner: Sendable {
  func run(_ path: String, _ args: [String]) -> (status: Int32, output: String)
}

public struct ProcessRunner: CommandRunner {
  public init() {}
  public func run(_ path: String, _ args: [String]) -> (status: Int32, output: String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return (Launchctl.spawnFailedStatus, "") }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (p.terminationStatus, String(decoding: data, as: UTF8.self))
  }
}

/// `launchctl print gui/<uid>/<label>`: exit 0 = loaded (113 = not found).
public struct Launchctl: Sendable {
  public let runner: CommandRunner
  public let uid: UInt32
  /// pid -> executable path (proc_pidpath). `ps -o comm=` prints the bare argv0 for these jobs, never a path.
  public let pidPath: @Sendable (Int32) -> String?
  public init(runner: CommandRunner = ProcessRunner(), uid: UInt32 = getuid(),
              pidPath: @escaping @Sendable (Int32) -> String? = Launchctl.executablePath) {
    self.runner = runner
    self.uid = uid
    self.pidPath = pidPath
  }

  /// Darwin libproc: the running pid's executable path, nil when the pid is gone or not ours to read.
  public static func executablePath(pid: Int32) -> String? {
    var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    return n > 0 ? String(cString: buf) : nil
  }

  public func print(_ label: String) -> (status: Int32, output: String) {
    runner.run("/bin/launchctl", ["print", "gui/\(uid)/\(label)"])
  }

  public func isLoaded(_ label: String) -> Bool { print(label).status == 0 }

  /// B1: true only when launchctl ran and said the job is not loaded; a spawn failure (127) is unknown.
  public func isKnownNotLoaded(_ label: String) -> Bool { knownNotLoadedStatus(label) != nil }

  /// k37: the launchctl exit status when it ran and said not loaded (logged with the restart it causes), else nil.
  public func knownNotLoadedStatus(_ label: String) -> Int32? {
    let s = print(label).status
    return s != 0 && s != Self.spawnFailedStatus ? s : nil
  }

  /// ProcessRunner's status when /bin/launchctl could not be spawned.
  public static let spawnFailedStatus: Int32 = 127

  /// True when the job is `state = running` and its program lives inside `bundlePath`.
  /// A plain job prints `program = /abs/path`; an SMAppService BundleProgram job prints only
  /// `program identifier = Contents/MacOS/x (mode: 2)` (relative, no bundle), so its running pid's
  /// executable path is read instead (proc_pidpath; `ps -o comm=` gives only the argv0 name).
  public func isRunning(_ label: String, inside bundlePath: String) -> Bool {
    let r = print(label)
    guard r.status == 0 else { return false }
    var running = false
    var program: String?
    var bundleProgram = false
    var pid: String?
    for raw in r.output.split(separator: "\n") {
      let line = raw.trimmingCharacters(in: .whitespaces)
      if line == "state = running" { running = true }
      if line.hasPrefix("program = ") { program = String(line.dropFirst("program = ".count)) }
      if line.hasPrefix("program identifier = ") { bundleProgram = true }
      if line.hasPrefix("pid = ") { pid = String(line.dropFirst("pid = ".count)) }
    }
    guard running else { return false }
    let root = bundlePath.hasSuffix("/") ? bundlePath : bundlePath + "/"
    if let program { return program.hasPrefix(root) }
    guard bundleProgram, let pid, let n = Int32(pid), let exe = pidPath(n) else { return false }
    return exe.hasPrefix(root)
  }
}
