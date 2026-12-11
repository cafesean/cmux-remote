import Foundation
#if canImport(ServiceManagement)
import ServiceManagement
#endif

/// p56 S3: SMAppService status, mirrored so BridgeCore logic and tests never touch ServiceManagement.
public enum LoginItemStatus: Equatable, Sendable {
  case notRegistered, enabled, requiresApproval, notFound
}

/// The menu app as a login item (SMAppService.mainApp in the app, a fake in tests).
public protocol LoginItemService: AnyObject {
  var status: LoginItemStatus { get }
  func register() throws
  /// System Settings > General > Login Items, where the user approves a login item or agent.
  func openSystemSettingsLoginItems()
}

#if canImport(ServiceManagement)
extension LoginItemStatus {
  init(_ s: SMAppService.Status) {
    switch s {
    case .enabled: self = .enabled
    case .requiresApproval: self = .requiresApproval
    case .notFound: self = .notFound
    default: self = .notRegistered
    }
  }
}

public final class SMAppServiceMainApp: LoginItemService {
  public init() {}
  public var status: LoginItemStatus { LoginItemStatus(SMAppService.mainApp.status) }

  public func register() throws {
    if SMAppService.mainApp.status == .enabled { return }
    try SMAppService.mainApp.register()
  }

  public func openSystemSettingsLoginItems() { SMAppService.openSystemSettingsLoginItems() }
}

extension SMAppServiceAgents {
  /// One agent's SMAppService status (the start-at-login step reads every required agent).
  public func status(_ agent: BridgeAgent) -> LoginItemStatus {
    LoginItemStatus(SMAppService.agent(plistName: agent.plistName).status)
  }
}
#endif

/// What the start-at-login step offers when it is not done.
public enum StartAtLoginAction: Equatable, Sendable {
  /// Something waits for the user's approval: open Login Items.
  case openSettings
}

public struct StartAtLoginStep: Equatable, Sendable {
  public var done: Bool
  public var action: StartAtLoginAction?
  public init(done: Bool, action: StartAtLoginAction?) { self.done = done; self.action = action }
}

/// p56 S3: the menu app starts at login, and the agents with it, with no clicks after the first approval.
public enum StartAtLogin {
  public static let approveTitle = "Allow in Login Items…"

  /// First run registers the menu app once (the marker remembers it); later runs leave the user's Login Items
  /// choice alone. Returns true when register() was called.
  @discardableResult
  public static func registerOnFirstRun(_ mainApp: LoginItemService, marker: SetupMarker) -> Bool {
    if marker.exists { return false }
    marker.markAsked()
    if mainApp.status == .enabled { return false }
    try? mainApp.register()
    return true
  }

  /// Done only when the menu app and every required agent are enabled. Any one waiting for approval -> the
  /// action opens Login Items. Not registered yet (no approval asked) -> not done, no action (the poll registers).
  public static func step(mainApp: LoginItemStatus, agents: [LoginItemStatus]) -> StartAtLoginStep {
    let all = [mainApp] + agents
    if all.allSatisfy({ $0 == .enabled }) { return StartAtLoginStep(done: true, action: nil) }
    let approval = all.contains(.requiresApproval)
    return StartAtLoginStep(done: false, action: approval ? .openSettings : nil)
  }

  public static func step(mainApp: LoginItemService, required: [BridgeAgent],
                          agentStatus: (BridgeAgent) -> LoginItemStatus) -> StartAtLoginStep {
    step(mainApp: mainApp.status, agents: required.map(agentStatus))
  }

  /// The menu line under Status when the step waits for approval.
  public static func menuItems(_ s: StartAtLoginStep?) -> [MenuItem] {
    guard let s, s.action == .openSettings else { return [] }
    return [.action(approveTitle, .openLoginItems)]
  }
}
