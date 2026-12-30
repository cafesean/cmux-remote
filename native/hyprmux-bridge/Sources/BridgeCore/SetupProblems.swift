import Foundation

/// p57 H6: one row of the Bridge health list (lib/health.js check(): { id, state, reason, fix, skipped, since }).
public struct HealthCheck: Decodable, Equatable, Sendable {
  public let id: String
  /// ok | warn | broken
  public let state: String
  public let reason: String
  /// auto | button | steps | nil
  public let fix: String?
  public let skipped: Bool?
  public let since: Double?
  /// NY-HLTH: numbered actions for fix=steps (lib/health.js STEPS); nil from a Bridge before NY-HLTH.
  public let steps: [String]?
  public init(id: String, state: String, reason: String, fix: String?, skipped: Bool? = false, since: Double? = nil, steps: [String]? = nil) {
    self.id = id; self.state = state; self.reason = reason; self.fix = fix; self.skipped = skipped; self.since = since; self.steps = steps
  }
}

/// GET /api/health answer: { checks, at }.
public struct HealthReport: Decodable, Equatable, Sendable {
  public let checks: [HealthCheck]
  public let at: Double?
  public static func parse(_ d: Data) -> HealthReport? { try? JSONDecoder().decode(HealthReport.self, from: d) }
}

/// p57 H6 (mockups/health-lines.html, Bridge part): menu line, window rows, button labels and Copy Diagnostics.
/// Labels are the app's: "Install" for fix=button (POST /api/health/fix {id}), "Show Steps" for fix=steps.
public enum SetupProblems {
  public static let windowTitle = "Setup Problems"
  public static let copyTitle = "Copy Diagnostics"
  public static let installTitle = "Install"
  public static let stepsTitle = "Show Steps"
  /// NY-HLTH: the Show Steps alert title; the alert body is the numbered steps, never the line again.
  public static let stepsAlertTitle = "How to Fix This"

  /// A problem = a check not ok; skipped checks carry state ok (H8) and never count.
  public static func problems(_ checks: [HealthCheck]) -> [HealthCheck] {
    checks.filter { $0.state != "ok" && $0.skipped != true }
  }

  /// "N Setup Problems…" above Connect a Device…; nil (no item) at 0.
  public static func menuTitle(count: Int) -> String? {
    count <= 0 ? nil : "\(count) Setup Problem\(count == 1 ? "" : "s")…"
  }

  /// Lead ruling (matches app H5): fix=button labels by check id; steps = Show Steps (reveals the reason);
  /// auto (or none) = a line with no button.
  public static func buttonTitle(fix: String?, id: String = "") -> String? {
    switch fix {
    case "button":
      switch id {
      case "hooks": return installTitle
      case "permissions": return "Open Settings"
      case "tunnel": return "Reconnect"
      case "cmux": return "Open cmux"
      default: return "Fix"
      }
    case "steps": return stepsTitle
    default: return nil
    }
  }

  /// The mockup copy for hooks and push, else the Bridge's own reason.
  public static func lineText(_ c: HealthCheck) -> String {
    switch c.id {
    case "hooks": return "Session status hooks are missing"
    case "push": return "Phone alerts are not set up"
    default: return c.reason
    }
  }

  /// NY-HLTH (2026-12-23: Show Steps repeated the line): the steps the Bridge sent, else the same text for the
  /// known ids (lib/health.js STEPS, app components/MachineHealthLines.tsx STEPS_FALLBACK), never the reason line.
  /// "permissions" here is the macOS 26-and-older copy; fallbackSteps picks the macOS 27 copy (p58 U13).
  public static let stepsFallback: [String: [String]] = [
    "tunnel": [
      "Check that this Mac is connected to the internet.",
      "Open the HyprMux Bridge menu and check that Allow Remote Access is ticked.",
      "Choose Connect a Device… in the Bridge menu: it sets up remote access again.",
      "Still not reachable: hold Option, open the Bridge menu and choose Restart.",
      "Do not sign out of the Bridge: signing out removes remote access for this Mac.",
    ],
    "cmux-version": [
      "Open cmux.",
      "Choose cmux > Check for Updates… and install the update.",
      "Keep cmux open: this line clears on the next check.",
    ],
    "permissions": [
      "Open the HyprMux Bridge menu and choose Allow Screen Recording… or Allow Accessibility….",
      "In System Settings > Privacy & Security, turn on HyprMux Bridge.",
      "If macOS asks, quit and reopen HyprMux Bridge.",
    ],
    "push": [
      "Update HyprMux on your phone to the newest version.",
      "Open HyprMux on the phone once and allow notifications when asked.",
      "Still no alerts: choose Copy Diagnostics in the Bridge menu and send it to HyprMux support.",
    ],
    "single-copy": [
      "Quit HyprMux Bridge.",
      "Move HyprMux Bridge into the Applications folder and delete any other copy.",
      "Open HyprMux Bridge from the Applications folder.",
    ],
  ]

  /// p58 U13: from macOS 27 the Bridge row does not add itself to System & App Protection Override, so the turn-on
  /// step walks the "+" flow (lib/mac-screen.js TURN_ON_STEPS_AX_OVERRIDE via lib/health.js permissionStepsFor(27), same words).
  public static let axOverrideFromMacOS = 27
  /// The one copy of the macOS 27 Accessibility turn-on words (Show Steps and the setup checklist read it).
  public static let axOverrideStep = "In System Settings > Privacy & Security > System & App Protection Override, click +, choose Recently Requested > HyprMux Bridge, click Override System Protections and confirm with your Mac password."
  public static func usesAxOverride(macOSMajor: Int) -> Bool { macOSMajor >= axOverrideFromMacOS }
  public static let permissionsStepsAxOverride: [String] = [
    "Open the HyprMux Bridge menu and choose Allow Screen Recording… or Allow Accessibility….",
    "Screen Recording: in System Settings > Privacy & Security > Screen & System Audio Recording, turn on HyprMux Bridge.",
    // Word for word lib/mac-screen.js TURN_ON_STEPS_AX_OVERRIDE (lower-case "in" after the colon; the test reads this literal).
    "Accessibility: in System Settings > Privacy & Security > System & App Protection Override, click +, choose Recently Requested > HyprMux Bridge, click Override System Protections and confirm with your Mac password.",
    "If macOS asks, quit and reopen HyprMux Bridge.",
  ]

  /// The built-in steps for an id on this Mac's macOS (major from ProcessInfo operatingSystemVersion.majorVersion).
  public static func fallbackSteps(_ id: String,
                                   macOSMajor: Int = ProcessInfo.processInfo.operatingSystemVersion.majorVersion) -> [String]? {
    if id == "permissions" && usesAxOverride(macOSMajor: macOSMajor) { return permissionsStepsAxOverride }
    return stepsFallback[id]
  }

  /// The steps for a line, in order; empty when there are none (the line then shows no Show Steps button).
  public static func steps(_ c: HealthCheck) -> [String] {
    if let s = c.steps?.filter({ !$0.isEmpty }), !s.isEmpty { return s }
    if let s = fallbackSteps(c.id) { return s }
    return c.reason != lineText(c) && !c.reason.isEmpty ? [c.reason] : []
  }

  /// "1. …\n2. …" for the Show Steps alert.
  public static func stepsText(_ c: HealthCheck) -> String {
    steps(c).enumerated().map { "\($0.offset + 1). \($0.element)" }.joined(separator: "\n")
  }

  /// Versions + the health list. No tokens, paths, hostnames or names: every reason goes through redact(_:).
  public static func diagnostics(bridgeVersion: String, osVersion: String, checks: [HealthCheck]) -> String {
    var lines = ["HyprMux Bridge \(redact(bridgeVersion))", redact(osVersion), ""]
    for c in checks {
      let tail = c.skipped == true ? " (skipped)" : ""
      lines.append("\(redact(c.id)): \(redact(c.state))\(tail) - \(redact(c.reason))")
    }
    return lines.joined(separator: "\n")
  }

  private static let rules: [(String, String)] = [
    // JWT-like (three base64url parts, first starts eyJ / ey).
    (#"\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}"#, "<token>"),
    // URLs (scheme://host/...) before hosts and paths.
    (#"[A-Za-z][A-Za-z0-9+.-]*://\S+"#, "<url>"),
    // Absolute and home paths.
    (#"(~|/)(?:[^\s/:]+/)+[^\s:,)]*"#, "<path>"),
    (#"/(?:Users|Volumes|private|var|tmp|Applications|Library|opt|home)\S*"#, "<path>"),
    // Emails.
    (#"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#, "<email>"),
    // Hostnames (label.label.tld) and IPv4.
    (#"\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}\b"#, "<host>"),
    (#"\b\d{1,3}(?:\.\d{1,3}){3}\b"#, "<ip>"),
    // Long secret-like runs (key prefixes, hex, base64): 24+ chars with a digit.
    (#"\b(?=[A-Za-z0-9_\-]*\d)[A-Za-z0-9_\-]{24,}\b"#, "<token>"),
  ]

  public static func redact(_ s: String) -> String {
    var out = s
    for (p, r) in rules {
      out = out.replacingOccurrences(of: p, with: r, options: .regularExpression)
    }
    return out
  }
}

extension LoopbackServer {
  /// p57 H6: GET /api/health (this Mac; loopback token). nil when the server did not answer 200 with a list.
  public func health(timeout: TimeInterval = 5) -> HealthReport? {
    let r = transport.send(HubRequest(method: "GET", path: "/api/health", query: nil,
                                      headers: ["authorization": "Bearer \(token)"], body: nil), timeout: timeout)
    guard case .response(let s, let d) = r, s == 200 else { return nil }
    return HealthReport.parse(d)
  }

  /// p57 H6: POST /api/health/fix {id} (the Install button). True on 200.
  public func fixHealth(id: String, timeout: TimeInterval = 30) -> Bool {
    let body = (try? JSONSerialization.data(withJSONObject: ["id": id])).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    let r = transport.send(HubRequest(method: "POST", path: "/api/health/fix", query: nil,
                                      headers: ["authorization": "Bearer \(token)", "content-type": "application/json"], body: body),
                           timeout: timeout)
    if case .response(let s, _) = r { return s == 200 }
    return false
  }
}
