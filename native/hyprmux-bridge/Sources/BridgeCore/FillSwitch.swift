import Foundation

/// p64 PF8 (specs § 2.5, PRD decision 5): "Allow Password Fill from iPhone and iPad", the Mac switch for pane password
/// fill, separate from the p58 unlock switch (fill gives the phone administrator rights; lock-screen unlock does not).
/// Three states like UnlockSwitch, DEFAULT OFF: `unset` (never chosen) reads as off, and nothing but this menu ever
/// turns it on (no setup path writes it). Node reads the same file beside unlock-switch.json.
public enum FillSwitchState: String, Equatable, Sendable {
  case unset
  case on
  case offByOwner = "off_by_owner"
}

public struct FillSwitchRecord: Equatable, Sendable {
  public var state: FillSwitchState
  /// The file exists but is not a valid v1 record written by this menu: read as off.
  public var unreadable: Bool
  public init(state: FillSwitchState, unreadable: Bool = false) { self.state = state; self.unreadable = unreadable }
  public var isOn: Bool { state == .on }
}

public enum FillSwitch {
  public static let fileName = "fill-switch.json"

  public static let title = "Allow Password Fill from iPhone and iPad"
  public static func menuTitle(_ s: FillSwitchState) -> String { "\(title): \(stateWord(s))" }
  /// Unset shows "Off" (default off; no detail line, minimal UI).
  public static func stateWord(_ s: FillSwitchState) -> String { s == .on ? "On" : "Off" }

  /// Same folder as the unlock switch (UnlockSwitch.stateDir).
  public static func path(home: String, env: [String: String] = ProcessInfo.processInfo.environment) -> String {
    UnlockSwitch.stateDir(home: home, env: env) + "/" + fileName
  }

  /// absent = unset (off); v != 1, an unknown state, an "on" without enabledBy "owner", or bad JSON = unset, unreadable.
  public static func read(path: String) -> FillSwitchRecord {
    guard let data = FileManager.default.contents(atPath: path) else { return FillSwitchRecord(state: .unset) }
    guard let j = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          (j["v"] as? Int) == 1, let m = j["mac"] as? String, let s = FillSwitchState(rawValue: m) else {
      return FillSwitchRecord(state: .unset, unreadable: true)
    }
    if s == .on, (j["enabledBy"] as? String) != UnlockSwitch.ownerMark { return FillSwitchRecord(state: .unset, unreadable: true) }
    return FillSwitchRecord(state: s)
  }

  /// The one click: unset -> on, on -> off_by_owner, off_by_owner -> on.
  public static func next(_ s: FillSwitchState) -> FillSwitchState { s == .on ? .offByOwner : .on }

  /// Writes exactly {"enabledBy":"owner","mac":"on","v":1} or {"mac":"off_by_owner","v":1} (sorted keys), 0600, atomic;
  /// the folder is created 0700 when missing; an unreadable file is kept once beside it before it is replaced.
  @discardableResult
  public static func write(_ s: FillSwitchState, path: String) throws -> FillSwitchRecord {
    guard path.hasPrefix("/") else { throw BridgeError.io("fill-switch path not absolute") }
    let dir = (path as NSString).deletingLastPathComponent
    if !FileManager.default.fileExists(atPath: dir) {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    if read(path: path).unreadable {
      let aside = path + ".unreadable"
      if !FileManager.default.fileExists(atPath: aside) { try? FileManager.default.copyItem(atPath: path, toPath: aside) }
    }
    var obj: [String: Any] = ["v": 1, "mac": s.rawValue]
    if s == .on { obj["enabledBy"] = UnlockSwitch.ownerMark }
    let data = try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    try BridgeState.writePrivate(path, String(decoding: data, as: UTF8.self))
    return FillSwitchRecord(state: s)
  }

  @discardableResult
  public static func toggle(path: String) throws -> FillSwitchRecord { try write(next(read(path: path).state), path: path) }
}
