import AppKit
import AuthenticationServices
import CoreImage
import BridgeCore

// HyprMux Bridge: menu bar UI (default) or the headless `--core` LaunchAgent.
// Quit ends only the menu bar process; registered agents (core included) keep running.

let paths = BridgePaths.current()
let state = BridgeState(paths: paths)
let launchctl = Launchctl()
let legacy = LegacyGuard(launchctl: launchctl, launchAgentsDir: paths.launchAgentsDir)
let agents = SMAppServiceAgents()
let coordinator = AgentCoordinator(agents: agents, legacy: legacy, state: state)
/// p56 S3: the menu app as a login item; registered once on first run.
let mainAppLoginItem = SMAppServiceMainApp()
let loginItemMarker = SetupMarker(path: paths.stateDir + "/login-item-registered")
let bundleVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"

func serverPort() -> Int { Int(state.readEnv()["PORT"] ?? "") ?? 0 }

/// Build setting HYPRMUX_HUB_CLIENT_ID (Info.plist key); empty hides sign-in.
let hubClientId = Bundle.main.object(forInfoDictionaryKey: "HyprMuxHubClientID") as? String ?? ""
let clock = SystemClock()
// p56 S4g: Screen Recording is asked by the capturing process (hm-screen-stream --request, next to this executable).
let permissionProbe = HelperPermissionProbe(
  base: SystemPermissionProbe(),
  helperPath: ScreenHelperRequest.helperPath(executablePath: Bundle.main.executablePath),
  log: { CoreLog.append($0, $1, logsDir: paths.logsDir) })
let permissionMarker = SetupMarker(path: paths.stateDir + "/remote-desktop-setup-asked")
// p56 S4: written only when Connect a Device showed a usable code (specs D5c).
let setupDoneMarker = SetupMarker(path: paths.stateDir + "/setup-done")
let setupProgressPath = paths.stateDir + "/setup-progress.json"
let cmuxProbe = LiveCmuxProbe.live()
// p56 S2b: presence of CMUX_SOCKET_PASSWORD in the Bridge env file, by key name only (the value is never logged).
let cmuxAccess = CmuxAccess(host: LiveCmuxAccessHost(), hasSocketPassword: {
  !(state.readEnv()["CMUX_SOCKET_PASSWORD"] ?? "").isEmpty
})

func makeSession() -> BridgeSession? { try? makeSessionThrowing() }

/// B4: throws the Keychain error so core can log the reason and retry.
func makeSessionThrowing() throws -> BridgeSession {
  let key = try InstallKeyStore(store: LoginKeychain()).loadOrCreate()
  let cfg = ConnectConfig(clientId: hubClientId)
  return BridgeSession(config: cfg, hub: HTTPHubTransport(base: URL(string: "https://hub.appmatic.io")!),
                       auth: HTTPHubTransport(base: URL(string: cfg.issuer)!), state: state,
                       owner: OwnerFiles(paths: paths, keychain: LoginKeychain()), coordinator: coordinator, agents: agents,
                       clock: clock, key: key)
}

/// CoreLog sink for BridgeCore helpers that take a logger.
func coreLog(_ event: String, _ fields: [(String, String?)]) { CoreLog.append(event, fields, logsDir: paths.logsDir) }

/// State dir + first-launch retire: no Keychain access.
func prepareFiles() {
  try? state.ensure()
  try? state.retireC3IfFirstLaunch()
}
/// RD2-h: the install-key read never shows UI; a read that would need it is unknown (logged, nothing minted).
func loadInstallKey() { InstallKeyStore(store: LoginKeychain()).loadLogged(log: coreLog) }
func prepareState() {
  prepareFiles()
  loadInstallKey()
}

/// HMX-212: the installed bundle is the bundle of record; a process that is not that copy never registers agents.
let bundleRecord = BundleOfRecord.live(runningVersion: bundleVersion)

/// Ask the installed bundle to restart every agent from itself (LaunchServices launch: outside this job's process
/// group, so it survives the core restart it performs).
func handOverToInstalled() { runOpen(BundleOfRecord.reconcileOpenArguments(bundlePath: bundleRecord.installedPath)) }

func runOpen(_ args: [String]) {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  p.arguments = args
  try? p.run()
  p.waitUntilExit()
}

/// B30-01: the feed is compared against the newer of this process and the installed bundle on disk.
func updateCheckCurrent() -> String {
  UpdateCheck.current(running: bundleVersion, installed: BundleSwap.onDiskVersion(bundlePath: bundleRecord.installedPath))
}

if CommandLine.arguments.contains(BundleOfRecord.reconcileArgument) {
  // One shot from the installed bundle: every required agent restarted from here, core last. RD2-h: agents first,
  // the Keychain (install key) only after them.
  exit(ReconcileRun.run(prepareFiles: prepareFiles, stale: { bundleRecord.selfIsStale() },
                        legacyLoaded: { !legacy.loadedLabels().isEmpty }, reconcile: { coordinator.reconcileFromInstalled() },
                        loadKey: loadInstallKey, version: bundleVersion, log: coreLog))
}

if CommandLine.arguments.contains("--core") {
  prepareState()
  // HMX-212: a core started from a copy that is no longer the installed bundle hands over at once; its launch
  // check would judge (and re-register) agents against its own stale bundle.
  let staleAtLaunch = bundleRecord.selfIsStale()
  if staleAtLaunch {
    CoreLog.append("bundle-handover", [("running", bundleVersion), ("at", "launch")], logsDir: paths.logsDir)
    handOverToInstalled()
  }
  let guardian = VersionGuard(coordinator: coordinator, state: state, launchctl: launchctl,
                              probe: LocalServerProbe(port: serverPort()), clock: SystemClock(),
                              bundleVersion: bundleVersion,
                              bundlePath: bundleRecord.installedPresent ? bundleRecord.installedPath : Bundle.main.bundlePath,
                              selfAgent: .core)
  var launchOutcome: VersionGuard.Outcome?
  if !staleAtLaunch {
    let outcome = guardian.runAtLaunch()
    launchOutcome = outcome
    let manifest = outcome == .updateDidNotStart ? UpdateCheck.fetch() : nil
    try? CoreStatus.from(outcome, version: bundleVersion, manifest: manifest, at: Date().timeIntervalSince1970)
      .write(to: paths.coreStatusPath)
  }
  // HMX23-05: once per version, LaunchServices forgets every other registered Bridge copy (Trash, old scratch
  // builds) so the Apps view shows one icon. Unregister only; off the core loop (lsregister -dump is slow).
  // After a clean start (bundle of record, launch check passed) the trashed Bridge copies each replace install
  // left are deleted; never the installed bundle or one a live process runs from. Undo for users: re-download the
  // previous release.
  let cleanStart = TrashCleanup.isCleanStart(staleAtLaunch: staleAtLaunch, installedPresent: bundleRecord.installedPresent,
                                             outcome: launchOutcome)
  DispatchQueue.global(qos: .utility).async {
    let bridgeID = Bundle.main.bundleIdentifier ?? BridgeAgent.bundleIdentifier
    let unregistered = LaunchServicesCleanup(io: SystemLSRegister(), bundleID: bridgeID,
                                             running: Bundle.main.bundlePath, version: bundleVersion,
                                             markerPath: paths.lsCleanupVersionPath, log: coreLog).runIfNewVersion()
    TrashCleanup(io: SystemTrashIO(), bundleID: bridgeID, trashDir: SystemTrashIO.trashDir,
                 installedPath: bundleRecord.installedPath, extraPaths: unregistered ?? [], log: coreLog)
      .run(cleanStart: cleanStart)
  }
  // Core loop: delete queue, token refresh 60 s before expiry, plan re-check (300 s), checkout poll (10 s),
  // agent heal (B1/B2), lazy token-endpoint discovery (B3), session build retry (B4). One pass every 10 s.
  let heal = CoreHeal(coordinator: coordinator, clock: clock, logsDir: paths.logsDir, record: bundleRecord,
                      selfAgent: .core, handover: handOverToInstalled)
  let loader = CoreSessionLoader<BridgeSession>(clock: clock, logsDir: paths.logsDir) { try makeSessionThrowing() }
  var started = false
  let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "core"))
  timer.schedule(deadline: .now(), repeating: CheckoutPoller.interval)
  timer.setEventHandler {
    // k123 + HMX-212: a replaced bundle (in place, or moved to the Trash) must not keep running old code. CoreHeal
    // judges against the installed bundle of record and hands over to it; it also restarts any required agent not
    // running from the installed bundle.
    heal.pass()
    if bundleRecord.selfIsStale() { return }
    guard let session = loader.current() else {
      if loader.shouldExit {
        CoreLog.append("core-exit", [("reason", "session_unavailable"), ("failures", String(loader.failures))], logsDir: paths.logsDir)
        exit(1)
      }
      return
    }
    if !started {
      started = true
      // An owner from an earlier version never created the hub app session (team gate): do it once now.
      session.refreshIfNeeded(tokenEndpoint: session.resolveTokenEndpoint())
      session.ensureHubSession()
    }
    session.coreTick(port: serverPort())
  }
  timer.resume()
  withExtendedLifetime(timer) { dispatchMain() }
}

/// The HyprMux logo as a template image (Contents/Resources); nil under a bare `swift run`.
let statusIcon: NSImage? = {
  guard let img = Bundle.main.image(forResource: MenuBarStatus.iconName) else { return nil }
  img.isTemplate = true
  img.size = NSSize(width: 18, height: 18)
  return img
}()

/// HMX23-04: the running Bridge behind AutoUpdater (settings file, screen-stream helper, feed, verified installer).
struct LiveAutoUpdateEnv: AutoUpdateEnv {
  func autoInstallEnabled() -> Bool { state.autoInstallOn }
  func liveSessionActive() -> Bool { ScreenStreamProbe().active() }
  func checkFeed() -> UpdateStatus { UpdateCheck.status(UpdateCheck.fetch(), current: updateCheckCurrent()) }
  func install(_ offer: UpdateOffer) -> Result<URL, UpdateInstallError> {
    let running = Bundle.main.bundleURL
    let dest = URL(fileURLWithPath: "/Applications").appendingPathComponent(running.lastPathComponent)
    return UpdateInstaller(io: SystemUpdateIO(), running: running, destination: dest, log: coreLog).install(offer)
  }
  func log(_ event: String, _ fields: [(String, String)]) { CoreLog.append(event, fields.map { ($0.0, Optional($0.1)) }, logsDir: paths.logsDir) }
}

final class MenuController: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate, ASWebAuthenticationPresentationContextProviding {
  /// B4: rebuilt on Sign In… when the first build failed (Keychain not readable yet).
  var session = makeSession()
  var authSession: ASWebAuthenticationSession?
  var accountText: String?

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { NSApp.windows.first ?? NSWindow() }

  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let menu = NSMenu()
  var statusText = "Starting"
  var noticeText: String?
  var coreNoticeURL: URL?
  var updateText: String?
  /// HMX23-02: an update install is running (one at a time).
  var updating = false
  /// HMX23-04: one install at a time across the manual Install and the automatic path.
  let updateGate = UpdateGate()
  lazy var autoScheduler = AutoUpdateScheduler(
    updater: AutoUpdater(env: LiveAutoUpdateEnv(), gate: updateGate),
    schedule: { d, work in DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + d, execute: work) },
    onOutcome: { [weak self] o in DispatchQueue.main.async { self?.autoUpdateDone(o) } })
  var timer: Timer?
  var permissions: PermissionStatus?
  var permissionWatcher = PermissionWatcher()
  var screenRecheck = ScreenGrantRecheck()
  /// p56 S4: the bridge's capture truth from the last checkPermissions() (the checklist ticks Screen Recording on it).
  var lastScreenTruth: BridgeScreenTruth?
  // p57 H6: health problems from GET /api/health (SetupProblemsWindow.swift).
  var setupProblemList: [HealthCheck] = []
  var allHealthChecks: [HealthCheck] = []
  var problemsWindow: NSWindow?
  var problemsView: SetupProblemsView?
  var healthAskedAt = Date.distantPast
  // p56 S4: setup checklist window state (SetupWindow.swift).
  var setupWindow: NSWindow?
  var setupRows: NSStackView?
  var setupTimer: Timer?
  var setupActiveObserver: NSObjectProtocol?
  var setupState: SetupState?
  var setupCmuxStatus: Int?
  var setupCmuxAccessTried = false
  var setupConnect: ConnectRowState = .idle
  var setupConnectStartedThisOpen = false
  var setupConnectGate = SetupConnectGate(marker: setupDoneMarker)
  var setupProgress = SetupProgress.load(setupProgressPath)
  var setupActions: [SetupAction] = []
  /// k126: the poll's launchctl / SMAppService / healthz work runs off the main thread, so Quit (menu item or
  /// `osascript ... to quit`, both served by the main run loop) is answered at once, even mid-update.
  lazy var poller = MenuPoller<PollOutcome>(work: { MenuController.pollWork() },
                                            deliver: { [weak self] r in DispatchQueue.main.async { self?.apply(r) } })

  override init() {
    super.init()
    if let icon = statusIcon {
      item.button?.image = icon
      item.button?.imagePosition = .imageOnly
    }
    updateButton()
    menu.delegate = self
    item.menu = menu
    prepareState()
    // p56 S3: the menu app starts at login (first run only; the agents register in the poll below).
    StartAtLogin.registerOnFirstRun(mainAppLoginItem, marker: loginItemMarker)
    poll()
    // Upgrade gap: a replaced bundle leaves the old core running; restart the agents once when versions differ.
    DispatchQueue.global().async { [weak self] in
      let d = UpgradeRestart.runAtMenuLaunch(probe: LocalServerProbe(port: serverPort()), coordinator: coordinator,
                                             bundleVersion: bundleVersion)
      if case .restart = d { DispatchQueue.main.async { self?.poll() } }
    }
    timer = Timer.scheduledTimer(withTimeInterval: LegacyGuard.pollInterval, repeats: true) { [weak self] _ in self?.poll() }
    // HMX23-04: "Updated to X" once after an automatic install; then the automatic checks (launch + interval + wake).
    if let line = AutoUpdateNotice.consume(markerPath: paths.updatedToPath, bundleVersion: bundleVersion) { updateText = line }
    autoScheduler.start()
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.autoScheduler.trigger(after: BridgeLimits.autoUpdateWakeDelaySeconds)
    }
    // p56 S4: the setup checklist asks for permissions now (no first-run TCC prompts here). An install already in
    // use (a paired device or a tunnel) gets setup-done silently; otherwise the checklist shows until a code was shown.
    LaunchSetup.run(self)
    // p56 D3a: once per login, open cmux in the background when installed and the Bridge cannot reach it.
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self else { return }
      let outcome = CmuxLoginOpen.run(LiveCmuxLoginEnv(owner: self))
      CoreLog.append("cmux-login-open", [("result", outcome.logValue)], logsDir: paths.logsDir)
    }
  }

  // MARK: Remote Desktop permissions (Screen Recording + Accessibility)
  //
  // TCC charges capture and input to the responsible process. hyprmux-runtime (which spawns hm-screen-stream and
  // posts input) runs as an SMAppService BundleProgram agent inside this bundle, so macOS lists the grant under
  // HyprMux Bridge (com.hyprmux.bridge), the same identity as this menu app: asking here grants the Bridge.

  /// Re-reads both grants (menu open; no polling). A grant that just appeared restarts server + bridge once,
  /// through the SMAppService path (never launchctl), so capture works without quitting anything.
  func checkPermissions() {
    // 0.3.1: the menu line trusts the bridge's real capture result, not this process's preflight.
    let truth = loopback()?.screenTruth()
    lastScreenTruth = truth
    let local = permissionProbe.status()
    let now = RemoteDesktopPermissions.menuStatus(bridge: truth, localAccessibility: local.accessibility)
    permissions = now
    // p56 S4: deny-then-grant. The bridge keeps its first capture result; this process's preflight sees the new grant,
    // so restart the capturing agents once and let the fresh bridge re-probe (the row ticks on its truth only).
    if screenRecheck.observe(localPreflight: local.screenRecording, bridge: truth) {
      permissionWatcher.noteRestarted(.screenRecording)
      CoreLog.append("screen-grant-recheck-restart", [], logsDir: paths.logsDir)
      DispatchQueue.global().async { [weak self] in
        guard legacy.loadedLabels().isEmpty else { return }
        _ = coordinator.reregisterRequired(skipping: RemoteDesktopPermissions.restartSkipping, caller: "screen_grant_recheck")
        DispatchQueue.main.async { self?.poll() }
      }
      return
    }
    guard permissionWatcher.observe(now) else { return }
    CoreLog.append("permission-granted-restart", [("screen", now.screenRecording ? "1" : "0"),
                                                  ("ax", now.accessibility ? "1" : "0")], logsDir: paths.logsDir)
    DispatchQueue.global().async { [weak self] in
      guard legacy.loadedLabels().isEmpty else { return }
      _ = coordinator.reregisterRequired(skipping: RemoteDesktopPermissions.restartSkipping, caller: "permission_granted")
      DispatchQueue.main.async { self?.poll() }
    }
  }

  /// Request seam kept for the checklist era (F3): neither launch nor sign-in calls it any more (p56 S4/S4d);
  /// the setup checklist asks per row.
  func runPermissionSetup(_ trigger: PermissionSetupTrigger) {
    let asks = RemoteDesktopPermissions.setupRequests(permissionProbe.status(), trigger: trigger,
                                                      askedBefore: permissionMarker.exists)
    if trigger == .firstRun { permissionMarker.markAsked() }
    guard !asks.isEmpty else { return }
    NSApp.activate(ignoringOtherApps: true)
    for p in asks { permissionProbe.request(p) }
  }

  func openPermissionPane(_ p: RemoteDesktopPermission) { NSWorkspace.shared.open(RemoteDesktopPermissions.settingsURL(p)) }

  /// k95: pick the folder files dropped into a session are saved to; saved as UPLOAD_DIR, then the daemon restarts
  /// so it takes the new folder (the server and tunnel keep running).
  func chooseUploadFolder() {
    let panel = NSOpenPanel()
    panel.title = "Upload Folder"
    panel.message = "Files you drop into a HyprMux session are saved here."
    panel.prompt = "Use Folder"
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.allowsMultipleSelection = false
    panel.directoryURL = URL(fileURLWithPath: state.uploadDir())
    NSApp.activate(ignoringOtherApps: true)
    guard panel.runModal() == .OK, let url = panel.url else { return }
    do {
      try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
      try state.setUploadDir(url.path)
      try agents.restart(.daemon)
    } catch {
      let a = NSAlert()
      a.messageText = "Couldn't use that folder"
      a.informativeText = "\(error)"
      a.runModal()
    }
  }

  /// p45 S7 (D11): pick this Mac's session task-file folder; saved as HYPERMUX_TASKS_DIR, then the daemon restarts
  /// so the node Bridge reads it (server and tunnel keep running). An invalid pick alerts; nothing written, no restart.
  /// The path is never logged.
  func chooseTasksFolder() {
    let panel = NSOpenPanel()
    panel.title = "Session Tasks Folder"
    panel.message = "The folder of this Mac's session task files, for the session outline. Add `parent: <name>` to a session's task file to nest it under that session (or line) in the outline."
    panel.prompt = "Use Folder"
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = false
    panel.allowsMultipleSelection = false
    if let d = state.tasksDir() { panel.directoryURL = URL(fileURLWithPath: d) }
    NSApp.activate(ignoringOtherApps: true)
    guard panel.runModal() == .OK, let url = panel.url else { return }
    do {
      try state.setTasksDir(url.path)
      try agents.restart(.daemon)
    } catch {
      let a = NSAlert()
      a.messageText = "Couldn't use that folder"
      a.informativeText = "\(error)"
      a.runModal()
    }
  }

  /// p45 S7: Clear removes the HYPERMUX_TASKS_DIR line, then the daemon restarts.
  func clearTasksFolder() {
    do {
      try state.clearTasksDir()
      try agents.restart(.daemon)
    } catch {
      let a = NSAlert()
      a.messageText = "Couldn't clear the session tasks folder"
      a.informativeText = "\(error)"
      a.runModal()
    }
  }

  struct PollOutcome {
    let phase: AgentCoordinator.Phase; let needsApproval: Bool; let healthy: Bool
    /// p56 S3: menu app + required agents start at login; nil until the agents registered.
    var startAtLogin: StartAtLoginStep? = nil
  }
  var startAtLogin: StartAtLoginStep?

  /// Never blocks: the work runs on the poller's queue and lands in apply(_:) on main.
  func poll() { poller.request() }

  /// Poll queue only (launchctl prints, SMAppService calls, up to 2 s healthz wait).
  static func pollWork() -> PollOutcome {
    let phase = coordinator.tick()
    guard case .registered = phase else { return PollOutcome(phase: phase, needsApproval: false, healthy: false) }
    let approval = agents.needsApproval()
    let step = StartAtLogin.step(mainApp: mainAppLoginItem, required: coordinator.required, agentStatus: agents.status)
    return PollOutcome(phase: phase, needsApproval: approval, healthy: approval ? false : healthOK(), startAtLogin: step)
  }

  func apply(_ r: PollOutcome) {
    refreshHealth()
    startAtLogin = r.startAtLogin
    switch r.phase {
    case .waitingForLegacy:
      statusText = "Stopped"
      noticeText = LegacyGuard.message
    case .registered:
      noticeText = nil
      statusText = r.needsApproval ? "Needs approval" : (r.healthy ? "Online" : "Starting")
    case .failed(let why):
      statusText = "Stopped"
      noticeText = why
    }
    updateButton()
  }

  /// k126: every quit path (menu item, `osascript ... to quit`, logout) ends here: stop polling first so no late
  /// poll re-registers agents an updater is stopping. Agents keep running (see the header note).
  func applicationWillTerminate(_ notification: Notification) {
    timer?.invalidate()
    poller.stop()
  }

  /// Logo only; the status goes to the tooltip (and the first menu line). Not Online draws the logo dimmed.
  func updateButton() {
    guard let b = item.button else { return }
    b.toolTip = MenuBarStatus.toolTip(statusText)
    b.appearsDisabled = MenuBarStatus.dimmed(statusText)
    if statusIcon == nil { b.title = MenuBarStatus.fallbackTitle(statusText) }
    else { b.title = MenuBarStatus.problemTitle(count: setupProblemList.count); b.imagePosition = .imageLeft }
  }

  /// Launching the app again while it runs (Finder, Spotlight, `open`) opens the menu, so it is reachable even
  /// when a full menu bar has pushed the item under the notch.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    DispatchQueue.main.async { [weak self] in self?.showMenu() }
    return false
  }

  func showMenu() {
    if let b = item.button, let w = b.window, let screen = w.screen,
       MenuBarStatus.isReachable(item: w.frame, screen: screen.frame,
                                 notchLeft: screen.auxiliaryTopLeftArea, notchRight: screen.auxiliaryTopRightArea) {
      b.performClick(nil)
    } else {
      NSApp.activate(ignoringOtherApps: true)
      menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
    }
  }

  static func healthOK() -> Bool {
    let port = serverPort()
    guard port > 0, let url = URL(string: "http://127.0.0.1:\(port)/healthz") else { return false }
    var ok = false
    let sem = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: URLRequest(url: url, timeoutInterval: 1)) { _, r, _ in
      ok = (r as? HTTPURLResponse)?.statusCode == 200
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 2)
    return ok
  }

  var menuActions: [MenuAction] = []

  func render(_ items: [MenuItem], into menu: NSMenu) {
    for it in items {
      switch it {
      case .separator: menu.addItem(.separator())
      case .info(let t, let tip):
        let mi = NSMenuItem(title: t, action: nil, keyEquivalent: "")
        mi.isEnabled = false
        mi.toolTip = tip
        menu.addItem(mi)
      case .prominent(let t, let a):
        let mi = NSMenuItem(title: t, action: #selector(performMenuAction(_:)), keyEquivalent: "")
        mi.target = self
        mi.tag = menuActions.count
        menuActions.append(a)
        mi.attributedTitle = NSAttributedString(string: t, attributes: [
          .font: NSFont.menuFont(ofSize: 0).withTraits(.bold), .foregroundColor: NSColor.controlAccentColor])
        if let img = NSImage(systemSymbolName: MenuModel.upgradeSymbol, accessibilityDescription: nil) {
          mi.image = img.withSymbolConfiguration(.init(paletteColors: [.white, .controlAccentColor]))
        }
        menu.addItem(mi)
      case .action(let t, let a, let checked):
        let mi = NSMenuItem(title: t, action: #selector(performMenuAction(_:)), keyEquivalent: MenuModel.keyEquivalent(a))
        mi.target = self
        mi.tag = menuActions.count
        menuActions.append(a)
        mi.state = checked ? .on : .off
        menu.addItem(mi)
      case .submenu(let t, let sub):
        let mi = NSMenuItem(title: t, action: nil, keyEquivalent: "")
        let m = NSMenu(title: t)
        render(sub, into: m)
        mi.submenu = m
        menu.addItem(mi)
      }
    }
  }

  func menuInput() -> MenuInput {
    var problems: [String] = []
    if let n = noticeText { problems.append(n) }
    let s = session
    let signedIn = s?.ownerSub != nil && s?.needsSignIn != true
    if let s, s.config.signInVisible {
      if !signedIn, let why = accountText { problems.append(why) }
      switch s.tunnelState {
      case .fairUse?: problems.append(TunnelState.fairUseText)
      case .unreachable?: problems.append(TunnelState.unreachableText)
      case .limit?: problems.append("Free plan: 1 machine")
      default: break
      }
      if s.queue.hasPending { problems.append(TunnelDeleteQueue.pendingText) }
    }
    if let u = updateText { problems.append(u) }
    let core = MenuNotice.from(CoreStatus.read(from: paths.coreStatusPath), bundleVersion: bundleVersion)
    coreNoticeURL = core?.url
    return MenuInput(status: statusText, hostname: state.phoneAccessOn ? state.readLastTunnel()?.hostname : nil,
                     signInVisible: s?.config.signInVisible ?? false, signedIn: signedIn, email: s?.accountEmail, plan: s?.plan,
                     canManagePlan: s?.canManagePlan ?? false, problems: problems, notice: core?.text, noticeOpens: core?.url != nil,
                     remoteAccessOn: state.phoneAccessOn, version: bundleVersion,
                     optionHeld: NSEvent.modifierFlags.contains(.option), permissions: permissions,
                     tasksFolderSet: state.tasksDir() != nil, startAtLogin: startAtLogin,
                     setupProblems: setupProblemList.count, unlockSwitch: unlock.state, unlockDetail: unlockDetail(unlock),
                     fillSwitch: FillSwitch.read(path: fillSwitchPath).state)
  }

  // MARK: p58 U6 "Allow Unlock from iPad" (the file Node reads, lib/unlock-run.js readSwitch; re-read on every open)

  var unlockSwitchPath: String { UnlockSwitch.path(home: paths.home) }
  var unlock: UnlockSwitchRecord { UnlockSwitch.read(path: unlockSwitchPath) }
  func unlockDetail(_ r: UnlockSwitchRecord) -> String? {
    UnlockSwitch.detailLine(r, enabledByName: UnlockSwitch.deviceName(id: r.enabledBy,
                                                                      devicesJSON: FileManager.default.contents(atPath: paths.devicesPath)))
  }
  func toggleUnlockFromIPad() {
    do {
      let r = try UnlockSwitch.toggle(path: unlockSwitchPath)
      coreLog("unlock-switch", [("state", r.state.rawValue), ("by", "menu")])
    } catch {
      coreLog("unlock-switch", [("result", "write_failed")])
      alert("Could not change unlock from iPad", "The setting file could not be written. Try again, or use Copy Diagnostics.")
    }
    refreshSettings()
  }

  // MARK: p64 PF8 "Allow Password Fill from iPhone and iPad" (fill-switch.json beside unlock-switch.json; default off)

  var fillSwitchPath: String { FillSwitch.path(home: paths.home) }
  func toggleFillFromDevices() {
    do {
      let r = try FillSwitch.toggle(path: fillSwitchPath)
      coreLog("fill-switch", [("state", r.state.rawValue), ("by", "menu")])
    } catch {
      coreLog("fill-switch", [("result", "write_failed")])
      alert("Could not change password fill", "The setting file could not be written. Try again, or use Copy Diagnostics.")
    }
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    menuActions = []
    checkPermissions()
    render(MenuModel.items(menuInput()), into: menu)
  }

  func menuDidClose(_ menu: NSMenu) {
    // HMX23-04: the "Updated to X" line is shown once.
    if let u = updateText, u.hasPrefix(AutoUpdateNotice.line("")) { updateText = nil }
  }

  @objc func performMenuAction(_ sender: NSMenuItem) {
    guard sender.tag >= 0, sender.tag < menuActions.count else { return }
    switch menuActions[sender.tag] {
    case .signIn: signIn()
    case .connectDevice: connectDevice()
    case .devices: showDevices()
    case .toggleRemoteAccess: togglePhone()
    case .upgrade: upgrade()
    case .restart: restart()
    case .openLogs: openLogs()
    case .signOut: signOut()
    case .quit: quit()
    case .openNotice: openCoreNotice()
    case .managePlan: managePlan()
    case .stopBridge: stopBridge()
    case .checkUpdate: checkUpdate()
    case .allowScreenRecording:
      NSApp.activate(ignoringOtherApps: true)
      RemoteDesktopPermissions.menuAllow(.screenRecording, probe: permissionProbe) { NSWorkspace.shared.open($0) }
    case .allowAccessibility: openPermissionPane(.accessibility)
    case .chooseUploadFolder: chooseUploadFolder()
    case .chooseTasksFolder: chooseTasksFolder()
    case .clearTasksFolder: clearTasksFolder()
    case .openSettings: showSettings()
    case .openLoginItems: mainAppLoginItem.openSystemSettingsLoginItems()
    case .openSetup: showSetup()
    case .openSetupProblems: showSetupProblems()
    case .copyDiagnostics: copyDiagnostics()
    case .toggleUnlockFromIPad: toggleUnlockFromIPad()
    case .toggleFillFromDevices: toggleFillFromDevices()
    }
  }

  // MARK: Settings window (k236: General + Folders; HIG toolbar-tab Settings window, centered)

  var settingsWindow: NSWindow?
  var settingsActions: [SettingsAction] = []
  var settingsTabs: NSTabViewController?

  func settingsInput() -> SettingsInput {
    SettingsInput(remoteAccessOn: state.phoneAccessOn, version: bundleVersion, home: paths.home, uploadDir: state.uploadDir(),
                  uploadDirIsDefault: !state.uploadDirIsSet, tasksDir: state.tasksDir(), updateLine: updateText,
                  updating: updating || updateGate.isBusy, autoInstallOn: state.autoInstallOn,
                  openCmuxAtLoginOn: state.openCmuxAtLoginOn, unlockSwitch: unlock.state, unlockDetail: unlockDetail(unlock))
  }

  @objc func showSettings() {
    let selected = settingsTabs?.selectedTabViewItemIndex ?? 0
    let v = SettingsModel.view(settingsInput())
    settingsActions = []
    let tabs = NSTabViewController()
    tabs.tabStyle = .toolbar
    let general = NSTabViewItem(viewController: pane(generalRows(v)))
    general.label = v.sections[0]
    general.image = NSImage(systemSymbolName: "gearshape", accessibilityDescription: nil)
    let folders = NSTabViewItem(viewController: pane(folderRows(v)))
    folders.label = v.sections[1]
    folders.image = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
    tabs.addTabViewItem(general)
    tabs.addTabViewItem(folders)
    tabs.selectedTabViewItemIndex = min(selected, 1)
    settingsTabs = tabs
    let w: NSWindow
    if let existing = settingsWindow {
      w = existing
      w.contentViewController = tabs
    } else {
      w = NSWindow(contentViewController: tabs)
      w.styleMask = [.titled, .closable]
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.center()
      settingsWindow = w
    }
    NSApp.activate(ignoringOtherApps: true)
    w.makeKeyAndOrderFront(nil)
  }

  /// Re-render the open Settings window (after a change or an update check); no-op while it is closed.
  func refreshSettings() { if settingsWindow?.isVisible == true { showSettings() } }

  func pane(_ rows: [[NSView]]) -> NSViewController {
    let grid = NSGridView(views: rows)
    grid.rowSpacing = 10
    grid.columnSpacing = 12
    grid.column(at: 0).xPlacement = .trailing
    grid.translatesAutoresizingMaskIntoConstraints = false
    let vc = NSViewController()
    let root = NSView()
    root.addSubview(grid)
    NSLayoutConstraint.activate([
      grid.topAnchor.constraint(equalTo: root.topAnchor, constant: 20),
      grid.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -20),
      grid.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 20),
      grid.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -20),
      root.widthAnchor.constraint(greaterThanOrEqualToConstant: 520),
    ])
    vc.view = root
    return vc
  }

  func settingsButton(_ b: SettingsButton) -> NSButton {
    let btn = NSButton(title: b.title, target: self, action: #selector(performSettingsAction(_:)))
    btn.bezelStyle = .rounded
    btn.isEnabled = b.enabled
    btn.tag = settingsActions.count
    settingsActions.append(b.action)
    return btn
  }

  func small(_ s: String) -> NSTextField {
    let l = NSTextField(wrappingLabelWithString: s)
    l.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
    l.textColor = .secondaryLabelColor
    return l
  }

  func generalRows(_ v: SettingsView) -> [[NSView]] {
    let remote = NSButton(checkboxWithTitle: v.remoteAccessTitle, target: self, action: #selector(performSettingsAction(_:)))
    remote.state = v.remoteAccessOn ? .on : .off
    remote.tag = settingsActions.count
    settingsActions.append(.toggleRemoteAccess)
    var rows: [[NSView]] = [[NSTextField(labelWithString: "Remote access:"), remote],
                            [NSTextField(labelWithString: "Updates:"), autoInstallBox(v)],
                            [NSGridCell.emptyContentView, settingsButton(v.checkUpdates)],
                            [NSGridCell.emptyContentView, small(v.versionLine)]]
    if let u = v.updateLine { rows.append([NSGridCell.emptyContentView, small(u)]) }
    let cmux = NSButton(checkboxWithTitle: v.openCmuxAtLoginTitle, target: self, action: #selector(performSettingsAction(_:)))
    cmux.state = v.openCmuxAtLoginOn ? .on : .off
    cmux.tag = settingsActions.count
    settingsActions.append(.toggleOpenCmuxAtLogin)
    rows.append([NSTextField(labelWithString: "cmux:"), cmux])
    if let u = v.unlock {
      let box = NSButton(checkboxWithTitle: u.title, target: self, action: #selector(performSettingsAction(_:)))
      box.state = u.on ? .on : .off
      box.tag = settingsActions.count
      settingsActions.append(u.action)
      rows.append([NSTextField(labelWithString: "Unlock:"), box])
      rows.append([NSGridCell.emptyContentView, small(u.stateLine)])
    }
    return rows
  }

  func autoInstallBox(_ v: SettingsView) -> NSButton {
    let b = NSButton(checkboxWithTitle: v.autoInstallTitle, target: self, action: #selector(performSettingsAction(_:)))
    b.state = v.autoInstallOn ? .on : .off
    b.tag = settingsActions.count
    settingsActions.append(.toggleAutoInstall)
    return b
  }

  func folderRows(_ v: SettingsView) -> [[NSView]] {
    var rows: [[NSView]] = []
    for f in v.folders {
      let path = NSTextField(labelWithString: f.path)
      path.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
      path.lineBreakMode = .byTruncatingMiddle
      path.toolTip = f.path
      let buttons = NSStackView(views: f.buttons.map(settingsButton))
      buttons.spacing = 8
      rows.append([NSTextField(labelWithString: f.title + ":"), path])
      rows.append([NSGridCell.emptyContentView, buttons])
      rows.append([NSGridCell.emptyContentView, small(f.hint)])
    }
    return rows
  }

  @objc func performSettingsAction(_ sender: NSButton) {
    guard sender.tag >= 0, sender.tag < settingsActions.count else { return }
    switch settingsActions[sender.tag] {
    case .toggleRemoteAccess: togglePhone()
    case .checkUpdate: checkUpdate()
    case .toggleAutoInstall: try? state.setAutoInstall(!state.autoInstallOn)
    case .toggleOpenCmuxAtLogin: try? state.setOpenCmuxAtLogin(!state.openCmuxAtLoginOn)
    case .toggleUnlockFromIPad: toggleUnlockFromIPad()
    case .change(.upload): chooseUploadFolder()
    case .change(.tasks): chooseTasksFolder()
    case .showInFinder(.upload): showInFinder(state.uploadDir())
    case .showInFinder(.tasks): if let d = state.tasksDir() { showInFinder(d) }
    case .clear(.upload): clearUploadFolder()
    case .clear(.tasks): clearTasksFolder()
    }
    refreshSettings()
  }

  func showInFinder(_ path: String) {
    let url = URL(fileURLWithPath: path)
    if FileManager.default.fileExists(atPath: path) { NSWorkspace.shared.activateFileViewerSelecting([url]) }
    else { alert("Folder not found", "It may have been moved or deleted. Choose it again with Change….") }
  }

  /// k236: Clear on the upload folder = back to the Bridge default folder; the daemon restarts to take it.
  func clearUploadFolder() {
    do { try state.clearUploadDir(); try agents.restart(.daemon) }
    catch { alert("Couldn't reset the upload folder", "\(error)") }
  }

  func alert(_ title: String, _ text: String) {
    let a = NSAlert()
    a.messageText = title
    a.informativeText = text
    a.runModal()
  }

  /// Allow Remote Access: off stops the tunnel agent only (the tunnel and its hostname are kept, never deleted).
  @objc func togglePhone() {
    let on = !state.phoneAccessOn
    let port = serverPort()
    DispatchQueue.global().async { [weak self] in
      if let s = self?.session { s.setPhoneAccess(on, port: port) } else { try? state.setPhoneAccess(on) }
      DispatchQueue.main.async { self?.poll(); self?.refreshSettings() }
    }
  }

  @objc func signIn() {
    if session == nil { session = makeSession() }
    guard let s = session else { accountText = "Couldn't read this Mac's key from the Keychain"; return }
    DispatchQueue.global().async { [weak self] in
      let begun = s.beginSignInResult()
      DispatchQueue.main.async {
        guard let self else { return }
        self.accountText = nil
        switch begun {
        case .failure(let f): self.accountText = f.text
        case .success(let p): self.openSignIn(p, session: s, attempt: 0)
        }
      }
    }
  }

  /// One browser step. A previous in-flight session is cancelled first (no orphan completing later). A cancel
  /// right after the window opened (cold browser launch showing a blank page) re-opens the same URL once.
  func openSignIn(_ pending: BridgeSession.PendingSignIn, session s: BridgeSession, attempt: Int) {
    authSession?.cancel()
    let opened = Date()
    var a: ASWebAuthenticationSession!
    a = ASWebAuthenticationSession(url: pending.url, callbackURLScheme: "hyprmux-bridge") { [weak self] url, error in
      DispatchQueue.main.async {
        guard let self, self.authSession === a else { return }
        let cancelled = url == nil && (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
        if SignInBrowserRetry.shouldRetry(cancelled: cancelled, elapsed: Date().timeIntervalSince(opened), attempt: attempt) {
          s.logSignIn("browser", error: "quick_cancel_retry")
          self.openSignIn(pending, session: s, attempt: attempt + 1)
          return
        }
        DispatchQueue.global().async {
          if url == nil, let error {
            let f: SignInFailure = cancelled ? .cancelled : .browserError(code: (error as NSError).code)
            let m = s.signInFailed(f, step: "browser")
            DispatchQueue.main.async { self.accountText = m }
          } else if case .signedOut(let m) = s.completeSignIn(pending, callback: url) {
            DispatchQueue.main.async { self.accountText = m }
          } else {
            _ = s.readEntitlement()
            DispatchQueue.main.async { self.poll(); LaunchSetup.afterSignIn(self); self.refreshSetup() }
          }
        }
      }
    }
    a.presentationContextProvider = self
    a.prefersEphemeralWebBrowserSession = false
    authSession = a
    if a.start() {
      s.logSignIn("window")
    } else {
      accountText = s.signInFailed(.windowNotOpened, step: "window")
    }
  }

  @objc func signOut() { DispatchQueue.global().async { [weak self] in try? self?.session?.signOut() } }

  /// Manage Plan: manageUrl "portal" needs a hub round trip, so off the main thread.
  @objc func managePlan() {
    DispatchQueue.global().async { [weak self] in
      if let url = self?.session?.managePlanURL() { DispatchQueue.main.async { NSWorkspace.shared.open(url) } }
    }
  }

  @objc func upgrade() {
    DispatchQueue.global().async { [weak self] in
      if let url = self?.session?.upgrade() { DispatchQueue.main.async { NSWorkspace.shared.open(url) } }
    }
  }

  func loopback() -> LoopbackServer? {
    let env = state.readEnv()
    guard let port = Int(env["PORT"] ?? ""), let token = env["SERVER_TOKEN"] else { return nil }
    return LoopbackServer(port: port, token: token)
  }

  @objc func showDevices() {
    guard let s = session else { return }
    let srv = loopback()
    DispatchQueue.global().async { [weak self] in
      let rows = s.planDevices(server: srv)   // p63 AM-9: code-paired phones (no hub row) are listed too
      DispatchQueue.main.async {
        let alert = NSAlert()
        alert.messageText = "Devices on your plan"
        alert.informativeText = rows.isEmpty ? "No devices." : "Pick a device to remove."
        alert.addButton(withTitle: "Close")
        // p63 0.6.62: the person picks the device (not only the first row).
        let pick = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 320, height: 26), pullsDown: false)
        for r in rows { pick.menu?.addItem(withTitle: r.title, action: nil, keyEquivalent: "") }   // two phones may share a name
        if !rows.isEmpty { alert.accessoryView = pick; alert.addButton(withTitle: "Remove") }
        guard alert.runModal() == .alertSecondButtonReturn, rows.indices.contains(pick.indexOfSelectedItem) else { return }
        let row = rows[pick.indexOfSelectedItem]
        guard let srv else { self?.showRemoval(row, .failed("this Mac's core is not running.")); return }
        DispatchQueue.global().async {
          let result = s.removeFromPlan(row, server: srv)
          CoreLog.append("remove-from-plan", [("result", "\(result)")], logsDir: paths.logsDir)
          DispatchQueue.main.async { self?.showRemoval(row, result) }
        }
      }
    }
  }

  func showRemoval(_ row: PlanDevice, _ result: RemovalResult) {
    let a = NSAlert()
    a.messageText = row.title
    a.informativeText = result.text
    a.addButton(withTitle: "Close")
    a.runModal()
  }

  // MARK: Connect a Device (one window: QR, code, address, Copy Link)

  var connectWindow: NSWindow?
  var connectQR: NSImageView?
  var connectStatus: NSTextField?
  var connectCode: NSTextField?
  var connectAddress: NSTextField?
  var connectCopy: NSButton?
  var connectLink: String?
  var connectRun = 0

  /// Turns Remote Access on first when it is off (or the server's PUBLIC_URL is not the ensured host), shows
  /// "Starting…" until the remote address answers, then starts pairing. A second click refreshes the same window.
  /// p56 S4e: an unreachable ensure follows core's own retry and swaps to the QR when it is ready (ConnectFlow).
  @objc func connectDevice() {
    connectRun += 1
    let run = connectRun
    presentConnect(nil, status: "Starting…")
    let env = LiveConnectFlowEnv(owner: self, run: run, port: serverPort())
    DispatchQueue.global().async { [weak self] in
      let (result, status) = ConnectFlow.run(env)
      if let r = result { CoreLog.append("pairing-start", [("result", r.logResult)], logsDir: paths.logsDir) }
      self?.connectDone(run, result, status: status)
    }
  }

  /// Polls url (1 s apart, up to 20 s) until it answers 200.
  static func waitUntilUp(_ url: URL?) -> Bool {
    guard let url else { return false }
    for _ in 0..<20 {
      var ok = false
      let sem = DispatchSemaphore(value: 0)
      URLSession.shared.dataTask(with: URLRequest(url: url, timeoutInterval: 2)) { _, r, _ in
        ok = (r as? HTTPURLResponse)?.statusCode == 200
        sem.signal()
      }.resume()
      _ = sem.wait(timeout: .now() + 3)
      if ok { return true }
      Thread.sleep(forTimeInterval: 1)
    }
    return false
  }

  func connectDone(_ run: Int, _ result: PairingStart?, status: String) {
    DispatchQueue.main.async { [weak self] in
      guard let self, run == self.connectRun else { return }
      // p56 S4 (D5c): setup-done only on a usable code; anything else shows the reason + Try Again under step 6.
      if self.setupConnectGate.inFlight {
        self.setupConnect = self.setupConnectGate.finish(result, status: status)
        self.renderSetup()
      } else if case .link? = result {
        setupDoneMarker.markAsked()   // a code shown from the menu's Connect a Device also completes setup
      }
      guard self.connectWindow != nil else { return }
      self.presentConnect(result, status: status)
    }
  }

  func label(_ s: String, _ frame: NSRect, size: CGFloat, mono: Bool = false) -> NSTextField {
    let l = NSTextField(labelWithString: s)
    l.frame = frame
    l.alignment = .center
    l.font = mono ? .monospacedSystemFont(ofSize: size, weight: .semibold) : .systemFont(ofSize: size)
    l.isSelectable = true
    return l
  }

  func presentConnect(_ result: PairingStart?, status: String) {
    let w: NSWindow
    if let existing = connectWindow {
      w = existing
    } else {
      w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 340, height: 440), styleMask: [.titled, .closable], backing: .buffered, defer: false)
      w.title = "Connect a Device"
      w.isReleasedWhenClosed = false
      w.delegate = self
      let v = w.contentView!
      let qr = NSImageView(frame: NSRect(x: 40, y: 160, width: 260, height: 260))
      let st = label("", NSRect(x: 20, y: 128, width: 300, height: 20), size: 13)
      let code = label("", NSRect(x: 20, y: 92, width: 300, height: 30), size: 24, mono: true)
      let addr = label("", NSRect(x: 20, y: 66, width: 300, height: 20), size: 12)
      let copy = NSButton(title: "Copy Link", target: self, action: #selector(copyConnectLink))
      copy.frame = NSRect(x: 110, y: 20, width: 120, height: 32)
      for x in [qr, st, code, addr, copy] as [NSView] { v.addSubview(x) }
      w.center()
      connectWindow = w; connectQR = qr; connectStatus = st; connectCode = code; connectAddress = addr; connectCopy = copy
    }
    var parts: PairingLink?
    if case .link(let l)? = result { parts = PairingLink.parse(l) ?? PairingLink(link: l, address: "", code: "") }
    connectLink = parts?.link
    connectQR?.image = parts.flatMap { Self.qrImage($0.link) }
    connectStatus?.stringValue = status
    connectCode?.stringValue = parts?.code ?? ""
    connectAddress?.stringValue = parts?.address ?? ""
    connectCopy?.isEnabled = parts != nil
    NSApp.activate(ignoringOtherApps: true)
    w.makeKeyAndOrderFront(nil)
  }

  static func qrImage(_ link: String) -> NSImage? {
    guard let f = CIFilter(name: "CIQRCodeGenerator") else { return nil }
    f.setValue(Data(link.utf8), forKey: "inputMessage")
    guard let img = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)) else { return nil }
    let rep = NSCIImageRep(ciImage: img)
    let ns = NSImage(size: rep.size)
    ns.addRepresentation(rep)
    return ns
  }

  @objc func copyConnectLink() {
    guard let l = connectLink else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(l, forType: .string)
    connectStatus?.stringValue = "Link copied"
  }

  func windowWillClose(_ notification: Notification) {
    if (notification.object as? NSWindow) === setupWindow { closeSetup(); return }
    if (notification.object as? NSWindow) === settingsWindow { settingsWindow = nil; settingsTabs = nil; return }
    guard (notification.object as? NSWindow) === connectWindow else { return }
    connectWindow = nil; connectQR = nil; connectStatus = nil; connectCode = nil; connectAddress = nil; connectCopy = nil
    connectLink = nil
  }

  @objc func handleURLEvent(_ event: NSAppleEventDescriptor, withReplyEvent reply: NSAppleEventDescriptor) {
    guard let s = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue, let url = URL(string: s) else { return }
    DispatchQueue.global().async { [weak self] in self?.session?.handleURL(url) }
  }

  @objc func openCoreNotice() { if let u = coreNoticeURL { NSWorkspace.shared.open(u) } }
  @objc func restart() { _ = coordinator.reregisterRequired(caller: "menu_restart"); poll() }
  @objc func openLogs() { NSWorkspace.shared.open(URL(fileURLWithPath: paths.logsDir)) }
  @objc func quit() { NSApp.terminate(nil) }

  /// HMX23-02 (k195): read the feed off the main thread, then say the result in a dialog: up to date, couldn't
  /// check, or "Version X available" with Install. The result line also shows in Settings > General.
  @objc func checkUpdate() {
    guard !updating, !updateGate.isBusy else { return }
    updateText = "Checking for updates…"
    refreshSettings()
    DispatchQueue.global().async { [weak self] in
      let st = UpdateCheck.status(UpdateCheck.fetch(), current: updateCheckCurrent())
      DispatchQueue.main.async { self?.showUpdateResult(st) }
    }
  }

  func showUpdateResult(_ st: UpdateStatus) {
    updateText = st.line
    refreshSettings()
    let a = NSAlert()
    switch st {
    case .upToDate(let v):
      a.messageText = "HyprMux Bridge is up to date"
      a.informativeText = "Version \(v) is the newest version."
    case .couldNotCheck:
      a.alertStyle = .warning
      a.messageText = UpdateCheck.couldNotCheckText
      a.informativeText = "Check your internet connection and try again."
    case .available(let offer):
      a.messageText = "Version \(offer.version) available"
      a.informativeText = "You have version \(bundleVersion). Install replaces HyprMux Bridge in Applications and restarts it."
      a.addButton(withTitle: "Install")
      a.addButton(withTitle: "Later")
      NSApp.activate(ignoringOtherApps: true)
      if a.runModal() == .alertFirstButtonReturn { installUpdate(offer) }
      return
    }
    NSApp.activate(ignoringOtherApps: true)
    a.runModal()
  }

  /// Download + verify + swap off the main thread; on success relaunch the new bundle (its `--reconcile` restarts
  /// every agent from it, then its menu app opens). Failure = nothing replaced.
  func installUpdate(_ offer: UpdateOffer) {
    guard !updating, updateGate.begin() else { return }
    updating = true
    updateText = "Installing version \(offer.version)…"
    refreshSettings()
    let running = Bundle.main.bundleURL
    let dest = URL(fileURLWithPath: "/Applications").appendingPathComponent(running.lastPathComponent)
    DispatchQueue.global().async { [weak self] in
      let r = UpdateInstaller(io: SystemUpdateIO(), running: running, destination: dest, log: coreLog).install(offer)
      CoreLog.append("update-install", [("version", offer.version), ("result", { if case .failure(let e) = r { return "\(e)" }; return "ok" }())],
                     logsDir: paths.logsDir)
      DispatchQueue.main.async {
        guard let self else { return }
        self.updating = false
        self.updateGate.end()
        switch r {
        case .success(let app): self.relaunch(app)
        case .failure(let e):
          self.updateText = "Update not installed"
          self.refreshSettings()
          self.alert("Update not installed", e.text)
        }
      }
    }
  }

  /// HMX23-04: an automatic check ended. Installed = mark "Updated to X" for the relaunched app, then relaunch;
  /// anything else waits for the next scheduled check (no dialog).
  func autoUpdateDone(_ o: AutoUpdateOutcome) {
    guard case .installed(let v, let app) = o else { return }
    try? state.writeUpdatedTo(v)
    relaunch(app)
  }

  /// B30-01: LaunchServices launches (outside this job's process group, so they outlive it) of the new bundle's
  /// `--reconcile` (every agent restarted from the installed bundle) and of its menu app, then quit.
  func relaunch(_ app: URL) {
    for args in BundleOfRecord.relaunchOpenArguments(bundlePath: app.path) { runOpen(args) }
    NSApp.terminate(nil)
  }
  /// Troubleshooting (Option held): unregister every agent until the next launch or Restart.
  @objc func stopBridge() { timer?.invalidate(); coordinator.unregisterAll(); statusText = "Stopped"; updateButton() }
}

extension NSFont {
  func withTraits(_ t: NSFontDescriptor.SymbolicTraits) -> NSFont {
    NSFont(descriptor: fontDescriptor.withSymbolicTraits(t), size: pointSize) ?? self
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = MenuController()
app.delegate = controller
NSAppleEventManager.shared().setEventHandler(controller, andSelector: #selector(MenuController.handleURLEvent(_:withReplyEvent:)),
                                             forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
app.run()

// p56 S4: the launch setup seam (LaunchSetup in BridgeCore).
extension MenuController: LaunchSetupEnv {
  var setupDone: Bool { setupDoneMarker.exists }
  func markSetupDone() { setupDoneMarker.markAsked() }
  func alreadyInUse() -> Bool {
    SetupChecklist.alreadyInUse(devicesJSON: FileManager.default.contents(atPath: paths.devicesPath),
                                lastTunnelExists: FileManager.default.fileExists(atPath: paths.stateDir + "/last-tunnel.json"))
  }
  func scheduleSetupWindow() { DispatchQueue.main.async { [weak self] in self?.showSetup() } }
}

// p56 S4e: the live Connect a Device environment (ConnectFlow in BridgeCore). Runs off the main thread.
final class LiveConnectFlowEnv: ConnectFlowEnv {
  weak var owner: MenuController?
  let run: Int
  let port: Int
  init(owner: MenuController, run: Int, port: Int) { self.owner = owner; self.run = run; self.port = port }

  var publishedHost: String? { state.readLastTunnel()?.hostname }
  var tunnelUsable: Bool {
    let published = publishedHost.map { state.readEnv()["PUBLIC_URL"] == "https://\($0)" } ?? false
    return state.phoneAccessOn && state.hasOwnTunnelToken() && published
  }
  func ensure() -> TunnelState? {
    guard let s = owner?.session else { return .signInRequired }
    let t = s.setPhoneAccess(true, port: port)
    DispatchQueue.main.async { self.owner?.poll() }
    return t
  }
  func ensureGeneration() -> Int { state.ensureGeneration() }
  func ensuredHost() -> String? { state.hasOwnTunnelToken() ? state.readLastTunnel()?.hostname : nil }
  func stillWanted() -> Bool {
    DispatchQueue.main.sync { owner.map { $0.connectRun == run && $0.connectWindow != nil } ?? false }
  }
  func showWaiting(_ status: String) {
    DispatchQueue.main.async {
      guard let o = self.owner, o.connectRun == self.run, o.connectWindow != nil else { return }
      o.presentConnect(nil, status: status)
    }
  }
  func waitUntilUp(host: String?) {
    if let h = host { _ = MenuController.waitUntilUp(URL(string: "https://\(h)/healthz")) }
    _ = MenuController.waitUntilUp(URL(string: "http://127.0.0.1:\(serverPort())/healthz"))
  }
  func startPairing() -> PairingStart { owner?.loopback()?.startPairing() ?? .notRunning }
  func wait(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }
}

// p56 D3a: the live open-cmux-at-login environment. cmux opens through NSWorkspace with activates = false.
struct LiveCmuxLoginEnv: CmuxLoginEnv {
  weak var owner: MenuController?
  var toggleOn: Bool { state.openCmuxAtLoginOn }
  func loginKey() -> String { CmuxLoginOpen.liveLoginKey() }
  func lastKey() -> String? {
    (try? String(contentsOfFile: paths.cmuxLoginOpenPath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
  }
  func saveKey(_ key: String) { FileManager.default.createFile(atPath: paths.cmuxLoginOpenPath, contents: Data((key + "\n").utf8)) }
  func installed() -> Bool { cmuxProbe.installed() }
  func serverUp() -> Bool { MenuController.waitUntilUp(URL(string: "http://127.0.0.1:\(serverPort())/healthz")) }
  func treeStatus() -> Int? { owner?.loopback()?.cmuxTreeStatus() }
  func openInBackground() {
    let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: BridgeLimits.cmuxBundleID)
      ?? URL(fileURLWithPath: "/Applications/cmux.app")
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = false
    cfg.addsToRecentItems = false
    NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, _ in }
  }
  func wait(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }
}
