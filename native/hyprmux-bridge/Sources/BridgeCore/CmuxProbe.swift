import Foundation
#if canImport(AppKit)
import AppKit
#endif

/// p56 S2: is cmux installed on this Mac? (NSWorkspace in the app, a fake in tests).
public protocol CmuxProbe {
  func installed() -> Bool
}

/// The two NSWorkspace calls the cmux step needs, so BridgeCore logic and tests never touch AppKit.
public protocol CmuxWorkspace {
  /// Launch Services' URL for an app with this bundle id, nil when none is registered.
  func urlForApplication(bundleID: String) -> URL?
  /// Opens a URL in the default handler (the browser for https). Returns false when nothing opened it.
  @discardableResult func open(_ url: URL) -> Bool
}

/// Found when any one is true: Launch Services knows the cmux bundle id; /Applications/cmux.app exists;
/// ~/Applications/cmux.app exists.
public struct LiveCmuxProbe: CmuxProbe {
  public let workspace: CmuxWorkspace
  public let fileExists: (String) -> Bool
  public let homeDirectory: String

  public init(workspace: CmuxWorkspace,
              fileExists: @escaping (String) -> Bool = { FileManager.default.fileExists(atPath: $0) },
              homeDirectory: String = NSHomeDirectory()) {
    self.workspace = workspace
    self.fileExists = fileExists
    self.homeDirectory = homeDirectory
  }

  /// The app paths checked besides the bundle id, in order.
  public var appPaths: [String] {
    ["/Applications/cmux.app", (homeDirectory as NSString).appendingPathComponent("Applications/cmux.app")]
  }

  public func installed() -> Bool {
    if workspace.urlForApplication(bundleID: BridgeLimits.cmuxBundleID) != nil { return true }
    return appPaths.contains(where: fileExists)
  }
}

/// Get cmux: opens cmux's site in the person's browser. Never downloads, mounts or runs an installer;
/// installing cmux stays the person's own click on the site.
public enum GetCmux {
  public static let title = "Get cmux"

  @discardableResult
  public static func run(_ workspace: CmuxWorkspace) -> Bool {
    workspace.open(BridgeLimits.cmuxDownloadURL)
  }
}

#if canImport(AppKit)
public struct NSWorkspaceCmux: CmuxWorkspace {
  public init() {}
  public func urlForApplication(bundleID: String) -> URL? {
    NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
  }
  @discardableResult public func open(_ url: URL) -> Bool { NSWorkspace.shared.open(url) }
}

extension LiveCmuxProbe {
  /// The probe the menu app uses: the real workspace and file system.
  public static func live() -> LiveCmuxProbe { LiveCmuxProbe(workspace: NSWorkspaceCmux()) }
}
#endif
