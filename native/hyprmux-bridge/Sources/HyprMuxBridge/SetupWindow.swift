import AppKit
import BridgeCore

// p56 S4: the setup checklist window (mockups/bridge-setup.html). One centred window, rows in the fixed order of
// SetupChecklist, one labelled primary button on the current step. The rows are decided in BridgeCore; this file
// only reads live state and draws.

extension MenuController {
  func showSetup() {
    if setupWindow == nil {
      let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 400), styleMask: [.titled, .closable],
                       backing: .buffered, defer: false)
      w.title = SetupChecklist.windowTitle
      w.isReleasedWhenClosed = false
      w.delegate = self
      let v = w.contentView!
      let heading = NSTextField(labelWithString: SetupChecklist.heading)
      heading.font = .boldSystemFont(ofSize: 17)
      let intro = NSTextField(wrappingLabelWithString: SetupChecklist.intro)
      intro.textColor = .secondaryLabelColor
      let rows = NSStackView()
      rows.orientation = .vertical
      rows.alignment = .leading
      rows.spacing = 0
      let outer = NSStackView(views: [heading, intro, rows])
      outer.orientation = .vertical
      outer.alignment = .leading
      outer.spacing = 6
      outer.setCustomSpacing(16, after: intro)
      outer.translatesAutoresizingMaskIntoConstraints = false
      v.addSubview(outer)
      NSLayoutConstraint.activate([
        outer.leadingAnchor.constraint(equalTo: v.leadingAnchor, constant: 24),
        outer.trailingAnchor.constraint(equalTo: v.trailingAnchor, constant: -24),
        outer.topAnchor.constraint(equalTo: v.topAnchor, constant: 20),
        outer.bottomAnchor.constraint(lessThanOrEqualTo: v.bottomAnchor, constant: -20),
        rows.widthAnchor.constraint(equalTo: outer.widthAnchor),
        intro.widthAnchor.constraint(equalTo: outer.widthAnchor),
      ])
      setupWindow = w
      setupRows = rows
      setupConnectStartedThisOpen = false
      setupCmuxAccessTried = false
      if case .failed = setupConnect { setupConnect = .idle }
      w.center()
      // Re-read on return from System Settings / the browser, and on the window's own timer while open (specs D3, D5;
      // p56 S4f: grants included, so the Screen Recording row ticks while the checklist is up, not on menu open).
      setupActiveObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification,
                                                                   object: nil, queue: .main) { [weak self] _ in
        self?.refreshSetup()
      }
      setupTimer = Timer.scheduledTimer(withTimeInterval: LegacyGuard.pollInterval, repeats: true) { [weak self] _ in self?.refreshSetup() }
    }
    renderSetup()
    refreshSetup()
    NSApp.activate(ignoringOtherApps: true)
    setupWindow?.makeKeyAndOrderFront(nil)
  }

  func closeSetup() {
    setupTimer?.invalidate()
    setupTimer = nil
    if let o = setupActiveObserver { NotificationCenter.default.removeObserver(o) }
    setupActiveObserver = nil
    setupWindow = nil
    setupRows = nil
  }

  /// Reads live state: cmux (probe + /api/cmux/tree off main), permissions through checkPermissions() only,
  /// Login Items from the poll, sign-in from the session. Never starts a connect except the one auto-start.
  func refreshSetup() {
    guard setupWindow != nil else { return }
    checkPermissions()
    poll()
    let tryAccess = !setupCmuxAccessTried
    DispatchQueue.global().async { [weak self] in
      let installed = cmuxProbe.installed()
      let server = self?.loopback()
      var status = server?.cmuxTreeStatus()
      // S2b: once per window open, give the Bridge cmux socket access when cmux answers otherwise than 200.
      if installed, tryAccess, let srv = server, let s = status, s != 200 {
        let (decision, applied) = cmuxAccess.ensure(srv)
        CoreLog.append("cmux-access", [("decision", Self.accessLog(decision)), ("applied", applied.map(Self.accessLog))],
                       logsDir: paths.logsDir)
        if case .written? = applied { status = srv.cmuxTreeStatus() }
      }
      DispatchQueue.main.async {
        guard let self else { return }
        if installed && status != nil && status != 200 { self.setupCmuxAccessTried = true }
        self.setupCmuxStatus = status
        self.setupState = self.readSetupState(installed: installed)
        self.renderSetup()
        if let st = self.setupState, SetupChecklist.shouldAutoConnect(st, startedThisOpen: self.setupConnectStartedThisOpen) {
          self.setupConnectStartedThisOpen = true
          self.startSetupConnect()
        }
      }
    }
  }

  static func accessLog(_ d: CmuxAccessDecision) -> String {
    switch d {
    case .ok: return "ok"
    case .setAutomation: return "set_automation"
    case .leave(let why): return "leave: \(why)"
    }
  }

  static func accessLog(_ a: CmuxAccessApplied) -> String {
    switch a {
    case .written(_, let reloaded): return reloaded ? "written_reloaded" : "written"
    case .refused(let why): return "refused: \(why)"
    }
  }

  func readSetupState(installed: Bool) -> SetupState {
    let s = session
    let signedIn = s?.ownerSub != nil && s?.needsSignIn != true
    func row(_ p: RemoteDesktopPermission, granted: Bool) -> PermissionRowState {
      // restricted (MDM) has no live probe here; such a Mac shows askedOff and can be skipped.
      PermissionRowState.from(granted: granted, asked: setupProgress.wasAsked(p), skipped: setupProgress.wasSkipped(p),
                              restricted: false)
    }
    return SetupState(cmux: CmuxRowState.from(installed: installed, treeStatus: setupCmuxStatus),
                      background: startAtLogin,
                      screenRecording: row(.screenRecording, granted: SetupChecklist.screenGranted(lastScreenTruth)),
                      accessibility: row(.accessibility, granted: permissions?.accessibility ?? false),
                      signedIn: signedIn, connect: setupConnect)
  }

  func startSetupConnect() {
    guard setupConnectGate.begin() else { return }
    setupConnect = .inFlight
    renderSetup()
    connectDevice()
  }

  func renderSetup() {
    guard let rows = setupRows else { return }
    let state = setupState ?? readSetupState(installed: cmuxProbe.installed())
    for v in rows.arrangedSubviews { rows.removeArrangedSubview(v); v.removeFromSuperview() }
    setupActions = []
    for step in SetupChecklist.steps(state) {
      let line = NSBox()
      line.boxType = .separator
      rows.addArrangedSubview(line)
      line.widthAnchor.constraint(equalTo: rows.widthAnchor).isActive = true
      let r = setupRow(step)
      rows.addArrangedSubview(r)
      r.widthAnchor.constraint(equalTo: rows.widthAnchor).isActive = true
    }
  }

  func setupRow(_ step: SetupStep) -> NSView {
    let icon = NSTextField(labelWithString: "")
    icon.alignment = .center
    icon.widthAnchor.constraint(equalToConstant: 18).isActive = true
    switch step.status {
    case .done: icon.stringValue = "✓"; icon.textColor = .systemGreen
    case .current: icon.stringValue = "●"; icon.textColor = .controlAccentColor
    case .later, .skipped: icon.stringValue = "○"; icon.textColor = .tertiaryLabelColor
    }
    let title = NSTextField(labelWithString: step.title)
    title.font = step.status == .current ? .boldSystemFont(ofSize: 13) : .systemFont(ofSize: 13)
    title.textColor = (step.status == .later || step.status == .skipped) ? .secondaryLabelColor : .labelColor
    title.lineBreakMode = .byTruncatingTail
    title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    var text: [NSView] = [title]
    if let d = step.detail {
      let detail = NSTextField(wrappingLabelWithString: d)
      detail.font = .systemFont(ofSize: 11)
      detail.textColor = .secondaryLabelColor
      text.append(detail)
    }
    let col = NSStackView(views: text)
    col.orientation = .vertical
    col.alignment = .leading
    col.spacing = 2
    col.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let spacer = NSView()
    spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
    var views: [NSView] = [icon, col, spacer]
    if let s = step.secondary { views.append(setupButton(s.title, s.action, primary: false)) }
    if let p = step.primary { views.append(setupButton(p.title, p.action, primary: step.status == .current)) }
    let row = NSStackView(views: views)
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = 10
    row.edgeInsets = NSEdgeInsets(top: 9, left: 0, bottom: 9, right: 0)
    return row
  }

  func setupButton(_ title: String, _ action: SetupAction, primary: Bool) -> NSButton {
    let b = NSButton(title: title, target: self, action: #selector(performSetupAction(_:)))
    b.bezelStyle = .rounded
    b.controlSize = .regular
    if primary { b.keyEquivalent = "\r" }   // the one default (blue) button
    b.tag = setupActions.count
    setupActions.append(action)
    b.setContentHuggingPriority(.required, for: .horizontal)
    b.setContentCompressionResistancePriority(.required, for: .horizontal)
    return b
  }

  @objc func performSetupAction(_ sender: NSButton) {
    guard setupActions.indices.contains(sender.tag) else { return }
    switch setupActions[sender.tag] {
    case .getCmux: GetCmux.run(NSWorkspaceCmux())
    case .openCmux:
      let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: BridgeLimits.cmuxBundleID)
        ?? URL(fileURLWithPath: "/Applications/cmux.app")
      NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
      setupCmuxAccessTried = false
    case .openLoginItems: mainAppLoginItem.openSystemSettingsLoginItems()
    case .turnOn(let p):
      NSApp.activate(ignoringOtherApps: true)
      SetupPermissionFlow.turnOn(p, progress: &setupProgress, probe: permissionProbe, marker: permissionMarker) {
        NSWorkspace.shared.open($0)
      }
      setupProgress.save(setupProgressPath)
    case .openSettings(let p): openPermissionPane(p)
    case .skip(let p):
      setupProgress.skip(p)
      setupProgress.save(setupProgressPath)
    case .signIn: signIn()
    case .connect:
      setupConnectStartedThisOpen = true
      startSetupConnect()
    }
    refreshSetup()
  }
}
