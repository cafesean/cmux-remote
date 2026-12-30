import Foundation
import Darwin

// p64 PF3 (specs § 2.3 points 2-3): the terminal device of a plain cmux pane (a cmux surface with no tmux behind it).
// cmux's own `tty` record (tree, debug.terminals) is empty for local panes: only an ssh relay fills it, and any shell
// may report one, so it is never trusted. The cmux app starts one session leader per surface on that surface's
// terminal (/usr/bin/login, a child of the app). The helper lists those leaders with their kernel start time and the
// surface ids that readable processes on each terminal carry (CMUX_SURFACE_ID in the environment they started with);
// the Bridge pairs a surface with its leader (lib/pane-fill.js matchCmuxLeader: cmux's own surface creation time
// against the leader's start, and those ids). The shell under login hides its environment (set-id exec) and sudo runs
// as root, so the ids alone are often absent: they only confirm or veto. At fill time the helper re-checks that the same
// leader (pid and start time) still owns that terminal and that no process there names another surface.
// Only the one environment key is read; other environment values are never kept.

/// One row of the process table (only the fields the lookups read).
public struct CmuxProc: Equatable {
  public let pid: Int32
  public let ppid: Int32
  /// Effective uid.
  public let uid: UInt32
  /// Controlling terminal device (e_tdev); -1 (NODEV) = none.
  public let tdev: Int32
  /// Kernel start time, microseconds since 1970.
  public let startUs: Int64
  /// Executable path, read only for a process named cmux; nil otherwise.
  public let path: String?
  public init(pid: Int32, ppid: Int32, uid: UInt32, tdev: Int32, startUs: Int64, path: String?) {
    self.pid = pid; self.ppid = ppid; self.uid = uid; self.tdev = tdev; self.startUs = startUs; self.path = path
  }
}

public protocol CmuxProcessTable {
  /// Every process, or nil when the table cannot be read.
  func processes() -> [CmuxProc]?
  /// The values of `key` in the environment the process started with; nil = unreadable or hidden.
  func environment(pid: Int32, key: String) -> [String]?
  /// "/dev/ttysN" for a terminal device, nil otherwise.
  func ttyPath(dev: Int32) -> String?
}

/// A session leader the cmux app started: its terminal, start time, and the surface ids readable processes there carry.
public struct CmuxLeader: Equatable {
  public let pid: Int32
  public let startUs: Int64
  public let tty: String
  /// Distinct CMUX_SURFACE_ID values (upper-case UUIDs) of this user's processes on that terminal; sorted.
  public let claims: [String]
  /// "pid:startUs": the token the Bridge puts in a cmux fill target.
  public var token: String { "\(pid):\(startUs)" }
}

public enum CmuxSurfaceTTY {
  public static let envKey = "CMUX_SURFACE_ID"
  /// The cmux app's own executable (any install folder, never the bundled CLI under Contents/Resources/bin).
  public static let appSuffix = ".app/Contents/MacOS/cmux"

  /// Every session leader of this user's cmux app that sits on a terminal; nil when the table cannot be read.
  public static func leaders(table: CmuxProcessTable, uid: UInt32 = getuid()) -> [CmuxLeader]? {
    guard let procs = table.processes() else { return nil }
    let apps = Set(procs.filter { $0.uid == uid && ($0.path?.hasSuffix(appSuffix) ?? false) }.map(\.pid))
    var out: [CmuxLeader] = []
    for l in procs where apps.contains(l.ppid) && l.tdev != -1 {
      guard let tty = table.ttyPath(dev: l.tdev), PaneFillWire.isTtyPath(tty) else { continue }
      var claims = Set<String>()
      for p in procs where p.tdev == l.tdev && p.uid == uid {
        for v in table.environment(pid: p.pid, key: envKey) ?? [] { claims.insert(UUID(uuidString: v)?.uuidString ?? "invalid") }
      }
      out.append(CmuxLeader(pid: l.pid, startUs: l.startUs, tty: tty, claims: claims.sorted()))
    }
    return out.sorted { $0.pid < $1.pid }
  }

  /// Fill-time re-check: the leader named by `token` (same pid AND start time) is still a cmux session leader on
  /// `tty`, no process on that terminal names another surface, and no other cmux terminal names this one.
  public static func verify(surface: String, tty: String, token: String, table: CmuxProcessTable, uid: UInt32 = getuid()) -> Bool {
    guard let want = UUID(uuidString: surface)?.uuidString, let all = leaders(table: table, uid: uid),
          let mine = all.first(where: { $0.token == token }), mine.tty == tty else { return false }
    guard mine.claims.allSatisfy({ $0 == want }) else { return false }
    return !all.contains { $0.token != token && $0.claims.contains(want) }
  }

  /// The helper's `--cmux-leaders` answer: one JSON line {"leaders":[{"claims":[...],"pid":N,"start":"us","tty":"..."}]}
  /// ({"leaders":null} when the table cannot be read). No secret: pids, start times, device names, surface ids.
  public static func json(_ leaders: [CmuxLeader]?) -> String {
    let rows: Any = leaders.map { $0.map { ["pid": Int($0.pid), "start": String($0.startUs), "tty": $0.tty, "claims": $0.claims] as [String: Any] } } ?? NSNull()
    let d = try? JSONSerialization.data(withJSONObject: ["leaders": rows], options: [.sortedKeys, .withoutEscapingSlashes])
    return d.map { String(decoding: $0, as: UTF8.self) } ?? #"{"leaders":null}"#
  }

  /// KERN_PROCARGS2 layout: argc (Int32), the exec path, NUL padding, argc argument strings, then the environment
  /// strings up to an empty one. Returns the values of `key`; nil when the buffer is not that layout. The other
  /// strings are compared as bytes and never copied out.
  public static func values(procargs b: [UInt8], count: Int, key: String) -> [String]? {
    let n = min(count, b.count)
    guard n >= 4 else { return nil }
    let argc = Int(Int32(littleEndian: b.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }))
    guard argc >= 0 else { return nil }
    var i = 4
    while i < n && b[i] != 0 { i += 1 }        // exec path
    while i < n && b[i] == 0 { i += 1 }        // padding
    var skipped = 0
    while skipped < argc {                     // argv
      guard i < n else { return nil }
      while i < n && b[i] != 0 { i += 1 }
      i += 1; skipped += 1
    }
    let prefix = Array((key + "=").utf8)
    var out: [String] = []
    while i < n && b[i] != 0 {                 // environment, up to the first empty string
      var j = i
      while j < n && b[j] != 0 { j += 1 }
      if j - i >= prefix.count && b[i..<(i + prefix.count)].elementsEqual(prefix) {
        out.append(String(decoding: b[(i + prefix.count)..<j], as: UTF8.self))
      }
      i = j + 1
    }
    return out
  }
}

/// The live table: sysctl KERN_PROC_ALL, proc_pidpath only for processes named cmux, KERN_PROCARGS2 for one key.
public struct LiveCmuxProcessTable: CmuxProcessTable {
  public init() {}
  public func processes() -> [CmuxProc]? {
    guard let ps = LiveTTYInspector.procs([CTL_KERN, KERN_PROC, KERN_PROC_ALL]) else { return nil }
    return ps.map { p in
      let pid = p.kp_proc.p_pid
      let st = p.kp_proc.p_starttime
      return CmuxProc(pid: pid, ppid: p.kp_eproc.e_ppid, uid: p.kp_eproc.e_ucred.cr_uid, tdev: p.kp_eproc.e_tdev,
                      startUs: Int64(st.tv_sec) * 1_000_000 + Int64(st.tv_usec),
                      path: LiveTTYInspector.comm(p) == "cmux" ? Self.path(pid) : nil)
    }
  }

  static func path(_ pid: Int32) -> String? {
    var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    guard n > 0 else { return nil }
    return String(decoding: buf.prefix(Int(n)).map { UInt8(bitPattern: $0) }, as: UTF8.self)
  }

  public func environment(pid: Int32, key: String) -> [String]? {
    var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
    var argmax: Int32 = 0
    var sz = MemoryLayout<Int32>.size
    guard sysctl(&mib, 2, &argmax, &sz, nil, 0) == 0, argmax > 0 else { return nil }
    var buf = [UInt8](repeating: 0, count: Int(argmax))
    defer { buf.withUnsafeMutableBytes { _ = memset_s($0.baseAddress, $0.count, 0, $0.count) } }   // other values never kept
    var size = buf.count
    var m2: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    guard sysctl(&m2, 3, &buf, &size, nil, 0) == 0 else { return nil }
    return CmuxSurfaceTTY.values(procargs: buf, count: size, key: key)
  }

  public func ttyPath(dev: Int32) -> String? {
    guard dev != -1, let name = devname(dev_t(dev), mode_t(S_IFCHR)) else { return nil }
    return "/dev/" + String(cString: name)
  }
}
