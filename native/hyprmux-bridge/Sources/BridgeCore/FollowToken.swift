import Foundation
import CryptoKit

/// P48-S04/S09 (HMX-200): what ensure tells the hub about this Mac, read from the files the Node server keeps next to
/// devices.json: `server-id` (24 lowercase hex) and `follow-token` (32 random bytes, base64url, 0600). The hub stores
/// sha256 hex of the token; devices get the token itself from the server (claim, GET /api/pair/me).
/// A failed read is UNKNOWN: ensure sends neither field, and nothing here replaces an unreadable file except an
/// explicit rotate() (owner change, hub 409 follow_token_conflict). An absent token file is minted (link, never
/// over a file that appeared meanwhile), same rule as the Node side.
public struct FollowIdentity: Sendable {
  public let paths: BridgePaths
  public init(paths: BridgePaths) { self.paths = paths }

  public var tokenPath: String { paths.stateDir + "/follow-token" }
  public var serverIdPath: String { paths.stateDir + "/server-id" }
  /// The owner sub the current token was last handed out under; a sign-in by a different sub rotates it.
  public var ownerMarkPath: String { paths.stateDir + "/follow-token-owner" }

  static let tokenBytes = 32

  static func matches(_ s: String, _ re: String) -> Bool { s.range(of: re, options: .regularExpression) != nil }
  static func readTrimmed(_ p: String) -> String? {
    (try? String(contentsOfFile: p, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// The Bridge serverId (hub ID format ^[0-9a-f]{24}$), or nil when absent or unreadable.
  public func serverId() -> String? {
    guard let s = Self.readTrimmed(serverIdPath), Self.matches(s, "^[0-9a-f]{24}$") else { return nil }
    return s
  }

  /// The follow token, minting one only when the file is absent. nil = unknown (kept as is).
  public func token() -> String? {
    if !FileManager.default.fileExists(atPath: tokenPath) { return mint() }
    guard let t = Self.readTrimmed(tokenPath), Self.matches(t, "^[A-Za-z0-9_-]{16,128}$") else { return nil }
    return t
  }

  /// sha256 hex of the token string, the format the hub stores and the follow route hashes (64 lowercase hex).
  public func tokenHash() -> String? { token().map(Self.hash) }
  public static func hash(_ token: String) -> String { SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined() }

  static func newToken() -> String {
    InstallKeySigner.b64url(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
  }

  func mint() -> String? {
    let tok = Self.newToken()
    let tmp = tokenPath + ".mint"
    do { try BridgeState.mkdirPrivate(paths.stateDir) } catch { return nil }
    guard FileManager.default.createFile(atPath: tmp, contents: Data((tok + "\n").utf8), attributes: [.posixPermissions: 0o600]) else { return nil }
    defer { unlink(tmp) }
    if link(tmp, tokenPath) == 0 { return tok }
    if errno == EEXIST, let t = Self.readTrimmed(tokenPath), Self.matches(t, "^[A-Za-z0-9_-]{16,128}$") { return t }
    return nil
  }

  /// Explicit rotation: a new token replaces the file whatever it held (write-then-rename, 0600).
  @discardableResult
  public func rotate(reason: String, logsDir: String?) -> Bool {
    let ok: Bool
    do { try BridgeState.mkdirPrivate(paths.stateDir); try BridgeState.writePrivate(tokenPath, Self.newToken() + "\n"); ok = true } catch { ok = false }
    if let l = logsDir { CoreLog.append("follow-token", [("rotate", reason), ("result", ok ? "ok" : "failed")], logsDir: l) }
    return ok
  }

  /// D10: a sign-in by a different account than the one the token was handed out under (directly, or after a
  /// Sign Out) rotates it; the same account signing back in does not. Returns true when it rotated.
  @discardableResult
  public func noteSignIn(sub: String, previousOwner: String?, logsDir: String?) -> Bool {
    let mark = Self.readTrimmed(ownerMarkPath).flatMap { $0.isEmpty ? nil : $0 }
    let changed = (previousOwner != nil && previousOwner != sub) || (mark != nil && mark != sub)
    if changed { rotate(reason: "owner_change", logsDir: logsDir) }
    if mark != sub { try? BridgeState.writePrivate(ownerMarkPath, sub + "\n") }
    return changed
  }
}

/// P48-S04 rollback safety (chief P1-5): once a hub answers 400 to the new fields (an older hub, strict schema), this
/// process sends {port} only until the next launch.
public final class EnsureBodyMode: @unchecked Sendable {
  public static let shared = EnsureBodyMode()
  private let lock = NSLock()
  private var portOnly = false
  public init() {}
  public var isPortOnly: Bool { lock.lock(); defer { lock.unlock() }; return portOnly }
  func setPortOnly() { lock.lock(); portOnly = true; lock.unlock() }
}
