import Foundation
import CryptoKit

// MARK: Connect sign-in (PKCE)

public struct ConnectConfig: Equatable, Sendable {
  public var clientId: String
  public var issuer = "https://auth.appmatic.io"
  public var redirectURI = "hyprmux-bridge://oidc-callback"
  /// offline_access is what makes Connect (node-oidc-provider) issue the refresh token completeSignIn requires;
  /// it survives only together with prompt=consent (authorizeURL).
  public var scope = "openid email offline_access hub:app"
  public var resource = "https://hub.appmatic.io/api"
  public init(clientId: String) { self.clientId = clientId }

  /// Sign-in is hidden when the build carries no client id.
  public var signInVisible: Bool { !clientId.isEmpty }
}

public enum SignInState: Equatable, Sendable {
  case signedOut(message: String?)
  case signedIn(ownerSub: String)
  /// Only for a build with no client id; every other failure says what went wrong (SignInFailure.text).
  public static let unavailableText = "Sign-in isn't available yet"
}

/// Why a sign-in attempt ended signed out. `text` is the menu line; `logCode` goes to core.log.
public enum SignInFailure: Error, Equatable, Sendable {
  case noClientId
  case unreachable                       // OIDC discovery failed
  case windowNotOpened                   // ASWebAuthenticationSession.start() returned false
  case cancelled                         // ASWebAuthenticationSessionError.canceledLogin
  case browserError(code: Int)           // any other ASWebAuthenticationSession error
  case callbackError(String)             // ?error= on the redirect back
  case badCallback                       // no callback URL, state mismatch, or no code
  case token(status: Int?, error: String?) // token exchange not 200 (nil status = no response)
  case tokenResponse                     // 200 without access token, refresh token or sub
  case saveFailed                        // owner / Keychain / access-token write failed

  public var text: String {
    switch self {
    case .noClientId: return SignInState.unavailableText
    case .unreachable: return "Couldn't reach sign-in"
    case .windowNotOpened: return "Couldn't open the sign-in window"
    case .cancelled: return "Sign-in cancelled"
    case .browserError(let c): return "Sign-in failed: browser error \(c)"
    case .callbackError(let e): return "Sign-in failed: \(e)"
    case .badCallback: return "Sign-in failed: bad callback"
    case .token(let s, _): return "Sign-in failed: token \(s.map(String.init) ?? "no response")"
    case .tokenResponse: return "Sign-in failed: token response incomplete"
    case .saveFailed: return "Sign-in failed: couldn't save the account"
    }
  }

  public var logCode: String {
    switch self {
    case .noClientId: return "no_client_id"
    case .unreachable: return "discovery_failed"
    case .windowNotOpened: return "window_not_opened"
    case .cancelled: return "cancelled"
    case .browserError(let c): return "browser_error_\(c)"
    case .callbackError(let e): return e
    case .badCallback: return "bad_callback"
    case .token(let s, let e): return e ?? (s == nil ? "no_response" : "http_error")
    case .tokenResponse: return "token_response_incomplete"
    case .saveFailed: return "save_failed"
    }
  }

  /// OAuth error codes are short ASCII; anything else (or a value that could carry data) is cut to [A-Za-z0-9._-]{1,64}.
  public static func safeCode(_ s: String?) -> String? {
    guard let s else { return nil }
    let kept = String(String.UnicodeScalarView(s.unicodeScalars.filter {
      ($0.isASCII && CharacterSet.alphanumerics.contains($0)) || "._-".unicodeScalars.contains($0)
    }).prefix(64))
    return kept.isEmpty ? "unknown" : kept
  }
}

/// One line per sign-in step in logs/core.log: step, http status, error code. Never tokens, codes or verifiers:
/// the line builder takes no free text beyond the step name and a sanitized error code.
public enum SignInLog {
  public static func line(step: String, status: Int? = nil, error: String? = nil, at: Date) -> String {
    let f = ISO8601DateFormatter()
    var s = "\(f.string(from: at)) sign-in step=\(step)"
    if let status { s += " status=\(status)" }
    s += " result=" + (SignInFailure.safeCode(error) ?? "ok")
    return s + "\n"
  }

  public static func append(_ line: String, logsDir: String) {
    let fm = FileManager.default
    try? fm.createDirectory(atPath: logsDir, withIntermediateDirectories: true)
    let path = logsDir + "/core.log"
    if !fm.fileExists(atPath: path) { fm.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600]) }
    guard let h = FileHandle(forWritingAtPath: path) else { return }
    defer { try? h.close() }
    _ = try? h.seekToEnd()
    try? h.write(contentsOf: Data(line.utf8))
  }
}

/// One line per Bridge step in logs/core.log (tunnel ensure, agent restarts, pairing, hub session).
/// Values are sanitized codes (letters, digits, . _ -; 64 max): never tokens or pairing codes.
public enum CoreLog {
  public static func line(_ event: String, _ fields: [(String, String?)], at: Date = Date()) -> String {
    var s = "\(ISO8601DateFormatter().string(from: at)) \(event)"
    for (k, v) in fields { if let v { s += " \(k)=\(SignInFailure.safeCode(v) ?? "unknown")" } }
    return s + "\n"
  }

  public static func append(_ event: String, _ fields: [(String, String?)], logsDir: String) {
    SignInLog.append(line(event, fields), logsDir: logsDir)
  }

  /// First 8 characters of a tunnel id (enough to match the hub row, not the whole id).
  public static func idPrefix(_ id: String?) -> String? { id.map { String($0.prefix(8)) } }
}

public enum ConnectAuth {
  public static func verifier() -> String { InstallKeySigner.b64url(Data((0..<32).map { _ in UInt8.random(in: 0...255) })) }
  public static func challenge(_ verifier: String) -> String { InstallKeySigner.b64url(Data(SHA256.hash(data: Data(verifier.utf8)))) }

  public static func authorizeURL(_ c: ConnectConfig, verifier: String, state: String) -> URL? {
    var u = URLComponents(string: c.issuer + "/authorize")
    u?.queryItems = [
      .init(name: "response_type", value: "code"), .init(name: "client_id", value: c.clientId),
      .init(name: "redirect_uri", value: c.redirectURI), .init(name: "scope", value: c.scope),
      .init(name: "resource", value: c.resource), .init(name: "state", value: state),
      .init(name: "code_challenge", value: challenge(verifier)), .init(name: "code_challenge_method", value: "S256"),
      .init(name: "prompt", value: "consent"),
    ]
    return u?.url
  }

  /// Callback handling: any error (incl. redirect_uri_mismatch), state mismatch, or missing code → stay signed out.
  public static func code(fromCallback url: URL?, expectedState: String) -> Result<String, SignInFailure> {
    guard let url, let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return .failure(.badCallback) }
    func q(_ n: String) -> String? { items.first { $0.name == n }?.value }
    if let e = q("error") { return .failure(.callbackError(SignInFailure.safeCode(e)!)) }
    guard q("state") == expectedState, let code = q("code"), !code.isEmpty else { return .failure(.badCallback) }
    return .success(code)
  }

  public typealias SignInError = SignInFailure

  public static func stateAfter(_ r: Result<String, SignInFailure>, ownerSub: String?) -> SignInState {
    switch r {
    case .success where ownerSub != nil: return .signedIn(ownerSub: ownerSub!)
    case .failure(let f): return .signedOut(message: f.text)
    default: return .signedOut(message: SignInFailure.tokenResponse.text)
    }
  }
}

// MARK: Upgrade + checkout poll

public final class CheckoutPoller {
  public static let interval: TimeInterval = 10
  public static let window: TimeInterval = 15 * 60
  public static let checkoutPath = "/api/v1/apps/hyprmux/billing/checkout"
  public static let checkoutBody = "{\"plan\":\"pro\",\"returnTo\":\"bridge\"}"

  public private(set) var ownerSub: String?
  var startedAt: TimeInterval = 0
  var lastPoll: TimeInterval = 0
  public private(set) var active = false
  let clock: BridgeClock

  public init(clock: BridgeClock) { self.clock = clock }

  /// POST checkout with the owner's bearer; returns the Stripe url to open.
  public static func startCheckout(transport: HubTransport, bearer: String) -> URL? {
    let r = transport.send(HubRequest(method: "POST", path: checkoutPath, query: nil,
                                      headers: ["authorization": "Bearer \(bearer)", "content-type": "application/json"],
                                      body: checkoutBody), timeout: 10)
    guard case .response(let s, let d) = r, (200..<300).contains(s),
          let u = (HubEnvelope.data(d)?["url"] as? String) ?? (HubEnvelope.json(d)?["url"] as? String),
          let url = URL(string: u), url.scheme == "https" else { return nil }
    return url
  }

  public static let portalPath = "/api/v1/apps/hyprmux/billing/portal"

  /// POST billing/portal (Connect bearer) → {url}: the Stripe customer portal, https only.
  public static func startPortal(transport: HubTransport, bearer: String) -> URL? {
    let r = transport.send(HubRequest(method: "POST", path: portalPath, query: nil,
                                      headers: ["authorization": "Bearer \(bearer)", "content-type": "application/json"],
                                      body: "{}"), timeout: 10)
    guard case .response(let s, let d) = r, (200..<300).contains(s),
          let u = (HubEnvelope.data(d)?["url"] as? String) ?? (HubEnvelope.json(d)?["url"] as? String),
          let url = URL(string: u), url.scheme == "https" else { return nil }
    return url
  }

  public func begin(ownerSub: String) {
    self.ownerSub = ownerSub
    startedAt = clock.now()
    lastPoll = startedAt
    active = true
  }

  /// Called on the timer; `read` returns the plan for an owner. Fenced to the initiating owner.
  public func tick(currentOwner: String?, read: (String) -> String?) {
    guard active, let o = ownerSub else { return }
    let now = clock.now()
    if currentOwner != o || now - startedAt > Self.window { active = false; return }
    guard now - lastPoll >= Self.interval else { return }
    lastPoll = now
    if read(o) == "pro" { active = false }
  }

  /// hyprmux-bridge://billing/done: one re-read of the CURRENT owner only.
  public func billingDone(currentOwner: String?, read: (String) -> String?) {
    guard let c = currentOwner else { return }
    if read(c) == "pro" { active = false }
    if c != ownerSub { active = false }
  }
}

// MARK: Devices… Remove from plan

public struct HubDevice: Equatable, Sendable {
  public var id: String
  public var deviceId: String
}

/// One paired key on this Mac (server.js GET /api/pair/devices): its local id, the hub ids it is bound to, its name and
/// when it was paired (createdAt, ms since 1970).
public struct LocalDevice: Equatable, Sendable {
  public var id: String
  public var hubDeviceId: String?
  public var installId: String?
  public var deviceName: String?
  public var createdAt: Double?
  /// true for this Mac's own window key (paired on the Mac itself, pairing.js mintLocal): not a phone.
  public var local: Bool
  public init(id: String, hubDeviceId: String?, installId: String?, deviceName: String? = nil, createdAt: Double? = nil, local: Bool = false) {
    self.id = id; self.hubDeviceId = hubDeviceId; self.installId = installId
    self.deviceName = deviceName; self.createdAt = createdAt; self.local = local
  }
}

/// p63 AM-9: one line of "Devices on your plan". A hub row (with this Mac's keys for it), or a phone only this Mac knows
/// (paired by code, no hub row): its keys, merged by hubDeviceId / installId.
public struct PlanDevice: Equatable, Sendable {
  public var title: String
  public var row: HubDevice?
  public var keys: [LocalDevice]
}

public enum DeviceList {
  /// The union of the hub rows and this Mac's keys, one line per phone. Hub rows first, as the hub lists them; then each
  /// phone with no hub row, by its device name and paired date. This Mac's own window key (local) is never listed.
  public static func merge(hub rows: [HubDevice], locals: [LocalDevice], timeZone: TimeZone = .current) -> [PlanDevice] {
    var out = rows.map { PlanDevice(title: $0.deviceId, row: $0, keys: DeviceRemoval.localKeys(for: $0, in: locals)) }
    var groups: [[LocalDevice]] = []
    for k in locals where !k.local && !rows.contains(where: { !DeviceRemoval.localKeys(for: $0, in: [k]).isEmpty }) {
      if let i = groups.firstIndex(where: { $0.contains(where: { samePhone($0, k) }) }) { groups[i].append(k) } else { groups.append([k]) }
    }
    out += groups.map { PlanDevice(title: title($0, timeZone: timeZone), row: nil, keys: $0) }
    return out
  }

  static func samePhone(_ a: LocalDevice, _ b: LocalDevice) -> Bool {
    (a.hubDeviceId != nil && a.hubDeviceId == b.hubDeviceId) || (a.installId != nil && a.installId == b.installId)
  }

  static func title(_ keys: [LocalDevice], timeZone: TimeZone) -> String {
    let name = keys.compactMap(\.deviceName).first { !$0.isEmpty } ?? keys[0].id
    guard let ms = keys.compactMap(\.createdAt).min() else { return name }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = timeZone; f.dateFormat = "yyyy-MM-dd"
    return "\(name), paired \(f.string(from: Date(timeIntervalSince1970: ms / 1000)))"
  }
}

/// Local loopback calls to server.js with SERVER_TOKEN: list this Mac's paired keys, revoke one (200 only).
public protocol LocalServer: AnyObject {
  func localDevices() -> [LocalDevice]?
  func revokeDevice(localId: String) -> Bool
}

/// What one "Remove from plan" did, shown in the menu. Only .removed means this Mac's key is dead.
public enum RemovalResult: Equatable, Sendable {
  case removed(keys: Int)
  /// p63 AM-9: a phone with no install id: nothing names it to the hub, so only this Mac's key is gone.
  case removedFromThisMac(keys: Int)
  case notOnThisMac
  case failed(String)

  public var text: String {
    switch self {
    case .removed: return "Removed from your plan and from this Mac."
    case .removedFromThisMac: return "Removed from this Mac. Other Macs keep their key for it until you remove it there."
    case .notOnThisMac: return "Removed from your plan, but not removed on this Mac: no key on this Mac belongs to it."
    case .failed(let why): return "Not removed: \(why)"
    }
  }
}

public enum DeviceRemoval {
  public static func devicesPath(_ rowId: String) -> String { "/api/v1/apps/hyprmux/devices/\(rowId)" }

  /// This Mac's keys for a hub row: bound to the row id (hubDeviceId) or to its app install id (row deviceId).
  public static func localKeys(for row: HubDevice, in locals: [LocalDevice]) -> [LocalDevice] {
    locals.filter { $0.hubDeviceId == row.id || $0.installId == row.deviceId }
  }

  /// p63 0.6.62: this Mac's key(s) for the row first (core kills each key, writes the tombstone and the hub mark), then
  /// DELETE …/devices/{rowId} (2xx, or 404 when core's hub mark already removed it). A key core did not revoke is a failure.
  public static func remove(row: HubDevice, transport: HubTransport, bearer: String, server: LocalServer) -> RemovalResult {
    guard let locals = server.localDevices() else { return .failed("this Mac's paired devices could not be read.") }
    let keys = localKeys(for: row, in: locals)
    for k in keys where !server.revokeDevice(localId: k.id) { return .failed("this Mac did not revoke its key.") }
    let r = transport.send(HubRequest(method: "DELETE", path: devicesPath(row.id), query: nil,
                                      headers: ["authorization": "Bearer \(bearer)"], body: nil), timeout: 10)
    guard case .response(let s, _) = r, (200..<300).contains(s) || s == 404 else {
      return .failed(keys.isEmpty ? "the hub did not remove it from your plan." : "its key on this Mac is revoked, but the hub did not remove it from your plan.")
    }
    return keys.isEmpty ? .notOnThisMac : .removed(keys: keys.count)
  }

  /// p63 AM-9: a phone with no hub row. Each of its keys goes through core's DELETE /api/pair/devices/:id, which kills the
  /// key, writes the tombstone and sets the hub mark by install id (AM-8), so its keys on the other Macs die too. With no
  /// install id core has nothing to mark, so the result says this Mac only.
  public static func removeLocal(keys: [LocalDevice], server: LocalServer) -> RemovalResult {
    guard !keys.isEmpty else { return .failed("no key on this Mac belongs to it.") }
    for k in keys where !server.revokeDevice(localId: k.id) { return .failed("this Mac did not revoke its key.") }
    return keys.contains { $0.installId != nil } ? .removed(keys: keys.count) : .removedFromThisMac(keys: keys.count)
  }
}
