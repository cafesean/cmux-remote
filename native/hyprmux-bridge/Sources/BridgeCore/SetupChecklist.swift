import Foundation

/// p56 S4: the first-run setup checklist (specs D5, D5a-c). Pure: the menu app reads the live state, this file
/// decides the rows, the current step and the one primary button. Order is fixed.
public enum SetupStepID: String, CaseIterable, Equatable, Sendable {
  case cmux, background, screenRecording, accessibility, signIn, connect
}

/// D3/D3a: installed is not ready. ready = GET /api/cmux/tree answered 200.
public enum CmuxRowState: Equatable, Sendable {
  case notInstalled
  /// code = the server's reply code when it answered (e.g. 502), nil when it did not answer.
  case installedNotReady(code: Int?)
  case ready

  public static func from(installed: Bool, treeStatus: Int?) -> CmuxRowState {
    guard installed else { return .notInstalled }
    return treeStatus == 200 ? .ready : .installedNotReady(code: treeStatus)
  }
}

/// D5a row states for Screen Recording and Accessibility.
public enum PermissionRowState: Equatable, Sendable {
  case granted, notAsked, askedOff, skipped, restricted

  public static func from(granted: Bool, asked: Bool, skipped: Bool, restricted: Bool) -> PermissionRowState {
    if granted { return .granted }
    if restricted { return .restricted }
    if skipped { return .skipped }
    return asked ? .askedOff : .notAsked
  }
}

/// D5c: step 6.
public enum ConnectRowState: Equatable, Sendable {
  case idle, inFlight, failed(String), shown
}

public enum SetupAction: Equatable, Sendable {
  case getCmux, openCmux, openLoginItems
  case turnOn(RemoteDesktopPermission)
  case openSettings(RemoteDesktopPermission)
  case skip(RemoteDesktopPermission)
  case signIn, connect
}

public enum SetupStepStatus: Equatable, Sendable { case done, current, later, skipped }

public struct SetupStep: Equatable, Sendable {
  public var id: SetupStepID
  public var title: String
  public var detail: String?
  public var status: SetupStepStatus
  /// The one labelled primary button (only on the current step, plus a skipped permission's "Turn On").
  public var primary: (title: String, action: SetupAction)?
  public var secondary: (title: String, action: SetupAction)?

  public static func == (a: SetupStep, b: SetupStep) -> Bool {
    a.id == b.id && a.title == b.title && a.detail == b.detail && a.status == b.status
      && a.primary?.title == b.primary?.title && a.primary?.action == b.primary?.action
      && a.secondary?.title == b.secondary?.title && a.secondary?.action == b.secondary?.action
  }
}

public struct SetupState: Equatable, Sendable {
  public var cmux: CmuxRowState
  /// nil until the agents registered (the poll has not answered yet).
  public var background: StartAtLoginStep?
  public var screenRecording: PermissionRowState
  public var accessibility: PermissionRowState
  public var signedIn: Bool
  public var connect: ConnectRowState
  public init(cmux: CmuxRowState, background: StartAtLoginStep?, screenRecording: PermissionRowState,
              accessibility: PermissionRowState, signedIn: Bool, connect: ConnectRowState) {
    self.cmux = cmux; self.background = background; self.screenRecording = screenRecording
    self.accessibility = accessibility; self.signedIn = signedIn; self.connect = connect
  }
}

public enum SetupChecklist {
  public static let windowTitle = "Set Up HyprMux Bridge"
  public static let heading = "Set up this Mac"
  public static let intro = "Six steps. Each button opens the right place; come back here after each one."
  public static let menuTitle = "Set Up…"
  public static let skipTitle = "Skip"
  public static let skipNote = "Remote Desktop won't work until this is on"
  public static let restrictedText = "Your Mac's administrator controls this setting"

  static let accessibilityTitleAxOverride = "Accessibility — add HyprMux Bridge in System & App Protection Override"

  /// p58 U13: on macOS 27 the Accessibility row names the Override flow (SetupProblems picks the version).
  static func permissionTitle(_ p: RemoteDesktopPermission, macOSMajor: Int) -> String {
    if p == .screenRecording { return "Screen Recording — turn on HyprMux Bridge" }
    return SetupProblems.usesAxOverride(macOSMajor: macOSMajor) ? accessibilityTitleAxOverride : "Accessibility — turn on HyprMux Bridge"
  }

  static func askedOffDetail(_ p: RemoteDesktopPermission, macOSMajor: Int) -> String {
    p == .accessibility && SetupProblems.usesAxOverride(macOSMajor: macOSMajor)
      ? SetupProblems.axOverrideStep : "Turn on the switch for HyprMux Bridge"
  }

  /// Done or out of the way (skipped / restricted never block sign-in and connect, D5a).
  static func passed(_ p: PermissionRowState) -> Bool { p == .granted || p == .skipped || p == .restricted }

  public static func done(_ id: SetupStepID, _ s: SetupState) -> Bool {
    switch id {
    case .cmux: return s.cmux == .ready
    case .background: return s.background?.done == true
    case .screenRecording: return s.screenRecording == .granted
    case .accessibility: return s.accessibility == .granted
    case .signIn: return s.signedIn
    case .connect: return s.connect == .shown
    }
  }

  static func skipped(_ id: SetupStepID, _ s: SetupState) -> Bool {
    switch id {
    case .screenRecording: return s.screenRecording == .skipped || s.screenRecording == .restricted
    case .accessibility: return s.accessibility == .skipped || s.accessibility == .restricted
    default: return false
    }
  }

  /// The first step that is neither done nor skipped; nil when everything is.
  public static func current(_ s: SetupState) -> SetupStepID? {
    SetupStepID.allCases.first { !done($0, s) && !skipped($0, s) }
  }

  public static func steps(_ s: SetupState,
                           macOSMajor: Int = ProcessInfo.processInfo.operatingSystemVersion.majorVersion) -> [SetupStep] {
    let cur = current(s)
    return SetupStepID.allCases.map { id in
      let status: SetupStepStatus = done(id, s) ? .done : (skipped(id, s) ? .skipped : (id == cur ? .current : .later))
      var step = SetupStep(id: id, title: "", detail: nil, status: status, primary: nil, secondary: nil)
      let isCur = status == .current
      switch id {
      case .cmux:
        switch s.cmux {
        case .notInstalled:
          step.title = "cmux is needed to run your terminals"
          if isCur { step.primary = ("Get cmux", .getCmux) }
        case .installedNotReady(let code):
          step.title = "Open cmux so HyprMux Bridge can reach it"
          step.detail = code.map { "cmux didn't answer (\($0))" }
          if isCur { step.primary = ("Open cmux", .openCmux) }
        case .ready:
          step.title = "cmux is installed"
        }
      case .background:
        step.title = "Run in the background at login"
        if s.background?.action == .openSettings {
          step.detail = "Turn on HyprMux Bridge in Login Items"
          if isCur { step.primary = ("Open Login Items", .openLoginItems) }
        } else if s.background == nil, isCur {
          step.detail = "Starting…"
        }
      case .screenRecording, .accessibility:
        let p: RemoteDesktopPermission = id == .screenRecording ? .screenRecording : .accessibility
        let r = id == .screenRecording ? s.screenRecording : s.accessibility
        step.title = permissionTitle(p, macOSMajor: macOSMajor)
        switch r {
        case .granted: break
        case .restricted: step.detail = restrictedText
        case .skipped:
          step.detail = "Off — " + skipNote
          step.primary = ("Turn On", .turnOn(p))
        case .notAsked:
          if isCur { step.primary = ("Turn On", .turnOn(p)); step.secondary = (skipTitle, .skip(p)) }
        case .askedOff:
          step.detail = askedOffDetail(p, macOSMajor: macOSMajor)
          if isCur { step.primary = ("Open Settings", .openSettings(p)); step.secondary = (skipTitle, .skip(p)) }
        }
      case .signIn:
        step.title = "Sign in"
        if isCur { step.primary = ("Sign In", .signIn) }
      case .connect:
        step.title = "Connect a Device"
        switch s.connect {
        case .inFlight: step.detail = "Starting…"
        case .failed(let why):
          step.detail = why
          if isCur { step.primary = ("Try Again", .connect) }
        case .idle: if isCur { step.primary = ("Connect a Device", .connect) }
        case .shown: break
        }
      }
      return step
    }
  }

  /// D5c: step 6 starts by itself once per window open, only when cmux, background and sign-in are done, both
  /// permissions are done or skipped, and no attempt is running. The 5 s re-check never calls this with
  /// startedThisOpen false after the first start, so it never starts a second connect.
  public static func shouldAutoConnect(_ s: SetupState, startedThisOpen: Bool) -> Bool {
    guard !startedThisOpen, s.connect == .idle else { return false }
    return done(.cmux, s) && done(.background, s) && done(.signIn, s)
      && passed(s.screenRecording) && passed(s.accessibility)
  }

  /// Show the window at launch iff setup-done is absent (after the upgrade check below).
  public static func autoShow(setupDone: Bool) -> Bool { !setupDone }

  /// Upgrades: an install already in use (devices.json lists >= 1 device, or last-tunnel.json exists) gets
  /// setup-done silently and no window.
  public static func alreadyInUse(devicesJSON: Data?, lastTunnelExists: Bool) -> Bool {
    if lastTunnelExists { return true }
    guard let d = devicesJSON, let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
          let list = j["devices"] as? [Any] else { return false }
    return !list.isEmpty
  }

  /// D5b: Screen Recording counts as on only when the Bridge's own capture succeeded (screenTruth), never on the
  /// menu app's preflight. nil / unknown / denied = not done.
  public static func screenGranted(_ truth: BridgeScreenTruth?) -> Bool { truth?.capture == .granted }
}

/// Per-permission asked / skipped memory for the checklist (one small JSON file in the state dir).
public struct SetupProgress: Codable, Equatable, Sendable {
  public var asked: [String] = []
  public var skipped: [String] = []
  public init() {}

  public func wasAsked(_ p: RemoteDesktopPermission) -> Bool { asked.contains(p.rawValue) }
  public func wasSkipped(_ p: RemoteDesktopPermission) -> Bool { skipped.contains(p.rawValue) }
  public mutating func markAsked(_ p: RemoteDesktopPermission) { if !wasAsked(p) { asked.append(p.rawValue) } }
  public mutating func skip(_ p: RemoteDesktopPermission) { if !wasSkipped(p) { skipped.append(p.rawValue) } }
  public mutating func unskip(_ p: RemoteDesktopPermission) { skipped.removeAll { $0 == p.rawValue } }

  public static func load(_ path: String) -> SetupProgress {
    FileManager.default.contents(atPath: path).flatMap { try? JSONDecoder().decode(SetupProgress.self, from: $0) }
      ?? SetupProgress()
  }

  public func save(_ path: String) {
    try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent,
                                             withIntermediateDirectories: true)
    if let d = try? JSONEncoder().encode(self) { FileManager.default.createFile(atPath: path, contents: d) }
  }
}

/// D5b: Turn On asks first (system prompt), records it, then opens the pane; a second press only opens the pane.
/// S4g: the Screen Recording ask runs in the screen helper (HelperPermissionProbe); the pane opens once it returns.
public enum SetupPermissionFlow {
  public static func turnOn(_ p: RemoteDesktopPermission, progress: inout SetupProgress, probe: PermissionProbe,
                            marker: SetupMarker, open: @escaping (URL) -> Void) {
    progress.unskip(p)
    let url = RemoteDesktopPermissions.settingsURL(p)
    if !progress.wasAsked(p) {
      progress.markAsked(p)
      marker.markAsked()
      probe.requestThen(p) { open(url) }
      return
    }
    open(url)
  }
}

/// D5c: one connect attempt at a time; setup-done is written only when a usable code (.link) was shown.
public struct SetupConnectGate: Sendable {
  public private(set) var inFlight = false
  public let marker: SetupMarker
  public init(marker: SetupMarker) { self.marker = marker }

  /// true = start connectDevice() now.
  public mutating func begin() -> Bool {
    if inFlight { return false }
    inFlight = true
    return true
  }

  /// The row state after an attempt. Writes setup-done on .link only.
  public mutating func finish(_ result: PairingStart?, status: String) -> ConnectRowState {
    inFlight = false
    if case .link? = result { marker.markAsked(); return .shown }
    return .failed(status)
  }
}
