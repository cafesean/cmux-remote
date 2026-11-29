import Foundation

/// HMX k110 step 2 (requested 2026-11-23: "capture keystrokes when the remote desktop is active … command tab … so that it
/// will actually affect the remote desktop rather than local"; again 2026-11-28: "All key combinations still apply OUTSIDE
/// of hyprmux desktop"). macOS acts on these combos before any app sees them, so the app cannot forward them; the
/// Bridge's key tap swallows exactly these while capture is on and hands them to the app, which sends them to the remote
/// Mac (the remote Bridge's video path takes any table key + mods for the control holder, k220-K2).
/// HMX k220-K3: ⌘Tab, ⌘⇧Tab, ⌘Space, ⌘`, ⌃↑/↓/←/→ (Mission Control, App Exposé, Spaces), ⌘⇧3/4/5 (screenshots),
/// ⌃⌘Q (lock). k220 review R7: in an iPad app on Mac the AppKit main menu takes ⌘Q, ⌘H, ⌥⌘H, ⌘M and ⌃⌘F before
/// UIKit sees them, so the tap captures those too while capture is on (capture is on only while Remote Desktop is active).
/// Force Quit (⌥⌘Esc) and everything else always stays on this Mac.
public enum KeyCombo {
  public static let tab: UInt16 = 48, space: UInt16 = 49, grave: UInt16 = 50
  public static let left: UInt16 = 123, right: UInt16 = 124, down: UInt16 = 125, up: UInt16 = 126
  public static let three: UInt16 = 20, four: UInt16 = 21, five: UInt16 = 23, q: UInt16 = 12, esc: UInt16 = 53, keyH: UInt16 = 4, keyM: UInt16 = 46, keyF: UInt16 = 3
  // CGEventFlags bits
  public static let cmd: UInt64 = 0x100000, shift: UInt64 = 0x20000, opt: UInt64 = 0x80000, ctrl: UInt64 = 0x40000
  /// Only these four bits decide a combo: arrow keys also carry the fn and numeric-pad bits, caps lock its own bit.
  static let modMask: UInt64 = cmd | shift | opt | ctrl

  /// Every combo the tap captures, canonical names (mods in cmd, ctrl, opt, shift order, as the Bridge key table).
  public static let all: [String] = [
    "cmd+tab", "cmd+shift+tab", "cmd+space", "cmd+`", "ctrl+up", "ctrl+down", "ctrl+left", "ctrl+right",
    "cmd+shift+3", "cmd+shift+4", "cmd+shift+5", "cmd+ctrl+q",
    "cmd+q", "cmd+h", "cmd+opt+h", "cmd+m", "cmd+ctrl+f",
  ]

  /// The combo name for a key-down (keycode + flags), or nil when it is not one we capture. Modifiers must match exactly.
  public static func match(keycode: UInt16, flags: UInt64) -> String? {
    let m = flags & modMask
    switch (m, keycode) {
    case (cmd, tab): return "cmd+tab"
    case (cmd | shift, tab): return "cmd+shift+tab"
    case (cmd, space): return "cmd+space"
    case (cmd, grave): return "cmd+`"
    case (ctrl, up): return "ctrl+up"
    case (ctrl, down): return "ctrl+down"
    case (ctrl, left): return "ctrl+left"
    case (ctrl, right): return "ctrl+right"
    case (cmd | shift, three): return "cmd+shift+3"
    case (cmd | shift, four): return "cmd+shift+4"
    case (cmd | shift, five): return "cmd+shift+5"
    case (cmd | ctrl, q): return "cmd+ctrl+q"
    case (cmd, q): return "cmd+q"
    case (cmd, keyH): return "cmd+h"
    case (cmd | opt, keyH): return "cmd+opt+h"
    case (cmd, keyM): return "cmd+m"
    case (cmd | ctrl, keyF): return "cmd+ctrl+f"
    default: return nil   // never ⌥⌘Esc: the one way out if the viewer hangs
    }
  }

  /// k220 review P1-4: the tap takes a combo only while a HyprMux viewer is the frontmost app on this Mac, so a
  /// stale capture (the app lost focus but its heartbeat has not stopped yet) never swallows Cmd+Q in another app.
  public static let viewerBundleIds: Set<String> = ["com.hyprmux.app"]
  public static func viewerIsFrontmost(_ bundleId: String?) -> Bool { bundleId.map { viewerBundleIds.contains($0) } ?? false }

  /// Marker set (kCGEventSourceUserData) on every event the HyprMux screen helper posts, so this Mac's key tap
  /// never swallows input a remote viewer sends to it (Remote Desktop to the same Mac would loop otherwise).
  public static let postedMarker: Int64 = 0x484D_5850   // "HMXP"
}
