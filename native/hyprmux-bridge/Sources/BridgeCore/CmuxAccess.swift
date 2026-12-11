import Foundation

/// p56 S2b: a fresh cmux refuses the Bridge's LaunchAgent ("Access denied - only processes started inside cmux
/// can connect", default automation.socketControlMode = cmuxOnly). When cmux does not answer the Bridge and the
/// mode is the default, cmuxOnly or off, the Bridge sets the mode to automation in ~/.config/cmux/cmux.json
/// (backup first, a text edit that keeps every other line and comment) and runs `cmux reload-config`.
/// A Mac in password mode with a socket password, or any other mode the person chose, is left as it is.

/// What to do about cmux socket access.
public enum CmuxAccessDecision: Equatable {
  case ok
  case setAutomation
  case leave(String)
}

/// What apply() did.
public enum CmuxAccessApplied: Equatable {
  /// The config was written. backup = the copy of the file as it was, nil when there was no file.
  case written(backup: String?, reloaded: Bool)
  /// Nothing written; the reason (no reason ever carries a value from the file).
  case refused(String)
}

/// Does cmux answer the Bridge? true = GET /api/cmux/tree is 200, false = the server answered otherwise,
/// nil = the local server did not answer (unknown: no action).
public protocol CmuxReachability {
  func cmuxReachable() -> Bool?
}

/// The file system, defaults and the cmux CLI (real in the app, a fake in tests).
public protocol CmuxAccessHost {
  func fileExists(_ path: String) -> Bool
  /// The file's text; nil when it cannot be read.
  func read(_ path: String) -> String?
  /// Writes the whole file, making its folder when missing.
  func write(_ path: String, _ text: String) throws
  func copy(_ from: String, to: String) throws
  /// `defaults read com.cmuxterm.app socketControlMode`, nil when unset.
  func defaultsMode() -> String?
  /// `cmux reload-config` through the bundled CLI; true on exit 0.
  func reloadConfig() -> Bool
  func now() -> Date
}

public struct CmuxAccess {
  public let host: CmuxAccessHost
  public let configPath: String
  /// True when the Bridge holds a cmux socket password (CMUX_SOCKET_PASSWORD); only presence is read.
  public let hasSocketPassword: () -> Bool

  public init(host: CmuxAccessHost, homeDirectory: String = NSHomeDirectory(), hasSocketPassword: @escaping () -> Bool) {
    self.host = host
    self.configPath = (homeDirectory as NSString).appendingPathComponent(BridgeLimits.cmuxConfigRelativePath)
    self.hasSocketPassword = hasSocketPassword
  }

  /// Set automation only when cmux is not reachable AND the mode is unset, cmuxOnly or off.
  public static func decide(probeOK: Bool, mode: String?, hasPassword: Bool) -> CmuxAccessDecision {
    if probeOK { return .ok }
    guard let m = mode else { return .setAutomation }
    if BridgeLimits.cmuxReplaceableModes.contains(m) { return .setAutomation }
    if m == "password" && hasPassword { return .leave("password mode with a socket password") }
    return .leave("socket mode \(m) chosen on this Mac")
  }

  /// The effective mode: cmux.json wins when it sets one, else the Settings window's defaults value.
  public func currentMode() -> String? {
    if host.fileExists(configPath), let text = host.read(configPath), let m = JSONCEdit.socketMode(text) { return m }
    return host.defaultsMode()
  }

  /// Probe, decide and apply once. nil reachability (server not answering) does nothing.
  public func ensure(_ reach: CmuxReachability) -> (CmuxAccessDecision, CmuxAccessApplied?) {
    guard let ok = reach.cmuxReachable() else { return (.leave("bridge server not answering"), nil) }
    let d = Self.decide(probeOK: ok, mode: ok ? nil : currentMode(), hasPassword: hasSocketPassword())
    guard d == .setAutomation else { return (d, nil) }
    return (d, apply())
  }

  /// Backup, edit, reload. A file that exists but cannot be read or parsed is never rewritten.
  public func apply() -> CmuxAccessApplied {
    let newText: String
    var backup: String? = nil
    if host.fileExists(configPath) {
      guard let text = host.read(configPath) else { return .refused("cmux.json could not be read") }
      guard let edited = JSONCEdit.settingSocketMode(text, BridgeLimits.cmuxAutomationMode) else {
        return .refused("cmux.json is not a JSON object")
      }
      let b = configPath + "." + Self.stamp(host.now()) + ".bak"
      do { try host.copy(configPath, to: b) } catch { return .refused("backup failed") }
      backup = b
      newText = edited
    } else {
      newText = JSONCEdit.minimalConfig(BridgeLimits.cmuxAutomationMode)
    }
    do { try host.write(configPath, newText) } catch { return .refused("write failed") }
    return .written(backup: backup, reloaded: host.reloadConfig())
  }

  static func stamp(_ d: Date) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = "yyyyMMdd-HHmmss"
    return f.string(from: d)
  }
}

/// A text edit of cmux.json (JSON with comments and trailing commas) that touches only automation.socketControlMode.
enum JSONCEdit {
  enum Kind { case lbrace, rbrace, lbracket, rbracket, colon, comma, string, other }
  struct Token { let kind: Kind; let start: Int; let end: Int; let depth: Int }

  /// Significant tokens with byte ranges; comments and whitespace skipped. depth = nesting before the token.
  static func tokens(_ b: [UInt8]) -> [Token]? {
    var out: [Token] = []
    var i = 0, depth = 0
    let n = b.count
    while i < n {
      let c = b[i]
      switch c {
      case 0x20, 0x09, 0x0a, 0x0d: i += 1
      case UInt8(ascii: "/") where i + 1 < n && b[i + 1] == UInt8(ascii: "/"):
        while i < n && b[i] != 0x0a { i += 1 }
      case UInt8(ascii: "/") where i + 1 < n && b[i + 1] == UInt8(ascii: "*"):
        i += 2
        while i + 1 < n && !(b[i] == UInt8(ascii: "*") && b[i + 1] == UInt8(ascii: "/")) { i += 1 }
        guard i + 1 < n else { return nil }
        i += 2
      case UInt8(ascii: "\""):
        let s = i
        i += 1
        while i < n && b[i] != UInt8(ascii: "\"") { i += b[i] == UInt8(ascii: "\\") ? 2 : 1 }
        guard i < n else { return nil }
        i += 1
        out.append(Token(kind: .string, start: s, end: i, depth: depth))
      case UInt8(ascii: "{"), UInt8(ascii: "["):
        out.append(Token(kind: c == UInt8(ascii: "{") ? .lbrace : .lbracket, start: i, end: i + 1, depth: depth))
        depth += 1; i += 1
      case UInt8(ascii: "}"), UInt8(ascii: "]"):
        depth -= 1
        guard depth >= 0 else { return nil }
        out.append(Token(kind: c == UInt8(ascii: "}") ? .rbrace : .rbracket, start: i, end: i + 1, depth: depth))
        i += 1
      case UInt8(ascii: ":"): out.append(Token(kind: .colon, start: i, end: i + 1, depth: depth)); i += 1
      case UInt8(ascii: ","): out.append(Token(kind: .comma, start: i, end: i + 1, depth: depth)); i += 1
      default:
        let s = i
        while i < n, !" \t\r\n{}[]:,\"/".utf8.contains(b[i]) { i += 1 }
        if i == s { i += 1 }
        out.append(Token(kind: .other, start: s, end: i, depth: depth))
      }
    }
    return depth == 0 ? out : nil
  }

  static func slice(_ b: [UInt8], _ t: Token) -> String { String(decoding: b[t.start..<t.end], as: UTF8.self) }
  static func isKey(_ b: [UInt8], _ toks: [Token], _ i: Int, _ name: String) -> Bool {
    toks[i].kind == .string && slice(b, toks[i]) == "\"\(name)\"" && i + 1 < toks.count && toks[i + 1].kind == .colon
  }

  /// Index of the matching close token for an open token.
  static func close(_ toks: [Token], _ open: Int) -> Int? {
    let want: Kind = toks[open].kind == .lbrace ? .rbrace : .rbracket
    for j in (open + 1)..<toks.count where toks[j].kind == want && toks[j].depth == toks[open].depth { return j }
    return nil
  }

  /// The last top-level "automation": { … } (JSON's last key wins): (open, close) token indexes.
  static func automation(_ b: [UInt8], _ toks: [Token]) -> (Int, Int)? {
    var found: (Int, Int)? = nil
    for i in toks.indices where toks[i].depth == 1 && isKey(b, toks, i, BridgeLimits.cmuxAutomationObjectKey) {
      if i + 2 < toks.count, toks[i + 2].kind == .lbrace, let c = close(toks, i + 2) { found = (i + 2, c) }
    }
    return found
  }

  /// Value token indexes of socketControlMode keys directly inside the automation object.
  static func modeValues(_ b: [UInt8], _ toks: [Token], _ obj: (Int, Int)) -> [Int] {
    let d = toks[obj.0].depth + 1
    var out: [Int] = []
    for i in (obj.0 + 1)..<obj.1 where toks[i].depth == d && isKey(b, toks, i, BridgeLimits.cmuxSocketModeKey) && i + 2 < obj.1 {
      out.append(i + 2)
    }
    return out
  }

  /// automation.socketControlMode as cmux.json sets it, nil when unset or unreadable.
  static func socketMode(_ text: String) -> String? {
    let b = Array(text.utf8)
    guard let toks = tokens(b), toks.first?.kind == .lbrace, let obj = automation(b, toks),
          let v = modeValues(b, toks, obj).last, toks[v].kind == .string else { return nil }
    let s = slice(b, toks[v])
    return String(s.dropFirst().dropLast())
  }

  static func minimalConfig(_ mode: String) -> String {
    "{\n  \"schemaVersion\": 1,\n  \"\(BridgeLimits.cmuxAutomationObjectKey)\": {\n    \"\(BridgeLimits.cmuxSocketModeKey)\": \"\(mode)\"\n  }\n}\n"
  }

  /// The text with automation.socketControlMode = mode; every other byte kept. nil when not a JSON object.
  static func settingSocketMode(_ text: String, _ mode: String) -> String? {
    let b = Array(text.utf8)
    guard let toks = tokens(b), let first = toks.first, first.kind == .lbrace, let top = close(toks, 0),
          top == toks.count - 1 else { return nil }
    let value = "\"\(mode)\""
    let key = "\"\(BridgeLimits.cmuxSocketModeKey)\""
    var edits: [(Int, Int, String)] = []   // (start, end, replacement) on byte offsets
    if let obj = automation(b, toks) {
      let values = modeValues(b, toks, obj)
      if values.isEmpty {
        let empty = obj.0 + 1 == obj.1
        edits.append((toks[obj.0].end, toks[obj.0].end, "\n    \(key): \(value)" + (empty ? "\n  " : ",")))
      } else {
        for v in values {
          let t = toks[v]
          guard t.kind == .string || t.kind == .other else { return nil }
          edits.append((t.start, t.end, value))
        }
      }
    } else {
      let prev = toks[top - 1]
      if prev.kind != .lbrace && prev.kind != .comma { edits.append((prev.end, prev.end, ",")) }
      var lineStart = true
      var k = toks[top].start - 1
      while k >= 0 && b[k] != 0x0a { if b[k] != 0x20 && b[k] != 0x09 { lineStart = false; break }; k -= 1 }
      let block = "  \"\(BridgeLimits.cmuxAutomationObjectKey)\": {\n    \(key): \(value)\n  }\n"
      edits.append((toks[top].start, toks[top].start, (lineStart ? "" : "\n") + block))
    }
    var out = b
    for e in edits.sorted(by: { $0.0 > $1.0 }) { out.replaceSubrange(e.0..<e.1, with: Array(e.2.utf8)) }
    return String(decoding: out, as: UTF8.self)
  }
}

/// The real file system, `defaults` and the bundled cmux CLI.
public struct LiveCmuxAccessHost: CmuxAccessHost {
  public init() {}
  public func fileExists(_ path: String) -> Bool { FileManager.default.fileExists(atPath: path) }
  public func read(_ path: String) -> String? { try? String(contentsOfFile: path, encoding: .utf8) }
  public func write(_ path: String, _ text: String) throws {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data(text.utf8).write(to: URL(fileURLWithPath: path), options: .atomic)
  }
  public func copy(_ from: String, to: String) throws { try FileManager.default.copyItem(atPath: from, toPath: to) }
  public func defaultsMode() -> String? {
    let (code, out) = Self.run("/usr/bin/defaults", ["read", BridgeLimits.cmuxDefaultsDomain, BridgeLimits.cmuxSocketModeKey])
    let v = out.trimmingCharacters(in: .whitespacesAndNewlines)
    return code == 0 && !v.isEmpty ? v : nil
  }
  public func reloadConfig() -> Bool { Self.run(BridgeLimits.cmuxCLIPath, ["reload-config"]).0 == 0 }
  public func now() -> Date { Date() }

  static func run(_ exe: String, _ args: [String]) -> (Int32, String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: exe)
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return (-1, "") }
    let deadline = Date().addingTimeInterval(BridgeLimits.cmuxReloadTimeoutSeconds)
    while p.isRunning && Date() < deadline { usleep(50_000) }
    if p.isRunning { p.terminate(); return (-1, "") }
    let d = pipe.fileHandleForReading.readDataToEndOfFile()
    return (p.terminationStatus, String(decoding: d, as: UTF8.self))
  }
}

extension LoopbackServer: CmuxReachability {
  /// The Bridge's own cmux check: server.js GET /api/cmux/tree -> bridge.js cmuxTree (200, or 502 cmux_failed).
  public func cmuxReachable() -> Bool? { cmuxTreeStatus().map { $0 == 200 } }

  /// p56 S4: the reply code of GET /api/cmux/tree (200 = cmux ready), nil when the server did not answer.
  public func cmuxTreeStatus() -> Int? {
    let r = transport.send(HubRequest(method: "GET", path: "/api/cmux/tree", query: nil,
                                      headers: ["authorization": "Bearer \(token)"], body: nil), timeout: 5)
    if case .response(let s, _) = r { return s }
    return nil
  }
}
