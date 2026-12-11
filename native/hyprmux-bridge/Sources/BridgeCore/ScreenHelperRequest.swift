import Foundation

/// p56 S4g: the Screen Recording ask goes through the process that captures.
///
/// After S4f removed every legacy capture, CGRequestScreenCaptureAccess in the menu app showed no prompt and System
/// Settings › Screen Recording listed "No Items". The capturing process is the screen helper hm-screen-stream
/// (ScreenCaptureKit). So the menu / checklist ask runs `hm-screen-stream --request`: SCShareableContent.current
/// (registers the Bridge in the list and prompts, without the legacy-API "bypass the private window picker" alert)
/// plus CGRequestScreenCaptureAccess, in that one process. The helper is found the way the runtime finds it
/// (dirname(executable)/hm-screen-stream, Contents/MacOS in the bundle) and runs as a child of the Bridge bundle,
/// so the responsible app TCC charges is HyprMux Bridge. No capture (D253): --request never starts a stream.
public enum ScreenHelperRequest {
  public static let helperName = "hm-screen-stream"
  public static let requestArgs = ["--request"]
  /// The menu app waits this long for the helper before opening the Settings pane anyway.
  public static let waitSeconds: TimeInterval = 8

  /// Same lookup as the runtime (lib/screen-stream.js helperLookup): next to the running executable.
  public static func helperPath(executablePath: String?) -> String? {
    guard let e = executablePath, !e.isEmpty else { return nil }
    return ((e as NSString).deletingLastPathComponent as NSString).appendingPathComponent(helperName)
  }
}

/// Runs one helper invocation; `done` gets the exit code (nil = could not start or timed out), on the main queue
/// for the live runner.
public protocol ScreenHelperRunner {
  func run(_ bin: String, _ args: [String], timeout: TimeInterval, done: @escaping (Int32?) -> Void)
}

/// The real runner: a child Process of the menu app (so the Bridge bundle is the responsible app).
public struct ProcessScreenHelperRunner: ScreenHelperRunner {
  public init() {}
  public func run(_ bin: String, _ args: [String], timeout: TimeInterval, done: @escaping (Int32?) -> Void) {
    let lock = NSLock()
    var finished = false
    let finish: (Int32?) -> Void = { code in
      lock.lock(); let first = !finished; finished = true; lock.unlock()
      if first { DispatchQueue.main.async { done(code) } }
    }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: bin)
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    p.terminationHandler = { finish($0.terminationStatus) }
    do { try p.run() } catch { finish(nil); return }
    // The helper keeps running past the wait (a prompt may be up); the pane opens anyway.
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { finish(nil) }
  }
}

/// PermissionProbe for the menu app: status and the Accessibility ask stay in-process; the Screen Recording ask runs
/// the screen helper. A missing helper (dev build without it) falls back to the in-process ask.
public final class HelperPermissionProbe: PermissionProbe {
  let base: PermissionProbe
  let helperPath: String?
  let exists: (String) -> Bool
  let runner: ScreenHelperRunner
  let log: (String, [(String, String?)]) -> Void

  public init(base: PermissionProbe, helperPath: String?, runner: ScreenHelperRunner = ProcessScreenHelperRunner(),
              exists: @escaping (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
              log: @escaping (String, [(String, String?)]) -> Void = { _, _ in }) {
    self.base = base; self.helperPath = helperPath; self.runner = runner; self.exists = exists; self.log = log
  }

  public func status() -> PermissionStatus { base.status() }

  public func request(_ p: RemoteDesktopPermission) { request(p) {} }

  public func request(_ p: RemoteDesktopPermission, then done: @escaping () -> Void) {
    guard p == .screenRecording, let bin = helperPath, exists(bin) else {
      if p == .screenRecording { log("screen-request", [("via", "menu-app"), ("reason", "helper_missing")]) }
      base.request(p)
      done()
      return
    }
    log("screen-request", [("via", ScreenHelperRequest.helperName)])
    runner.run(bin, ScreenHelperRequest.requestArgs, timeout: ScreenHelperRequest.waitSeconds) { [log] code in
      log("screen-request-done", [("exit", code.map(String.init) ?? "none")])
      done()
    }
  }
}

extension PermissionProbe {
  /// Ask, then continue (open the pane). Probes that ask out of process override this through HelperPermissionProbe.
  public func requestThen(_ p: RemoteDesktopPermission, _ done: @escaping () -> Void) {
    if let h = self as? HelperPermissionProbe { h.request(p, then: done) } else { request(p); done() }
  }
}

extension RemoteDesktopPermissions {
  /// Menu "Allow Screen Recording…": ask through the capturing process, then open the pane. "Allow Accessibility…"
  /// keeps opening the pane only.
  public static func menuAllow(_ p: RemoteDesktopPermission, probe: PermissionProbe, open: @escaping (URL) -> Void) {
    let url = settingsURL(p)
    guard p == .screenRecording else { open(url); return }
    probe.requestThen(p) { open(url) }
  }
}
