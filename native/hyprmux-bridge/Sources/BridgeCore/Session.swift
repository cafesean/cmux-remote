import Foundation
import CryptoKit

/// The wired account + phone-access path used by the menu app and the core agent.
public final class BridgeSession {
  public static let hubTimeout: TimeInterval = 10
  public static let planRecheckSeconds: TimeInterval = 300

  public let config: ConnectConfig
  let hub: HubTransport
  let auth: HubTransport
  let state: BridgeState
  let owner: OwnerFiles
  let coordinator: AgentCoordinator
  let agents: AgentService
  let clock: BridgeClock
  let key: Curve25519.Signing.PrivateKey
  public let queue: TunnelDeleteQueue
  public let poller: CheckoutPoller
  var lastSnapshot: EntitlementSnapshot?
  var lastPlanCheck: TimeInterval = -.infinity
  public private(set) var tunnelState: TunnelState?
  public private(set) var plan: String?
  /// Plan management page from the entitlement (https only); nil hides Manage Plan… unless managePortal.
  public private(set) var manageURL: URL?
  /// Entitlement manageUrl == "portal": Manage Plan asks the hub for a Stripe portal session (POST billing/portal).
  public private(set) var managePortal = false
  public var canManagePlan: Bool { manageURL != nil || managePortal }
  /// The tunnel token a 'Tunnel not found' re-ensure already ran for (once per token, never a loop).
  var notFoundHandledFor: String?
  var tunnelLogOffset: UInt64 = 0
  /// P48-S11: the first checkTunnelLog of this process set tunnelLogOffset to the log's end (old lines never count).
  var tunnelLogBaselined = false
  /// P48-S11: follow-identity push (FollowPush.swift). Body mode for this session's ensures (tests pass their own).
  var ensureBodyMode: EnsureBodyMode = .shared
  /// Earliest clock time of the next push; nil until the first core pass (launch-ready).
  var followPushNotBefore: TimeInterval?
  var followPushFailures = 0
  /// The digest this process last pushed ready: a marker that cannot be written never turns into a push per pass.
  var followPushedDigest: String?
  /// B3: the OIDC token endpoint, discovered lazily on core passes (cached on success).
  var tokenEndpoint: String?
  var lastDiscoverAttempt: TimeInterval = -.infinity

  public init(config: ConnectConfig, hub: HubTransport, auth: HubTransport, state: BridgeState, owner: OwnerFiles,
              coordinator: AgentCoordinator, agents: AgentService, clock: BridgeClock, key: Curve25519.Signing.PrivateKey) {
    self.config = config
    self.hub = hub
    self.auth = auth
    self.state = state
    self.owner = owner
    self.coordinator = coordinator
    self.agents = agents
    self.clock = clock
    self.key = key
    queue = TunnelDeleteQueue(path: state.paths.pendingTunnelDeletePath, transport: hub, clock: clock, key: key)
    poller = CheckoutPoller(clock: clock)
  }

  public var ownerSub: String? { owner.readOwner().ownerSub }
  var bearer: String? {
    guard let t = owner.readAccessToken(), t.ownerSub == ownerSub, t.ownerEpoch == owner.readOwner().ownerEpoch else { return nil }
    return t.accessToken
  }

  // MARK: OIDC

  public struct Endpoints: Equatable { public var authorize: String; public var token: String }

  public func discover() -> Endpoints? { discoverWithStatus().endpoints }

  func discoverWithStatus() -> (endpoints: Endpoints?, status: Int?) {
    let r = auth.send(HubRequest(method: "GET", path: "/.well-known/openid-configuration", query: nil, headers: [:], body: nil),
                      timeout: Self.hubTimeout)
    guard case .response(let s, let d) = r else { return (nil, nil) }
    guard s == 200, let j = HubEnvelope.json(d), let a = j["authorization_endpoint"] as? String,
          let t = j["token_endpoint"] as? String else { return (nil, s) }
    return (Endpoints(authorize: a, token: t), s)
  }

  /// B3 (HMX21-05): the token endpoint, re-discovered on a later core pass while it is unknown (offline boot,
  /// issuer down); at most one attempt per BridgeLimits.discoverRetrySeconds; failures go to core.log.
  public func resolveTokenEndpoint() -> String? {
    if let tokenEndpoint { return tokenEndpoint }
    let now = clock.now()
    guard now - lastDiscoverAttempt >= BridgeLimits.discoverRetrySeconds else { return nil }
    lastDiscoverAttempt = now
    let (found, status) = discoverWithStatus()
    guard let ep = found else {
      CoreLog.append("token-discover", [("result", "failed"), ("status", status.map(String.init) ?? "unreachable")], logsDir: state.paths.logsDir)
      return nil
    }
    tokenEndpoint = ep.token
    return ep.token
  }

  /// Appends one sign-in step to logs/core.log (step, http status, error code only).
  public func logSignIn(_ step: String, status: Int? = nil, error: String? = nil) {
    SignInLog.append(SignInLog.line(step: step, status: status, error: error, at: Date(timeIntervalSince1970: clock.now())),
                     logsDir: state.paths.logsDir)
  }

  /// Logs a failure the menu saw (window, cancel, browser error) and returns its menu line.
  public func signInFailed(_ f: SignInFailure, step: String) -> String {
    logSignIn(step, error: f.logCode)
    return f.text
  }

  public struct PendingSignIn: Equatable { public let url: URL; public let verifier: String; public let state: String; public let token: String }

  /// nil = sign-in hidden (no client id) or the issuer is unreachable; beginSignInResult says which.
  public func beginSignIn() -> PendingSignIn? { try? beginSignInResult().get() }

  public func beginSignInResult() -> Result<PendingSignIn, SignInFailure> {
    guard config.signInVisible else { logSignIn("begin", error: SignInFailure.noClientId.logCode); return .failure(.noClientId) }
    let (found, status) = discoverWithStatus()
    guard let ep = found else { logSignIn("discover", status: status, error: SignInFailure.unreachable.logCode); return .failure(.unreachable) }
    logSignIn("discover", status: status)
    var c = config
    c.issuer = ""
    let v = ConnectAuth.verifier()
    let st = ConnectAuth.verifier()
    guard let base = ConnectAuth.authorizeURL(c, verifier: v, state: st),
          var comps = URLComponents(string: ep.authorize) else {
      logSignIn("authorize_url", error: SignInFailure.unreachable.logCode); return .failure(.unreachable)
    }
    comps.queryItems = URLComponents(url: base, resolvingAgainstBaseURL: false)?.queryItems
    guard let url = comps.url else { logSignIn("authorize_url", error: SignInFailure.unreachable.logCode); return .failure(.unreachable) }
    return .success(PendingSignIn(url: url, verifier: v, state: st, token: ep.token))
  }

  static func form(_ items: [(String, String)]) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    return items.map { "\($0.0)=\($0.1.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }.joined(separator: "&")
  }

  struct Tokens { let access: String; let refresh: String?; let exp: TimeInterval; let sub: String; var email: String? = nil }

  func tokenCall(_ endpoint: String, _ items: [(String, String)]) -> Result<Tokens, SignInFailure> {
    let r = auth.send(HubRequest(method: "POST", path: endpoint, query: nil,
                                 headers: ["content-type": "application/x-www-form-urlencoded"], body: Self.form(items)),
                      timeout: Self.hubTimeout)
    guard case .response(let s, let d) = r else { return .failure(.token(status: nil, error: nil)) }
    guard s == 200 else { return .failure(.token(status: s, error: SignInFailure.safeCode(HubEnvelope.errorCode(s, d)))) }
    guard let j = HubEnvelope.json(d), let at = j["access_token"] as? String,
          let sub = Self.jwtSub(at) else { return .failure(.tokenResponse) }
    let exp = clock.now() + ((j["expires_in"] as? Double) ?? 300)
    return .success(Tokens(access: at, refresh: j["refresh_token"] as? String, exp: exp, sub: sub, email: Self.email(j, sub: sub)))
  }

  static func jwtClaims(_ jwt: String) -> [String: Any]? {
    let parts = jwt.split(separator: ".")
    guard parts.count >= 2 else { return nil }
    var s = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while s.count % 4 != 0 { s += "=" }
    guard let d = Data(base64Encoded: s) else { return nil }
    return HubEnvelope.json(d)
  }

  static func jwtSub(_ jwt: String) -> String? { jwtClaims(jwt)?["sub"] as? String }

  /// The account email for the menu: the id token's email claim (same sub), else the access token's.
  static func email(_ tokenResponse: [String: Any], sub: String) -> String? {
    for k in ["id_token", "access_token"] {
      guard let t = tokenResponse[k] as? String, let c = jwtClaims(t), c["sub"] as? String == sub,
            let e = c["email"] as? String, e.contains("@"), !e.contains("\n") else { continue }
      return e
    }
    return nil
  }

  /// The signed-in account's email (owner-email, fenced to the current owner); nil = not known yet.
  public var accountEmail: String? {
    guard let sub = ownerSub, let s = try? String(contentsOfFile: state.paths.ownerEmailPath, encoding: .utf8) else { return nil }
    let parts = s.split(separator: "\n", maxSplits: 1).map(String.init)
    guard parts.count == 2, parts[0] == sub else { return nil }
    let e = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
    return e.isEmpty ? nil : e
  }

  func storeEmail(_ email: String?, sub: String) {
    guard let email, accountEmail != email else { return }
    try? BridgeState.writePrivate(state.paths.ownerEmailPath, sub + "\n" + email + "\n")
  }

  /// Callback → code → tokens. A new person = owner change (R8) first; then refresh token (Keychain) and access file.
  @discardableResult
  public func completeSignIn(_ pending: PendingSignIn, callback: URL?) -> SignInState {
    let c: String
    switch ConnectAuth.code(fromCallback: callback, expectedState: pending.state) {
    case .failure(let f): logSignIn("callback", error: f.logCode); return .signedOut(message: f.text)
    case .success(let got): c = got; logSignIn("callback")
    }
    let r = tokenCall(pending.token, [("grant_type", "authorization_code"), ("code", c), ("redirect_uri", config.redirectURI),
                                      ("client_id", config.clientId), ("code_verifier", pending.verifier), ("resource", config.resource)])
    let t: Tokens
    switch r {
    case .failure(let f):
      if case .token(let s, _) = f { logSignIn("token", status: s, error: f.logCode) } else { logSignIn("token", status: 200, error: f.logCode) }
      return .signedOut(message: f.text)
    case .success(let got) where got.refresh == nil:
      logSignIn("token", status: 200, error: SignInFailure.tokenResponse.logCode)
      return .signedOut(message: SignInFailure.tokenResponse.text)
    case .success(let got): t = got; logSignIn("token", status: 200)
    }
    let refresh = t.refresh!
    let restorePhone: Bool
    do {
      let cur = owner.readOwner()
      restorePhone = shouldRestorePhoneAccess(current: cur.ownerSub, signingIn: t.sub)
      if cur.ownerSub != t.sub {
        if cur.ownerSub != nil {
          try OwnerChange(state: state, coordinator: coordinator, agents: agents, owner: owner, queue: queue, clock: clock).run(newOwner: t.sub)
        } else {
          try owner.writeOwner(OwnerRecord(ownerSub: t.sub, ownerEpoch: cur.ownerEpoch + 1))
        }
      }
      // P48-S09 (D10): a different account than the follow token was handed out under (directly, or after a Sign Out)
      // rotates it; the same account signing back in does not. The next ensure pushes the new hash.
      FollowIdentity(paths: state.paths).noteSignIn(sub: t.sub, previousOwner: cur.ownerSub, logsDir: state.paths.logsDir)
      try owner.storeRefreshToken(refresh)
      let o = owner.readOwner()
      try owner.writeAccessToken(OwnerAccessToken(ownerSub: t.sub, ownerEpoch: o.ownerEpoch, accessToken: t.access, exp: t.exp))
    } catch {
      logSignIn("save", error: SignInFailure.saveFailed.logCode)
      return .signedOut(message: SignInFailure.saveFailed.text)
    }
    storeEmail(t.email, sub: t.sub)
    logSignIn("done")
    registerHubSession()
    try? FileManager.default.removeItem(atPath: state.paths.phoneAccessRestorePath)
    if restorePhone {
      let r = setPhoneAccess(true, port: Int(state.readEnv()["PORT"] ?? "") ?? 0)
      CoreLog.append("phone-access-restore", [("result", r.map(Self.stateCode) ?? "off")], logsDir: state.paths.logsDir)
    }
    return .signedIn(ownerSub: t.sub)
  }

  /// HMX21-05: a same-account sign-in turns Phone access back on (and re-ensures the tunnel) when it was on:
  /// after Sign Out (restore marker = this sub) or after needs-sign-in (owner kept, Phone access still on).
  func shouldRestorePhoneAccess(current: String?, signingIn sub: String) -> Bool {
    if current == sub { return needsSignIn && state.phoneAccessOn }
    guard current == nil, let s = try? String(contentsOfFile: state.paths.phoneAccessRestorePath, encoding: .utf8) else { return false }
    return s.trimmingCharacters(in: .whitespacesAndNewlines) == sub
  }

  static func stateCode(_ t: TunnelState) -> String {
    switch t {
    case .ready: return "ready"
    case .limit: return "limit"
    case .signInRequired: return "sign_in_required"
    case .fairUse: return "fair_use"
    case .unreachable: return "unreachable"
    case .failed: return "failed"
    }
  }

  /// Signed in (owner.json kept) but the tokens were dropped after invalid_grant: the menu offers Sign In… again.
  public var needsSignIn: Bool { ownerSub != nil && owner.refreshToken() == nil }

  /// Core: refresh 60 s before expiry. A failure never signs out or deletes the tunnel (HMX20-04): invalid_grant
  /// (revoked, or rotated by a refresh whose answer was lost) drops only the tokens → needs sign-in; owner,
  /// tunnel agent, Phone access and last-tunnel stay. A network failure keeps everything.
  public func refreshIfNeeded(tokenEndpoint: String?) {
    guard let sub = ownerSub, owner.needsRefresh(now: clock.now()), let rt = owner.refreshToken(), let ep = tokenEndpoint else { return }
    let r = auth.send(HubRequest(method: "POST", path: ep, query: nil, headers: ["content-type": "application/x-www-form-urlencoded"],
                                 body: Self.form([("grant_type", "refresh_token"), ("refresh_token", rt), ("client_id", config.clientId),
                                                  ("resource", config.resource)])), timeout: Self.hubTimeout)
    if case .response(let s, let d) = r, s == 400 || s == 401, HubEnvelope.errorCode(s, d) == "invalid_grant" {
      owner.dropTokens()
      CoreLog.append("needs-sign-in", [("reason", "refresh_invalid_grant")], logsDir: state.paths.logsDir)
      return
    }
    guard case .response(200, let d) = r, let j = HubEnvelope.json(d), let at = j["access_token"] as? String else { return }
    if let newRT = j["refresh_token"] as? String {
      do { try owner.storeRefreshToken(newRT) } catch {
        CoreLog.append("refresh-store-failed", [("code", String((error as NSError).code))], logsDir: state.paths.logsDir)
      }
    }
    storeEmail(Self.email(j, sub: sub), sub: sub)
    let exp = clock.now() + ((j["expires_in"] as? Double) ?? 300)
    try? owner.writeAccessToken(OwnerAccessToken(ownerSub: sub, ownerEpoch: owner.readOwner().ownerEpoch, accessToken: at, exp: exp))
  }

  public func signOut() throws {
    try OwnerChange(state: state, coordinator: coordinator, agents: agents, owner: owner, queue: queue, clock: clock).run(newOwner: nil)
  }

  // MARK: hub app session

  public static let hubSessionPath = "/api/v1/apps/hyprmux/session"

  /// True when the hub app session was created for the current owner.
  public var hubSessionRecorded: Bool {
    guard let sub = ownerSub, let s = try? String(contentsOfFile: state.paths.hubSessionPath, encoding: .utf8) else { return false }
    return s.trimmingCharacters(in: .whitespacesAndNewlines) == sub
  }

  /// POST /apps/hyprmux/session (bearer): creates the hub app user the team gate needs. Recorded per owner on 2xx.
  @discardableResult
  public func registerHubSession() -> Bool {
    guard let b = bearer, let sub = ownerSub else { return false }
    let r = hub.send(HubRequest(method: "POST", path: Self.hubSessionPath, query: nil,
                                headers: ["authorization": "Bearer \(b)", "content-type": "application/json"], body: "{}"),
                     timeout: Self.hubTimeout)
    guard case .response(let s, let d) = r else {
      CoreLog.append("hub-session", [("result", "unreachable")], logsDir: state.paths.logsDir)
      return false
    }
    let ok = (200..<300).contains(s)
    CoreLog.append("hub-session", [("status", String(s)), ("result", ok ? "ok" : HubEnvelope.errorCode(s, d))], logsDir: state.paths.logsDir)
    if ok {
      try? BridgeState.writePrivate(state.paths.hubSessionPath, sub + "\n")
      let u = (HubEnvelope.data(d) ?? HubEnvelope.json(d))?["user"] as? [String: Any]
      if let e = u?["email"] as? String, e.contains("@"), !e.contains("\n") { storeEmail(e, sub: sub) }
    }
    return ok
  }

  /// Core startup: an owner with no recorded hub session (signed in on 0.2.3 or earlier) gets one.
  public func ensureHubSession() {
    guard ownerSub != nil, !hubSessionRecorded else { return }
    registerHubSession()
  }

  // MARK: plan

  /// GET /entitlement (owner) → plan + snapshot.
  public func readEntitlement(for sub: String? = nil) -> (plan: String, snapshot: EntitlementSnapshot)? {
    guard let b = bearer, sub == nil || sub == ownerSub else { return nil }
    let r = hub.send(HubRequest(method: "GET", path: "/api/v1/apps/hyprmux/entitlement", query: nil,
                                headers: ["authorization": "Bearer \(b)"], body: nil), timeout: Self.hubTimeout)
    guard case .response(200, let d) = r else { return nil }
    let j = HubEnvelope.data(d) ?? HubEnvelope.json(d)
    guard let e = (j?["entitlement"] as? [String: Any]) ?? j, let plan = e["plan"] as? String else { return nil }
    let enforced = e["enforced"] as? Bool == true
    let atLimit = tunnelState.map { if case .limit = $0 { return true } else { return false } } ?? false
    // A paid plan, or enforcement off, lifts a Free limit the last ensure hit.
    let snap = EntitlementSnapshot(enforced: enforced, tunnelAllowed: !atLimit || !enforced || plan != "free")
    self.plan = plan
    let manage = e["manageUrl"] as? String
    managePortal = manage == "portal"
    manageURL = manage.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
    return (plan, snap)
  }

  /// Core: plan re-check every 300 s; one re-ensure on the refresh that unblocks the tunnel, only while Phone access is on.
  public func planRecheck(port: Int, force: Bool = false) {
    let now = clock.now()
    guard force || now - lastPlanCheck >= Self.planRecheckSeconds else { return }
    lastPlanCheck = now
    guard let (_, snap) = readEntitlement() else { return }
    if ReEnsurePolicy.shouldEnsure(previous: lastSnapshot, current: snap, phoneAccessOn: state.phoneAccessOn) {
      _ = setPhoneAccess(true, port: port)
    }
    lastSnapshot = snap
  }

  // MARK: phone access

  @discardableResult
  public func setPhoneAccess(_ on: Bool, port: Int) -> TunnelState? {
    if on {
      guard let b = bearer else { tunnelState = .signInRequired; return tunnelState }
      // P48-S04: ensure carries serverId + followTokenHash (sha256 hex of the follow-token file) when they read.
      let c = HubTunnelClient(transport: hub, clock: clock, key: key, follow: FollowIdentity(paths: state.paths),
                              bodyMode: ensureBodyMode, logsDir: state.paths.logsDir)
      tunnelState = (try? PhoneAccess(state: state, coordinator: coordinator).turnOn(client: c, port: port, bearer: b)) ?? .failed("io")
      if case .limit = tunnelState { lastSnapshot = EntitlementSnapshot(enforced: true, tunnelAllowed: false) }
      // The hub handed this tunnel back: a delete queued for it (0.2.3 queued one on every OFF) would kill it.
      if case .ready(let id, _) = tunnelState, let n = try? queue.drop(tunnelId: id), n > 0 {
        CoreLog.append("tunnel-delete", [("dropped", String(n)), ("id", CoreLog.idPrefix(id))], logsDir: state.paths.logsDir)
      }
      return tunnelState
    }
    // OFF only stops the tunnel agent: tunnel-token, last-tunnel and the hostname stay, so ON gets the same tunnel
    // back. The hub tunnel is deleted only on Sign Out or an owner change (OwnerChange).
    CoreLog.append("agent-stop", [("agent", "tunnel"), ("reason", "phone_access_off"), ("caller", "set_phone_access")],
                   logsDir: state.paths.logsDir)
    try? agents.unregister(.tunnel)
    try? state.setPhoneAccess(false)
    tunnelState = nil
    return nil
  }

  /// Core: cloudflared logging 'Tunnel not found' (hub deleted the tunnel under it) re-ensures once per token.
  /// P48-S11: only lines written after this process's first check count; the first check sets the offset to the
  /// log's current end (0 when absent), so an old line no longer re-ensures on every launch.
  public func checkTunnelLog(port: Int) {
    if !tunnelLogBaselined {
      tunnelLogBaselined = true
      let size = (try? FileManager.default.attributesOfItem(atPath: state.paths.tunnelLogPath)[.size] as? NSNumber)?.uint64Value
      tunnelLogOffset = size ?? 0
      return
    }
    guard state.phoneAccessOn, bearer != nil, let tok = state.readTunnelToken(), notFoundHandledFor != tok,
          let h = FileHandle(forReadingAtPath: state.paths.tunnelLogPath) else { return }
    defer { try? h.close() }
    let end = (try? h.seekToEnd()) ?? 0
    if end < tunnelLogOffset { tunnelLogOffset = 0 }
    let from = max(tunnelLogOffset, end > 65536 ? end - 65536 : 0)
    try? h.seek(toOffset: from)
    let text = String(decoding: (try? h.readToEnd()) ?? Data(), as: UTF8.self)
    tunnelLogOffset = end
    guard text.contains("Tunnel not found") else { return }
    notFoundHandledFor = tok
    CoreLog.append("tunnel-not-found", [("action", "re_ensure")], logsDir: state.paths.logsDir)
    _ = setPhoneAccess(true, port: port)
  }

  /// One core pass: delete queue, token refresh, tunnel log check, follow push, plan re-check, checkout poll.
  public func coreTick(port: Int, tokenEndpoint: String? = nil) {
    if let tokenEndpoint, self.tokenEndpoint == nil { self.tokenEndpoint = tokenEndpoint }
    try? queue.process()
    refreshIfNeeded(tokenEndpoint: resolveTokenEndpoint())
    checkTunnelLog(port: port)
    pushFollowIdentityIfNeeded(port: port)
    planRecheck(port: port)
    poller.tick(currentOwner: ownerSub) { readEntitlement(for: $0)?.plan }
  }

  // MARK: devices + upgrade

  public func devices() -> [HubDevice] {
    guard let b = bearer else { return [] }
    let r = hub.send(HubRequest(method: "GET", path: "/api/v1/apps/hyprmux/devices", query: nil,
                                headers: ["authorization": "Bearer \(b)"], body: nil), timeout: Self.hubTimeout)
    guard case .response(200, let d) = r else { return [] }
    let j = HubEnvelope.data(d) ?? HubEnvelope.json(d)
    return ((j?["devices"] as? [[String: Any]]) ?? []).compactMap {
      guard let id = $0["id"] as? String, let dev = $0["deviceId"] as? String else { return nil }
      return HubDevice(id: id, deviceId: dev)
    }
  }

  /// p63 AM-9: the menu list, hub rows plus this Mac's keys with no hub row (code-paired phones); hub rows only without core.
  public func planDevices(server: LocalServer?) -> [PlanDevice] {
    DeviceList.merge(hub: devices(), locals: server?.localDevices() ?? [])
  }

  /// A hub row goes the 0.6.62 way (needs the sign-in); a phone with no hub row is removed through core alone.
  public func removeFromPlan(_ entry: PlanDevice, server: LocalServer) -> RemovalResult {
    guard let row = entry.row else { return DeviceRemoval.removeLocal(keys: entry.keys, server: server) }
    return removeFromPlan(row: row, server: server)
  }

  public func removeFromPlan(row: HubDevice, server: LocalServer) -> RemovalResult {
    guard let b = bearer else { return .failed("this Mac is signed out.") }
    return DeviceRemoval.remove(row: row, transport: hub, bearer: b, server: server)
  }

  /// Upgrade (Free only): checkout returnTo bridge, then poll 10 s x 15 min fenced to this owner.
  public func upgrade() -> URL? {
    guard let b = bearer, let sub = ownerSub, let url = CheckoutPoller.startCheckout(transport: hub, bearer: b) else { return nil }
    poller.begin(ownerSub: sub)
    return url
  }

  /// Manage Plan: the https manageUrl as is, or for "portal" a fresh hub portal session URL (https only).
  public func managePlanURL() -> URL? {
    if let u = manageURL { return u }
    guard managePortal, let b = bearer else { return nil }
    return CheckoutPoller.startPortal(transport: hub, bearer: b)
  }

  /// hyprmux-bridge://billing/done
  public func handleURL(_ url: URL) {
    guard url.scheme == "hyprmux-bridge", url.host == "billing", url.path == "/done" else { return }
    poller.billingDone(currentOwner: ownerSub) { readEntitlement(for: $0)?.plan }
  }
}
