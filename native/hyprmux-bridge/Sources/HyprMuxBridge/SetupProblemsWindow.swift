import AppKit
import BridgeCore

// p57 H6: the Setup Problems window (mockups/health-lines.html, Bridge part). A native menu cannot hold buttons,
// so the menu item "N Setup Problems…" opens this window with the same lines and buttons as the app.
// Data: GET /api/health on the loopback server (same token path as Connect a Device); Install = POST /api/health/fix.

extension MenuController {
  /// Off the main thread; lands on main and redraws the status item title (⚠︎) and an open window.
  /// The 5 s menu poll asks at most once per healthPollInterval; the window asks on open and after a fix.
  static let healthPollInterval: TimeInterval = 60

  func refreshHealth(force: Bool = false) {
    if !force, Date().timeIntervalSince(healthAskedAt) < Self.healthPollInterval { return }
    healthAskedAt = Date()
    guard let srv = loopback() else { return }
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let report = srv.health() else { return }
      DispatchQueue.main.async {
        guard let self else { return }
        self.allHealthChecks = report.checks
        self.setupProblemList = SetupProblems.problems(report.checks)
        self.updateButton()
        self.problemsView?.update(self.setupProblemList)
        if let w = self.problemsWindow, let v = self.problemsView { v.layoutForRender(); w.setContentSize(v.frame.size) }
      }
    }
  }

  func showSetupProblems() {
    if problemsWindow == nil {
      let v = SetupProblemsView(problems: setupProblemList, onFix: { [weak self] p in self?.fixProblem(p) },
                                onCopy: { [weak self] in self?.copyDiagnostics() })
      v.layoutForRender()
      let w = NSWindow(contentRect: NSRect(origin: .zero, size: v.frame.size), styleMask: [.titled, .closable],
                       backing: .buffered, defer: false)
      w.title = SetupProblems.windowTitle
      w.isReleasedWhenClosed = false
      w.contentView = v
      w.center()
      problemsWindow = w
      problemsView = v
    }
    refreshHealth(force: true)
    NSApp.activate(ignoringOtherApps: true)
    problemsWindow?.makeKeyAndOrderFront(nil)
  }

  func fixProblem(_ p: HealthCheck) {
    switch p.fix {
    case "button":
      guard let srv = loopback() else { return }
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let ok = srv.fixHealth(id: p.id)
        DispatchQueue.main.async {
          if !ok {
            let a = NSAlert()
            a.messageText = "Couldn't fix this problem"
            a.informativeText = p.reason
            a.runModal()
          }
          self?.refreshHealth(force: true)
        }
      }
    case "steps":
      // NY-HLTH: numbered steps (lib/health.js STEPS), never the line's own reason again.
      let a = NSAlert()
      a.messageText = SetupProblems.stepsAlertTitle
      a.informativeText = SetupProblems.stepsText(p)
      a.runModal()
    default: break
    }
  }

  func copyDiagnostics() {
    let os = "macOS \(ProcessInfo.processInfo.operatingSystemVersionString)"
    let text = SetupProblems.diagnostics(bridgeVersion: bundleVersion, osVersion: os, checks: allHealthChecks)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
  }
}
