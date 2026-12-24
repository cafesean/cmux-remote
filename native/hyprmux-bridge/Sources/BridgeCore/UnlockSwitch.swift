import Foundation

/// p58 U6 (specs D3, § 13.7a; implementation U6 "Allow unlock from iPad"): the Mac-side switch, three states.
/// `unset` (default) = never chosen; a successful iPad setup moves it to `on` (Node, lib/unlock-run.js setup_commit,
/// enabledBy = the device id). `on` = unlock runs. `off_by_owner` = the owner turned it off here; setup never overrides it.
/// Enable and disable are Mac menu only (§ 13.3 physical presence). Node reads the same file (lib/unlock-run.js
/// readSwitch) and watches its folder, so a change here cancels pending unlocks at once (server.js switchChanged).
public enum UnlockSwitchState: String, Equatable, Sendable {
  case unset
  case on
  case offByOwner = "off_by_owner"
}

public struct UnlockSwitchRecord: Equatable, Sendable {
  public var state: UnlockSwitchState
  /// "owner" (turned on in this menu) or the paired device id that set unlock up (Node setup_commit); nil when off/unset.
  public var enabledBy: String?
  /// The file exists but is not a valid v1 record. Node reads that as `unset` (unlock refused); the menu shows the same.
  public var unreadable: Bool
  public init(state: UnlockSwitchState, enabledBy: String? = nil, unreadable: Bool = false) {
    self.state = state; self.enabledBy = enabledBy; self.unreadable = unreadable
  }
}

public enum UnlockSwitch {
  public static let fileName = "unlock-switch.json"
  public static let ownerMark = "owner"

  /// Menu and Settings wording (HIG title case; the state is text, never a dot).
  public static let title = "Allow Unlock from iPad"
  public static func menuTitle(_ s: UnlockSwitchState) -> String { "\(title): \(stateWord(s))" }
  public static func stateWord(_ s: UnlockSwitchState) -> String {
    switch s {
    case .on: return "On"
    case .offByOwner: return "Off"
    case .unset: return "Not Set Up"
    }
  }

  /// One-line explanation under the item / checkbox. `enabledByName` = the device name, or nil when unknown.
  public static func detailLine(_ r: UnlockSwitchRecord, enabledByName: String?) -> String? {
    switch r.state {
    case .on:
      if r.enabledBy == ownerMark { return "Turned on from this Mac" }
      if let n = enabledByName, !n.isEmpty { return "Enabled by \(n)" }
      return nil
    case .offByOwner: return "iPads cannot unlock this Mac."
    case .unset: return "Set up unlock in HyprMux on your iPad, or turn it on here."
    }
  }

  /// The folder Node reads it from: server.js unlockStateDirOf() = dirname(hm-home statePath('unlock-key.pub.json',
  /// ~/.config/cmux-remote/unlock-key.pub.json)): an absolute HYPERMUX_HOME wins, a relative or empty one is ignored.
  public static func stateDir(home: String, env: [String: String] = ProcessInfo.processInfo.environment) -> String {
    if let h = env["HYPERMUX_HOME"], !h.trimmingCharacters(in: .whitespaces).isEmpty, h.hasPrefix("/") { return h }
    return home + "/.config/cmux-remote"
  }

  public static func path(home: String, env: [String: String] = ProcessInfo.processInfo.environment) -> String {
    stateDir(home: home, env: env) + "/" + fileName
  }

  /// Same rule as Node readSwitch: absent = unset; v != 1, an unknown state or bad JSON = unset (marked unreadable).
  public static func read(path: String) -> UnlockSwitchRecord {
    guard let data = FileManager.default.contents(atPath: path) else { return UnlockSwitchRecord(state: .unset) }
    guard let j = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          (j["v"] as? Int) == 1, let m = j["mac"] as? String, let s = UnlockSwitchState(rawValue: m) else {
      return UnlockSwitchRecord(state: .unset, unreadable: true)
    }
    return UnlockSwitchRecord(state: s, enabledBy: j["enabledBy"] as? String)
  }

  /// The one click: unset -> on, on -> off_by_owner, off_by_owner -> on.
  public static func next(_ s: UnlockSwitchState) -> UnlockSwitchState { s == .on ? .offByOwner : .on }

  /// The file Node reads: `{"enabledBy":"owner","mac":"on","v":1}` (on) or `{"mac":"off_by_owner","v":1}`, 0600,
  /// written atomically; the folder is created 0700 when missing. A file that was unreadable is kept once beside it
  /// (`.unreadable`) before it is replaced, never silently lost.
  @discardableResult
  public static func write(_ s: UnlockSwitchState, path: String) throws -> UnlockSwitchRecord {
    guard path.hasPrefix("/") else { throw BridgeError.io("unlock-switch path not absolute") }
    let dir = (path as NSString).deletingLastPathComponent
    if !FileManager.default.fileExists(atPath: dir) {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    if read(path: path).unreadable {
      let aside = path + ".unreadable"
      if !FileManager.default.fileExists(atPath: aside) { try? FileManager.default.copyItem(atPath: path, toPath: aside) }
    }
    var obj: [String: Any] = ["v": 1, "mac": s.rawValue]
    if s == .on { obj["enabledBy"] = ownerMark }
    let data = try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    try BridgeState.writePrivate(path, String(decoding: data, as: UTF8.self))
    return UnlockSwitchRecord(state: s, enabledBy: s == .on ? ownerMark : nil)
  }

  /// The click: reads the current state, writes the next one, returns what was written.
  @discardableResult
  public static func toggle(path: String) throws -> UnlockSwitchRecord { try write(next(read(path: path).state), path: path) }

  /// The paired device's name for "Enabled by <name>" (devices.json `{ devices: [{ id, deviceName, … }] }`). Only the
  /// name is read; nil when absent, unreadable, "owner" or not found.
  public static func deviceName(id: String?, devicesJSON: Data?) -> String? {
    guard let id, id != ownerMark, let d = devicesJSON,
          let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let list = j["devices"] as? [[String: Any]] else { return nil }
    return list.first(where: { ($0["id"] as? String) == id })?["deviceName"] as? String
  }
}
