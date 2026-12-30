#!/usr/bin/env node
// cmux-remote server — serves the web UI and proxies /api/cmux/* to the per-machine bridges.
// Holds the machine registry (from env vars or a gitignored config file). The browser only ever
// receives machine LABELS — bridge URLs, secrets, and any tunnel/Access tokens stay on the server.
// No dependencies — plain `node server.js` (needs Node 18+ for global fetch).
//
// Env (a .env in the CWD is auto-loaded):
//   PORT           default 8080 — the UI/proxy port
//   SERVER_SOCKET  absolute path of a UNIX socket to listen on INSTEAD of a TCP port (p19, shared Macs):
//                  its directory must be 0700 and ours; PORT/HOST/SERVER_HOST are then ignored
//   SERVER_TOKEN   token the browser must present on /api/* (empty = open; trusted LAN only)
//   PUBLIC_URL     the address the native app should pair with (e.g. https://mux.example.test); unset = the request Host
//   DEVICES_FILE   paired-device store, default ~/.config/cmux-remote/devices.json (hashed keys only, 0600)
//   PAIR_LOCAL     'off' disables D40 local pairing (no Allow dialog; /api/pair/local answers 403 unavailable).
//                  Default on for macOS. Unsupported in SERVER_SOCKET mode (a unix peer is never local-only).
//
//   Machine registry (any of these, merged by id — nothing is committed to the repo):
//     CMUX_MACHINE_URL / CMUX_MACHINE_SECRET / CMUX_MACHINE_LABEL      — a single default machine
//       (a baseUrl is http(s)://host:port, or unix:/abs/path/bridge.sock for a bridge on a UNIX socket)
//     CMUX_MACHINE_ACCESS_ID / CMUX_MACHINE_ACCESS_SECRET             — optional Cloudflare Access token
//     CMUX_MACHINES   — JSON array [{id,label,baseUrl,secret,accessIdEnv?,accessSecretEnv?}] (extends/overrides)
//       accessIdEnv / accessSecretEnv are env var NAMES (^[A-Z][A-Z0-9_]{0,63}$) holding the Cloudflare
//       Access service token, e.g. "accessIdEnv":"CMUX_MINI_CF_ACCESS_ID". The name wins over raw
//       accessId/accessSecret (still accepted). Missing var -> no headers + a startup note naming the var.
//     CMUX_CONFIG     — path to a gitignored JSON file { "machines": [ ... ] } (extends/overrides)
require('./lib/log-ts').install();   // p41 D206b: ISO timestamp on every log line (see lib/log-ts.js)
const { emptyShadowed } = require('./loadenv');
// p62 S2: HYPERMUX_SECRETS_ON_STDIN=1 -> read the secrets line first, then run main()
// (main() runs once loaded, so every const in it sees them). Unset -> no-op, today's behaviour.
const secretsIn = require('./lib/secrets-stdin');
// D99: the D52 unhandledRejection + D93 uncaughtException guards go in FIRST, before the secrets wait
// and before main() builds anything, so no code path (stdin-secrets mode, a throw during startup, a
// relay that outlives a restart) can run unguarded. Idempotent per process (lib/relay-fail.js).
require('./lib/relay-fail').installProcessGuards();
// D62: the body is main(), not a top-level `return` + self re-require: `bun build --compile` drops a
// top-level return (the body ran before the secrets were read, so auth was open). Same order on node.
if (secretsIn.pending()) secretsIn.loadSecrets({ require: ['SERVER_TOKEN'] }).then(main);
else main();
function main() {
const http = require('http');
const fs = require('fs');
const path = require('path');
const PKG_VERSION = (() => {
  // Bun-compiled runtime: __dirname is the virtual bunfs root, so also read the bundle's Resources/server/package.json
  // (HyprMux Bridge.app/Contents/MacOS/hyprmux-runtime -> ../Resources/server). 0.2.1 reported 0.0.0 and failed its launch check.
  const tries = [path.join(__dirname, 'package.json'), path.join(path.dirname(process.execPath), '..', 'Resources', 'server', 'package.json')];
  for (const p of tries) { try { const v = JSON.parse(fs.readFileSync(p, 'utf8')).version; if (v) return v; } catch (_) {} }
  return '0.0.0';
})();
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || process.env.SERVER_HOST || '127.0.0.1';
const SERVER_TOKEN = secretsIn.get('SERVER_TOKEN');
const { safeEqual } = require('./lib/safe-equal');
const { redactTokens } = require('./lib/redact-tokens');
const PUBLIC_DIR = path.join(require('./lib/pkg-root').pkgRoot(), 'public');   // D62: not the baked build path under bun
// p19: SERVER_SOCKET set → listen on that UNIX socket and open NO TCP port, so no other local user
// can bind the endpoint first and collect SERVER_TOKEN from the tunnel. A bad value refuses to start
// here, before anything is bound — never a silent fall back to TCP. Unset = TCP exactly as before.
const unixListen = require('./lib/unix-listen');
// p41: QR pairing. Device keys are an equal credential to SERVER_TOKEN (see authed below).
// D40: /api/pair/hello names the machine on this Mac (unix: socket or loopback http bridge), read per
// request because MACHINES is built below.
// D40 W1: local pairing asks the person at this Mac with an Allow/Deny dialog (lib/confirm-dialog.js).
const confirmDialog = require('./lib/confirm-dialog');
// p42: plan enforcement, on only for a Mac run by HyprMux Bridge (HMX_PLAN_STATE_DIR = the Bridge state dir).
// Unset = no plan checks (self-hosted behaviour unchanged).
const planPolicyLib = require('./lib/plan-policy');
const HUB_BASE = process.env.HMX_HUB_URL || 'https://hub.appmatic.io';
const planPolicy = process.env.HMX_PLAN_STATE_DIR
  ? planPolicyLib.createPolicy({ stateDir: process.env.HMX_PLAN_STATE_DIR,
    hub: planPolicyLib.createHubClient({ base: HUB_BASE }) })
  : null;
// p63 AM-3: POST /api/pair/grant (hub-signed grant -> device key), only on a HyprMux Bridge (same state dir + hub).
const pairGrant = planPolicy
  ? require('./lib/pair-grant').createPairGrant({ stateDir: process.env.HMX_PLAN_STATE_DIR, hubBase: HUB_BASE, owner: () => planPolicy.owner() })
  : null;
// p57 RD1 R4: Tailscale entries in a paired device's record whenever the direct path can run (a Bridge state dir
// and SERVER_TOKEN set) and Tailscale is logged in. No port: the door opens on demand and its port arrives
// only in the lan-ticket mint reply. Off = no entry and no exec. HMX_TAILSCALE_BIN replaces the CLI lookup (tests).
const tailscaleReachLib = require('./lib/tailscale-reach');
const tailscaleReach = tailscaleReachLib.createTailscaleReach({
  enabled: () => !!process.env.HMX_PLAN_STATE_DIR && !!SERVER_TOKEN,
  exec: (o) => tailscaleReachLib.defaultExec({ ...o, ...(process.env.HMX_TAILSCALE_BIN ? { bins: [process.env.HMX_TAILSCALE_BIN] } : {}) }) });
tailscaleReach.prime();
const pairing = require('./lib/pairing').createPairing({ serverToken: SERVER_TOKEN, publicUrl: process.env.PUBLIC_URL || '', policy: planPolicy, grant: pairGrant,
  direct: () => tailscaleReach.entries(),
  confirm: String(process.env.PAIR_LOCAL || '').toLowerCase() === 'off' ? confirmDialog.disabledConfirm : confirmDialog.createConfirm(),
  localMachine: () => { const m = MACHINES.find((x) => x.socketPath || loopbackHttp(x.baseUrl)); return m ? m.id : null; },
  // D296: an opaque id of this Mac for /api/pair/hello (sha256 of the hostname; the hostname itself is not sent).
  localMac: () => require('crypto').createHash('sha256').update('hyprmux-mac:' + require('os').hostname()).digest('hex').slice(0, 16),
  // p58 U7 (§ 13.10): a revoked/unpaired device loses its unlock enrolment (every Mac) and its pending unlock state.
  onRevoke: (id) => onDeviceRevokedUnlock(id),
  // p58 U6: claim and /api/pair/me carry the unlock public key from the one public record (same as /screen/info keyId).
  unlockKey: () => require('./lib/unlock-pairing').pairingRecord(unlockStateDirOf()) });
const { parseUnixBaseUrl, unixFetch, streamRequest: nodeStreamTo } = require('./lib/unix-fetch');
// f1b-L1/L2 (p57 RD1): the direct listener's cert (Bridge state dir, 0600) and its single-use tickets, minted over
// the tunnel for a device key only. The direct path is the only path (no switch): it runs on every Bridge Mac with
// a state dir. The door itself (f1b-L3, lib/lan-door.js) opens on a mint and closes when idle.
const LAN_STATE_DIR = process.env.HMX_PLAN_STATE_DIR || '';
const LAN_DIRECT = !!LAN_STATE_DIR;   // p57 RD1: the direct path has no switch; it needs a Bridge state dir
const lanCert = LAN_STATE_DIR ? require('./lib/lan-cert').createLanCert({ dir: LAN_STATE_DIR }) : null;
if (lanCert && !LAN_DIRECT) lanCert.disable();
const lanTickets = require('./lib/lan-ticket').createLanTickets({ bootId: require('crypto').randomBytes(8).toString('hex'),
  byId: (id) => pairing.byId(id), owner: () => (planPolicy ? planPolicy.owner() : { ownerSub: null, ownerEpoch: 0 }) });
// f1b-L3: the direct door. Redeem -> { kind: 'device', dev } -> the same plan policy (failClosed) and the same
// handlers as the tunnel path for the ticket's scope; each admitted connection is a tracked plan session, so a
// revoke, pause or downgrade closes it. It dials the server's own inner loopback listener; a server with none
// (a Unix-socket listener) has no direct path (the door answers 503).
const lanDoorLib = require('./lib/lan-door');
const LAN_POLICY_PATH = { rd: '/api/cmux/screen/ws', sessions: '/api/sessions' };
const lanDoor = LAN_DIRECT && planPolicy && lanCert ? lanDoorLib.createLanDoor({
  enabled: () => LAN_DIRECT, serverToken: () => SERVER_TOKEN, cert: lanCert, tickets: lanTickets,
  authorize: (cred, rec) => planPolicy.authorize({ headers: {}, socket: {} }, new URL('http://x' + LAN_POLICY_PATH[rec.scope]), { op: 'api', method: 'GET',
    path: LAN_POLICY_PATH[rec.scope], cred, local: false, machineId: rec.machine, machineIds: machineOrder(), keys: pairing.list(), failClosed: true }),
  track: ({ cred, rec, close }) => planPolicy.track({ cred, machineId: rec.machine, local: false, keys: () => pairing.list(),
    currentDev: () => pairing.byId(cred.dev.id),
    credOk: () => !!pairing.byId(cred.dev.id) && pairing.byId(cred.dev.id).keyHash === cred.dev.keyHash, close }),
  target: (scope, p) => lanInnerTarget(scope, p),
  // Tests only: HMX_LAN_DOOR_LOOPBACK=1 binds the door on 127.0.0.1 alone (never wider) so a boot test can reach it.
  bindHosts: process.env.HMX_LAN_DOOR_LOOPBACK === '1' ? ['127.0.0.1'] : undefined,
  log: (m) => console.log(`${new Date().toISOString()} ${m}`) }) : null;
// The door's session a request arrived on, or null. Its credential is the redeemed device's CURRENT record.
const lanSession = (req) => (lanDoor ? lanDoor.sessionFor(req) : null);
// p57 RD-3: the UDP video lane, bound on the door's addresses; offered only to a screen socket that came through
// the door (scope rd). A tunnel socket has no door session, so it never gets an offer.
const screenUdp = lanDoor ? require('./lib/screen-udp').createScreenUdp({
  hosts: () => lanDoor.endpoints().map((e) => e.host), log: (m) => console.log(`${new Date().toISOString()} ${m}`) }) : null;
// Under Bun the node:http client reads a body ahead without bound, so the download relay dials a raw
// socket there (lib/raw-get.js) to keep the client's backpressure; under Node it keeps http.request.
const streamTo = typeof Bun !== 'undefined' ? require('./lib/raw-get').rawGet : nodeStreamTo;
let SERVER_SOCKET = '';
try { SERVER_SOCKET = unixListen.socketSetting('SERVER_SOCKET', process.env, emptyShadowed); }
catch (e) { console.error(`refusing to start: ${e.code}: ${e.detail}`); process.exit(1); }

// k250: this Mac's machine id, `mac-` + the first 8 of the pairing server id (random, kept in the
// server-id file next to devices.json), so it is the same across restarts and never a hostname.
const LOCAL_MACHINE_ID = () => `mac-${String(pairing.serverId).slice(0, 8)}`;
// Build the machine registry from env + optional config file. Later sources override earlier by id.
const MACHINE_LABEL = require('./lib/machine-label').machineLabel();   // k266: read once at start
function loadMachines() {
  const byId = new Map();
  let envLocal = null;
  if (process.env.CMUX_MACHINE_URL) {
    byId.set('default', envLocal = {
      id: 'default',
      label: MACHINE_LABEL,
      baseUrl: process.env.CMUX_MACHINE_URL,
      secret: secretsIn.get('CMUX_MACHINE_SECRET'),
      accessId: process.env.CMUX_MACHINE_ACCESS_ID || '',
      accessSecret: process.env.CMUX_MACHINE_ACCESS_SECRET || '',
    });
  }
  if (process.env.CMUX_MACHINES) {
    try {
      const arr = JSON.parse(process.env.CMUX_MACHINES);
      if (Array.isArray(arr)) for (const m of arr) if (m && m.id) byId.set(m.id, m);
    } catch (_) { console.error('CMUX_MACHINES: invalid JSON — ignored'); }
  }
  if (process.env.CMUX_CONFIG) {
    try {
      const j = JSON.parse(fs.readFileSync(process.env.CMUX_CONFIG, 'utf8'));
      if (j && Array.isArray(j.machines)) for (const m of j.machines) if (m && m.id) byId.set(m.id, m);
    } catch (_) { console.error(`CMUX_CONFIG (${process.env.CMUX_CONFIG}): unreadable / invalid JSON — ignored`); }
  }
  // k250: the CMUX_MACHINE_URL machine was 'default' on every Bridge, so an app merging several Bridges
  // by machine id lost the second Mac. It now carries a stable per-Mac id (LOCAL_MACHINE_ID); 'default'
  // stays an alias of it (machineById). A CMUX_MACHINES / CMUX_CONFIG row with id 'default' keeps it.
  if (envLocal && byId.get('default') === envLocal && !byId.has(LOCAL_MACHINE_ID())) {
    const id = LOCAL_MACHINE_ID();
    const kept = [...byId];   // same slot: MACHINES[0] is the pick when a request names no machine
    byId.clear();
    for (const [k, m] of kept) if (k === 'default') byId.set(id, { ...m, id, aliasDefault: true }); else byId.set(k, m);
  }
  // p19: a `unix:<path>` baseUrl is a bridge on a UNIX socket. Its path gets the same rules as a
  // listener's, and its directory the same 0700/owner/ancestor check, before this server sends the
  // bridge secret there. Any bad one refuses to start — every bad machine is named, not just the first.
  const bad = [];
  const list = [...byId.values()].map((m) => {
    const baseUrl = String(m.baseUrl || '').replace(/\/$/, '');
    let socketPath;
    try { socketPath = parseUnixBaseUrl(baseUrl) || undefined; }
    catch (e) { bad.push(`${e.code}: machine "${m.id}": ${e.detail}`); }
    return { ...m, baseUrl, socketPath };
  });
  if (bad.length) { for (const b of bad) console.error(`refusing to start: ${b}`); process.exit(1); }
  for (const m of list) if (m.socketPath) {
    try { unixListen.prepareSocketDir(path.dirname(m.socketPath)); }
    catch (e) { console.error(`refusing to start: ${e.code}: machine "${m.id}": ${e.detail}`); process.exit(1); }
  }
  return list;
}
// HMX21-03 (BJ-03): an unreadable server-id is never replaced; the machine id depends on it, so start is
// refused (logged) and the supervisor's restart is the retry.
const MACHINES = (() => {
  try { return loadMachines(); } catch (e) {
    if (e.code !== 'SERVER_ID_UNREADABLE') throw e;
    console.error(`refusing to start: ${e.message}`);
    process.exit(1);
  }
})();

// p19: socket mode (SERVER_SOCKET set, or any unix: machine) exists because on a shared Mac another
// user can bind a loopback TCP port first. A bridge on THIS Mac still reached over http(s) — a stale
// CMUX_MACHINE_URL=http://127.0.0.1:<port>, or the default machine a mistyped CMUX_CONFIG leaves
// behind — would get BRIDGE_SECRET on exactly such a port, so that refuses to start: the local bridge
// must be unix:. Remote http(s) machines stay allowed; TCP mode is untouched.
const SOCKET_MODE = !!SERVER_SOCKET || MACHINES.some((m) => m.socketPath);
// '' unless baseUrl is http(s) to this Mac (127.0.0.0/8, localhost, ::1, 0.0.0.0); else scheme://host
function loopbackHttp(baseUrl) {
  let u; try { u = new URL(baseUrl); } catch (_) { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const local = h === 'localhost' || h.endsWith('.localhost') || /^127\./.test(h) || h === '0.0.0.0'
    || h === '::1' || h === '::' || /^::ffff:(127\.|7f[0-9a-f]{2}:)/.test(h);
  return local ? `${u.protocol}//${u.host}` : '';
}
if (SOCKET_MODE) {
  const tcpLocal = MACHINES.filter((m) => !m.socketPath && loopbackHttp(m.baseUrl));
  for (const m of tcpLocal) {
    console.error(`refusing to start: loopback_tcp_machine: machine "${m.id}": ${loopbackHttp(m.baseUrl)} is a TCP port on this Mac — in socket mode a local bridge must be unix:<socket path>`);
  }
  if (tcpLocal.length) process.exit(1);
}

// BUG2: a registry id first (PWA, unchanged); else the bridge machineId the sessions list reports
// (the native app sends session.machine) via the map lib/sessions-proxy.js learns. Callers that can
// miss it await ensureMachine(id) first (readBody / handleApi below).
// p42 R9: an omitted id selects the first machine the plan allows (the local one first); pure and sync.
// k250: a registry id, or 'default' for the CMUX_MACHINE_URL machine (its id before k250; saved pins keep it).
const machineById = (id) => MACHINES.find((m) => m.id === id) || (id === 'default' ? MACHINES.find((m) => m.aliasDefault) : null) || null;
const findMachine = (id) => (id ? machineById(id) || sessionsProxy.lookup(id) : (planPolicy ? visibleMachinesOrdered()[0] : MACHINES[0])) || null;
const planAllowed = (m) => !planPolicy || !m || planPolicy.allowedMachines(machineOrder()).includes(m.id);
const machinesRefusal = () => planPolicyLib.planLimit('machines');
const ensureMachine = async (id) => { if (id && !machineById(id)) await sessionsProxy.ensure(id); };

// Cloudflare Access service-token headers, for machines reached over a named tunnel gated by CF Access.
// Empty accessId/accessSecret → no headers (LAN / quick-tunnel machines).
// A row may name env vars (accessIdEnv / accessSecretEnv) instead of carrying values; lib/cf-access.js
// resolves either form and sends nothing to unix: socket bridges.
const cfAccess = require('./lib/cf-access');
const relayFail = require('./lib/relay-fail');   // p41 D52
const accessHeaders = (m) => cfAccess.accessHeadersFor(m, process.env);

// p19: the one way this file reaches a bridge. http(s): the global fetch, exactly as before.
// unix:<path>: lib/unix-fetch over the socket — Node's fetch cannot dial a UNIX socket.
function upstream(m, pathAndQuery, init) {
  return m.socketPath ? unixFetch(m.socketPath, pathAndQuery, init) : fetch(`${m.baseUrl}${pathAndQuery}`, init);
}
// The same bridge, answered as a node IncomingMessage (for bodies piped with backpressure).
function streamRequest(m, pathAndQuery, init) {
  return streamTo(m.socketPath ? { socketPath: m.socketPath } : { url: `${m.baseUrl}${pathAndQuery}` }, pathAndQuery, init);
}

// p41 B1: /api/sessions* pass-through (mounted in handleApi next to the completions relay).
const sessionsProxy = require('./lib/sessions-proxy').createSessionsProxy({ machines: MACHINES, upstream, accessHeaders, findMachine, allowed: (m) => planAllowed(m), refusal: () => machinesRefusal(),
  // p42 R5/R9: a session-id route resolved to machine m is an open session ON m (a thread-stream must close on downgrade)
  admitted: (req, res, u, m) => { if (planPolicy) trackPlanSession(req, res, u, planCred(req, u), m.id); } });

// Fetch a bridge endpoint with its secret (+ CF Access token if set) and a hard timeout.
// D52: ONE retry when the connect itself was refused (no byte reached the bridge, so no double send;
// a bridge mid-restart looks exactly like this). Any other failure is not retried. A failure carries
// err.relay = { machine, path, cause, ms, attempts } for relay()'s log line and status choice.
// p41 D133: machines whose bridge advertised sendId dedupe (`x-cmux-send-idem: 1`, set on every
// /cmux/* reply). Per machine, in memory, refreshed on every reply (a downgraded bridge drops out).
// Only these get the send queue + retries; any other machine keeps the one-shot relay, so deploying
// the server before a bridge (max <-> mini) can never type a retried send twice.
const sendIdemMachines = new Set();
function noteSendIdem(m, r) {
  try {
    const v = r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('x-cmux-send-idem') : null;
    if (v === '1') sendIdemMachines.add(m.id); else sendIdemMachines.delete(m.id);
  } catch (_) {}
}
async function bridgeOnce(m, pathAndQuery, opt) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opt.timeout || 15000);
  try {
    const r = await upstream(m, pathAndQuery, {
      ...opt,
      headers: { 'x-bridge-secret': m.secret, ...accessHeaders(m), ...(opt.headers || {}) },
      signal: ctrl.signal,
    });
    noteSendIdem(m, r);
    return r;
  } finally { clearTimeout(timer); }
}
async function bridge(m, pathAndQuery, opt = {}) {
  const t0 = Date.now();
  let attempts = 1;
  try {
    try { return await bridgeOnce(m, pathAndQuery, opt); } catch (e) {
      const replayable = opt.body == null || typeof opt.body === 'string' || Buffer.isBuffer(opt.body);
      if (!replayable || !relayFail.isConnectRefused(e)) throw e;
      await new Promise((r) => setTimeout(r, relayFail.LIMITS.connectRetryDelayMs));
      attempts = 2;
      return await bridgeOnce(m, pathAndQuery, opt);
    }
  } catch (e) {
    try { e.relay = { machine: m.id, path: pathAndQuery, cause: relayFail.classify(e), ms: Date.now() - t0, attempts }; } catch (_) {}
    throw e;
  }
}

// p20 phone alerts: cmux notifications -> Web Push. Always on (RSW-10).
// A broken state file must not take the terminal mirror down with it.
let alerts = null;
{
  try {
    alerts = require('./lib/alerts').createAlerts({ machines: MACHINES, bridge,
      isDevice: (id) => pairing.list().some((d) => d.id === id) });   // D96: a revoked device's Expo token is dropped
    alerts.start();
  } catch (e) {
    alerts = null;
    console.error(`push: failed to start, continuing WITHOUT it: ${(e && e.message) || e}`);
  }
}

// p57 H4: the push row of the health list: the newest Expo send batch of this server (since kept across runs).
const pushHealth = require('./lib/health').createHealth({ checks: [require('./lib/health').pushCheck],
  pushLast: () => require('./lib/expo-push').lastBatch() });

// p27: each machine's Chrome "Allow remote debugging?" dialog, polled every 8s. A dialog that appears
// pushes a phone alert; the page shows an Allow / Deny banner from /api/cmux/chrome-prompt.
const chromePrompts = new Map();
async function pollChromePrompt(m) {
  try {
    const r = await bridge(m, '/cmux/chrome-prompt', { timeout: 12000 });
    const d = await r.json().catch(() => ({}));
    const was = chromePrompts.get(m.id);
    if (d && d.present) {
      chromePrompts.set(m.id, { present: true, app: d.app || 'Google Chrome', text: String(d.text || '').slice(0, 300), buttons: d.buttons || [], since: (was && was.since) || Date.now() });
      if (!(was && was.present) && alerts) {
        alerts.notify({ title: '🔐 Chrome asks to allow remote debugging', body: (MACHINES.length > 1 ? m.label + ': ' : '') + 'Open cmux-remote to Allow or Deny.', tag: 'chrome-prompt-' + m.id, machine: m.id, surface: null })
          .catch(() => {});
      }
    } else chromePrompts.set(m.id, { present: false, error: d && d.error });
  } catch (_) { /* bridge down: keep the last answer */ }
}
if (process.platform === 'darwin' && process.env.NODE_ENV !== 'test') {
  const t = setInterval(() => { for (const m of MACHINES) pollChromePrompt(m); }, 8000);
  if (t.unref) t.unref();
}

// p41 D135: system dialogs on each Mac (bridge /cmux/screen/dialogs, view-gated) -> one NEEDS-YOU
// push per new dialog. Detect + alert only. Always on (RSW-10).
if (alerts && process.env.NODE_ENV !== 'test') {
  require('./lib/mac-dialogs').createDialogWatch({ machines: MACHINES, bridge, notify: (pl) => alerts.notify(pl),
    active: () => alerts.count() + alerts.expoCount() > 0 }).start();
}

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    pragma: 'no-cache',
    expires: '0',
    'surrogate-control': 'no-store',
  });
  res.end(redactTokens(JSON.stringify(obj)));   // S2r
}

// Pass a bridge JSON response straight through (status + body).
// D52: opt.restarting -> a connect-refused answers 503 bridge_restarting + Retry-After (send only; the
// other routes keep their 502 bridge_unreachable contract).
async function relay(res, upstreamPromise, opt = {}) {
  try {
    const r = await upstreamPromise;
    const body = await r.json().catch(() => ({ error: 'bad_upstream' }));
    res.writeHead(r.status, {
      'content-type': 'application/json',
      'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      pragma: 'no-cache',
      expires: '0',
      'surrogate-control': 'no-store',
    });
    res.end(redactTokens(JSON.stringify(body)));   // S2r
  } catch (e) {
    // D52: say WHY (one structured line, no secret/body/query) and tell a restart apart from a fault.
    const info = (e && e.relay) || { cause: relayFail.classify(e) };
    relayFail.log(info);
    if (opt.restarting && relayFail.isConnectRefused(e)) {
      if (res.headersSent) { try { res.end(); } catch (_) {} return; }
      res.setHeader('retry-after', String(relayFail.LIMITS.retryAfterSec));
      return sendJson(res, 503, { error: 'bridge_restarting', retryAfterMs: relayFail.LIMITS.retryAfterSec * 1000 });
    }
    if (res.headersSent) { try { res.end(); } catch (_) {} return; }
    sendJson(res, 502, { error: 'bridge_unreachable' });
  }
}

// k185: image bytes from the bridge (GET /api/cmux/avatar-image). Upstream 200 image/jpeg|png -> the
// bytes streamed with the bridge's Content-Type, Content-Length and Cache-Control; any other status ->
// parsed as JSON and answered as relay() would; a network fault -> relay()'s 502 path.
async function relayBytes(res, upstreamPromise) {
  let r;
  try { r = await upstreamPromise; } catch (e) { return relay(res, Promise.reject(e)); }
  const type = String(r.headers.get('content-type') || '').split(';')[0].trim();
  if (r.status !== 200 || (type !== 'image/jpeg' && type !== 'image/png') || !r.body) return relay(res, Promise.resolve(r));
  const headers = { 'content-type': type, 'cache-control': r.headers.get('cache-control') || 'private, no-store' };
  const len = r.headers.get('content-length');
  if (len) headers['content-length'] = len;
  res.writeHead(200, headers);
  const src = require('stream').Readable.fromWeb(r.body);
  src.on('error', () => { try { res.destroy(); } catch (_) {} });
  src.pipe(res);
}

// D121: remembered sendIds for /api/cmux/send (persisted next to push.json; SEND_IDS_FILE overrides).
const sendIdem = require('./lib/send-idem');
const sendIds = sendIdem.createSendIdem();
// D133: per-surface retry queue for sendId sends whose relay timed out / hit a transient error
// (lib/send-queue.js). The bridge dedupes by the same sendId, so a retry never types twice.
// SEND_RELAY_TIMEOUT_MS / SEND_QUEUE_BACKOFF_MS exist for tests only; unset in production.
const sendQueueLib = require('./lib/send-queue');
const SEND_RELAY_TIMEOUT_MS = Number(process.env.SEND_RELAY_TIMEOUT_MS) || 15000;
const SEND_TRANSIENT_STATUS = new Set([502, 503, 504]);
const SEND_TRANSIENT_ERROR = new Set(['bad_upstream', 'gate_unavailable', 'bridge_restarting']);   // not a bridge write-phase answer
function sendTransient(out) {
  if (out.error) {
    const cause = relayFail.classify(out.error);
    const retry = cause === 'timeout' || relayFail.isConnectRefused(out.error) || relayFail.isTransportError(out.error);
    return { retry, cause };
  }
  const r = out.result;
  if (!SEND_TRANSIENT_STATUS.has(r.status)) return { retry: false };
  const err = r.body && typeof r.body === 'object' ? r.body.error : undefined;
  return (err === undefined || SEND_TRANSIENT_ERROR.has(err)) ? { retry: true, cause: 'http_' + r.status } : { retry: false };
}
const sendQueue = sendQueueLib.createSendQueue({
  limits: process.env.SEND_QUEUE_BACKOFF_MS ? { backoffMs: String(process.env.SEND_QUEUE_BACKOFF_MS).split(',').map(Number) } : {},
  transient: sendTransient,
  attempt: async (it) => {
    try { return await sendIds.run(sendIdem.idemId(it.machine, String(it.surface), it.sendId), async () => {
      const r = await bridge(it.target, '/cmux/send', {
        method: 'POST', headers: { 'content-type': 'application/json' }, timeout: SEND_RELAY_TIMEOUT_MS,
        body: JSON.stringify(it.payload),
      });
      return { status: r.status, body: await r.json().catch(() => ({ error: 'bad_upstream' })) };
    }); } catch (e) {
      if (it.attempts > 1) relayFail.log({ ...((e && e.relay) || { cause: relayFail.classify(e) }), attempts: it.attempts });   // attempt 1 is logged by relay()
      throw e;
    }
  },
});

const lanRoutes = require('./lib/lan-routes').createLanRoutes({ enabled: () => LAN_DIRECT, serverToken: () => SERVER_TOKEN,
  planCred: (req, u) => planCred(req, u), policy: planPolicy, pairing, findMachine, ensureMachine, machineOrder: () => machineOrder(),
  cert: lanCert || { spki: () => null }, tickets: lanTickets, door: lanDoor, sendJson: (res, c, obj) => sendJson(res, c, obj),
  log: (m) => console.log(`${new Date().toISOString()} ${m}`) });

const readBody = require('./lib/read-body').createReadBody({ ensureMachine, sendJson,
  checkMachine: async (mid) => { if (!planPolicy) return null; const m = findMachine(mid); return m && !planAllowed(m) ? machinesRefusal() : null; } });

// ---- download tickets -------------------------------------------------------
// A file download is a NAVIGATION (an <a download> click), and a navigation cannot carry an
// Authorization header. The obvious shortcut — SERVER_TOKEN in the download URL — would put the
// key to the whole UI into browser history, the share sheet, and every log that records query
// strings. So the client trades its token, over an authenticated request, for a short-lived ticket
// bound to ONE machine and ONE path. The ticket is the only credential the download URL carries,
// and it can do nothing except fetch that one file.
//
// Deliberately NOT single-use: iOS Safari sometimes probes a download before fetching it, and a
// resumed byte-range is a second request for the same file. The TTL is the bound instead.
const DL_TICKET_TTL = 120000;
const DL_TICKET_MAX = 64;
const dlTickets = new Map();

// p42 R1: a ticket remembers the credential that minted it ({keyId, credHash}); redemption re-checks that the
// credential still exists unchanged (a revoked key, or a replacement key for the same hub device, kills it).
const credHashOf = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function ticketCred(cred) {
  if (cred && cred.kind === 'server') return { keyId: 'server', credHash: credHashOf(SERVER_TOKEN) };
  if (cred && cred.kind === 'device') return { keyId: cred.dev.id, credHash: cred.dev.keyHash };
  return { keyId: null, credHash: null };
}
function ticketCredOk(tk) {
  if (!tk.keyId) return true;
  if (tk.keyId === 'server') return !!SERVER_TOKEN && tk.credHash === credHashOf(SERVER_TOKEN);
  const d = pairing.byId(tk.keyId);
  return !!d && d.keyHash === tk.credHash;
}
// p42 R9: machine ids in policy order (the local machine first, then config order).
function machineOrder() {
  const lm = MACHINES.find((x) => x.socketPath || loopbackHttp(x.baseUrl));
  return lm ? [lm.id, ...MACHINES.filter((m) => m !== lm).map((m) => m.id)] : MACHINES.map((m) => m.id);
}
function visibleMachinesOrdered() {
  const ids = planPolicy ? planPolicy.allowedMachines(machineOrder()) : machineOrder();
  return ids.map((id) => MACHINES.find((m) => m.id === id)).filter(Boolean);
}
function visibleMachines() {
  if (!planPolicy) return MACHINES;
  const ok = planPolicy.allowedMachines(machineOrder());
  return MACHINES.filter((m) => ok.includes(m.id));
}

const DL_TRANSFER_MAX_MS = 30 * 60 * 1000;
// p42 R5: every admitted request (SSE, screen stream, download included) is an open session until it closes;
// the policy closes it when its key is revoked/replaced or its device/machine stops passing.
function trackPlanSession(req, res, u, cred, machineId, credOk) {
  const keyHash = cred && cred.kind === 'device' ? cred.dev.keyHash : null;
  const untrack = planPolicy.track({ cred, machineId, local: pairing.localOnly(req), keys: () => pairing.list(),
    currentDev: () => (cred && cred.kind === 'device' ? pairing.byId(cred.dev.id) : null),
    credOk: credOk || (() => (cred && cred.kind === 'device' ? !!pairing.byId(cred.dev.id) && pairing.byId(cred.dev.id).keyHash === keyHash : true)),
    close: () => { try { res.destroy(); } catch (_) {} } });
  res.on('close', untrack);
}

function mintDlTicket(machineId, filePath, cred) {
  const now = Date.now();
  for (const [k, v] of dlTickets) if (now - v.at > DL_TICKET_TTL) dlTickets.delete(k);
  const ticket = crypto.randomBytes(24).toString('base64url');
  dlTickets.set(ticket, { machine: machineId, path: filePath, at: now, ...ticketCred(cred) });
  while (dlTickets.size > DL_TICKET_MAX) dlTickets.delete(dlTickets.keys().next().value);
  return ticket;
}

function readDlTicket(ticket) {
  const hit = ticket && dlTickets.get(ticket);
  if (!hit) return null;
  if (Date.now() - hit.at > DL_TICKET_TTL) { dlTickets.delete(ticket); return null; }
  return hit;
}

// Byte passthrough for /api/cmux/fs/download. Everything else here relays JSON; this one relays a
// body that can be gigabytes, so it differs in two ways that matter:
//   * NO fetch timeout. The JSON endpoints abort at 15–20s; a large file legitimately takes longer,
//     and an aborted body is not a slow download, it is a corrupt file.
//   * pipeline(), so backpressure is respected. Looping over the reader and calling res.write()
//     while ignoring its return value — as the SSE relays do, safely, for tiny frames — would
//     buffer the whole file in this process's memory.
async function relayDownload(req, res, u) {
  const tkId = u.searchParams.get('ticket');
  const tk = readDlTicket(tkId);
  if (!tk) return sendJson(res, 403, { error: 'bad_ticket' });
  if (!ticketCredOk(tk)) { dlTickets.delete(tkId); return sendJson(res, 401, { error: 'unauthorized' }); }
  if (planPolicy) {
    const dev = tk.keyId && tk.keyId !== 'server' ? pairing.byId(tk.keyId) : null;
    const refusal = await planPolicy.authorize(req, u, { op: 'download', cred: tk.keyId === 'server' ? { kind: 'server' } : dev ? { kind: 'device', dev } : {},
      local: pairing.localOnly(req), machineId: tk.machine, machineIds: machineOrder(), keys: pairing.list() });
    if (refusal) { dlTickets.delete(tkId); return planPolicyLib.respond(res, refusal); }
    trackPlanSession(req, res, u, tk.keyId === 'server' ? { kind: 'server' } : dev ? { kind: 'device', dev } : {}, tk.machine, () => ticketCredOk(tk));
    const wall = setTimeout(() => { try { res.destroy(); } catch (_) {} }, DL_TRANSFER_MAX_MS);   // R1: transfer <= 30 min
    if (wall.unref) wall.unref();
    res.on('close', () => clearTimeout(wall));
  }
  const m = findMachine(tk.machine);
  if (!m) return sendJson(res, 404, { error: 'no_machine' });
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  const headers = { 'x-bridge-secret': m.secret, ...accessHeaders(m) };
  if (req.headers['range']) headers.range = req.headers['range'];
  // Not fetch: the body is piped with the client's backpressure. (Bun's fetch and its node:http client
  // both read a body ahead without bound, so under Bun this is a raw socket: lib/raw-get.js.)
  let up;
  try {
    up = await streamRequest(m, `/cmux/fs/download?path=${encodeURIComponent(tk.path)}`, { headers, signal: ctrl.signal });
  } catch (_) { return sendJson(res, 502, { error: 'bridge_unreachable' }); }
  const out = { 'cache-control': 'no-store' };
  for (const h of ['content-type', 'content-length', 'content-disposition', 'accept-ranges', 'content-range']) {
    const v = up.headers[h];
    if (v) out[h] = Array.isArray(v) ? v.join(', ') : v;
  }
  res.writeHead(up.statusCode, out);
  try { await pipeline(up, res); } catch (_) { /* client left, or upstream cut */ }
  try { res.end(); } catch (_) {}
}

// p42: which credential authenticated (sync), for the plan policy. Mirrors authed().
function planCred(req, u) {
  const ds = lanSession(req);
  if (ds) {   // f1b-L3: a door request is only its redeemed device; nothing it presents in headers counts
    const dev = pairing.byId(ds.cred.dev.id);
    return dev && dev.keyHash === ds.cred.dev.keyHash ? { kind: 'device', dev } : { kind: 'none' };
  }
  const h = req.headers['authorization'] || '';
  const slots = [h.startsWith('Bearer ') ? h.slice(7) : '', req.headers['x-app-token'] || '', u.searchParams.get('token') || ''];
  if (SERVER_TOKEN && slots.some((c) => c && safeEqual(c, SERVER_TOKEN))) return { kind: 'server' };
  for (const c of slots) { const dev = c && pairing.verifyKey(c); if (dev) return { kind: 'device', dev }; }
  return { kind: SERVER_TOKEN ? 'none' : 'open' };
}

// Client -> server auth. If SERVER_TOKEN is empty, the UI is open (only safe on a trusted LAN).
function authed(req, u) {
  const ds = lanSession(req);
  if (ds) return !!SERVER_TOKEN && lanDoorLib.pathAllowed(ds.scope, u.pathname) && planCred(req, u).kind === 'device';
  if (!SERVER_TOKEN) return true;
  const h = req.headers['authorization'] || '';
  const bearer = h.startsWith('Bearer ') ? h.slice(7) : '';
  const alt = req.headers['x-app-token'] || '';
  const q = u.searchParams.get('token') || '';   // for EventSource, which can't set headers
  return safeEqual(bearer, SERVER_TOKEN) || safeEqual(alt, SERVER_TOKEN) || safeEqual(q, SERVER_TOKEN)
    || !!(pairing.verifyKey(bearer) || pairing.verifyKey(alt) || pairing.verifyKey(q));   // p41 device key
}

const CT = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
// Static assets: short max-age + ETag revalidation (was no-store — every cold load re-shipped
// index.html and app.js through the tunnel, two full round trips before boot could even start).
function serveStatic(req, res, file) {
  const fp = path.join(PUBLIC_DIR, file);
  if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404, { 'cache-control': 'no-store' }); return res.end('not found'); }
    const tag = '"' + crypto.createHash('md5').update(data).digest('hex') + '"';
    const noStoreShell = file === '/' || file === 'index.html' || file === 'app.js' || file === 'sw.js';
    const headers = {
      'content-type': CT[path.extname(fp)] || 'application/octet-stream',
      'cache-control': noStoreShell ? 'no-store, no-cache, must-revalidate' : 'private, max-age=60',
      etag: tag,
    };
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, headers);
    res.end(data);
  });
}

// p41 S2c: /api/cmux/accounts relay. 503 not_secured with an empty SERVER_TOKEN (the API would be
// open). Setup + delete: lib/accounts-limits.js (10/h per caller, 30/h per machine); `fresh=1` once
// per 3 s per caller, else the bridge's cached list is served. Bodies are relayed raw, 1 KiB cap.
const { createAccountLimits, callerKeyOf } = require('./lib/accounts-limits');
const accountLimits = createAccountLimits();
const ACCOUNT_BODY_MAX = 1024;                 // accountBodyMax
const ACCOUNT_NAME_RE = /^[a-z][a-z0-9]{0,5}$/;
// Keyed on the credential that AUTHENTICATED (authed() accepts any one of three): a junk value in
// another slot must not mint a fresh caller key. Device key -> its device id; SERVER_TOKEN -> one key.
function accountCaller(req, u) {
  const h = req.headers['authorization'] || '';
  const slots = [h.startsWith('Bearer ') ? h.slice(7) : '', req.headers['x-app-token'] || '', u.searchParams.get('token') || ''];
  for (const c of slots) if (c && safeEqual(c, SERVER_TOKEN)) return callerKeyOf('server-token');
  for (const c of slots) { const dev = c && pairing.verifyKey(c); if (dev) return callerKeyOf('device:' + dev.id); }
  return null;
}
const { readRaw } = require('./lib/read-raw');
function accountsRelay(req, res, u, p) {
  if (!SERVER_TOKEN) return sendJson(res, 503, { error: 'not_secured' });
  const m = findMachine(u.searchParams.get('machine'));
  if (!m) return sendJson(res, 404, { error: 'no_machine' });
  const caller = accountCaller(req, u);
  if (!caller) return sendJson(res, 401, { error: 'unauthorized' });
  if (req.method === 'GET' && p === '/api/cmux/accounts') {
    const fresh = u.searchParams.get('fresh') === '1' && accountLimits.fresh(caller);
    return relay(res, bridge(m, '/cmux/accounts' + (fresh ? '?fresh=1' : ''), { timeout: 20000 }));
  }
  // D154: passive status (bridge reads transcripts, cached 60 s there)
  if (req.method === 'GET' && p === '/api/cmux/accounts/usage') {
    return relay(res, bridge(m, '/cmux/accounts/usage', { timeout: 20000 }));
  }
  if (req.method === 'POST' && p === '/api/cmux/accounts/setup') {
    return readRaw(req, ACCOUNT_BODY_MAX, (buf) => {
      if (!buf) return sendJson(res, 413, { error: 'too_large' });
      if (!accountLimits.mutation(caller, m.id)) return sendJson(res, 429, { error: 'rate_limited' });
      relay(res, bridge(m, '/cmux/accounts/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: buf, timeout: 30000 }));
    });
  }
  const dm = /^\/api\/cmux\/accounts\/([^/]+)$/.exec(p);
  if (req.method === 'DELETE' && dm) {
    let name = '';
    try { name = decodeURIComponent(dm[1]); } catch (_) { name = ''; }
    if (!ACCOUNT_NAME_RE.test(name) || name === 'a') return sendJson(res, 400, { error: 'bad_name' });
    if (!accountLimits.mutation(caller, m.id)) return sendJson(res, 429, { error: 'rate_limited' });
    return relay(res, bridge(m, '/cmux/accounts/' + name, { method: 'DELETE', timeout: 30000 }));
  }
  return sendJson(res, 404, { error: 'not_found' });
}

// p54 V-4: the read-only Assistant (lib/assistant.js). Its read key is not SERVER_TOKEN and not a
// device key: handleAssistantKey below lets it reach only the session reads; everything else 403 read_only.
let assistApiPort = PORT;
const assistantLib = require('./lib/assistant');
const assistDir = path.join(require('os').homedir(), '.hyprmux', 'assistant');
// This Mac's side: the single writer of the read key (pairing), the init probe and the heartbeat.
const assistantHost = assistantLib.createAssistantHost({
  dir: assistDir, pairing,
  api: { get socket() { return SERVER_SOCKET || ''; }, get url() { return `http://127.0.0.1:${assistApiPort}`; } },
  runtime: process.execPath,
  probeInit: assistantLib.probeInitWith(require('child_process').spawn),
  accounts: require('./lib/accounts').createAccounts(),   // names only: the launcher reads the token itself
});
// The selecting side (this server is the one the app pairs with): the record, the lock, the epoch.
// Every key op goes to the target Mac through its Bridge daemon (POST /cmux/assistant), which forwards
// it to that Mac's own loopback server (POST /api/assistant/host), this server included.
const assistant = assistantLib.createAssistant({
  dir: assistDir,
  serverToken: () => SERVER_TOKEN,
  log: (l) => console.log(l),
  target: async (machine, body) => {
    const m = findMachine(machine);
    if (!m) throw new Error('no_machine');
    const r = await bridge(m, '/cmux/assistant', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), timeout: assistantLib.HOST_RELAY_MS });
    return { status: r.status, body: await r.json().catch(() => null) };
  },
  launch: async ({ machine, cwd, command }) => {
    const m = findMachine(machine);
    if (!m) throw new Error('no_machine');
    const r = await bridge(m, '/cmux/new-workspace', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd, command }), timeout: 20000 });
    const b = await r.json().catch(() => ({}));
    if (r.status !== 200 || !b.workspace) throw new Error('launch_failed');
    return { workspace: b.workspace, surface: b.id || null };
  },
  close: async ({ machine, workspace }) => {
    const m = findMachine(machine);
    if (!m) return;
    await bridge(m, '/cmux/close-workspace', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace, force: true }), timeout: 20000 });
  },
});
// POST /api/assistant/host: only this Mac's own Bridge daemon, which presents its BRIDGE_SECRET over
// loopback (or the 0700 server socket). Not a client route: no SERVER_TOKEN or device key opens it.
function handleAssistantHost(req, res) {
  const sec = req.headers['x-bridge-secret'] || '';
  const ours = !!sec && MACHINES.some((m) => m.secret && safeEqual(sec, m.secret));
  if (req.method !== 'POST' || !ours || !(SERVER_SOCKET || pairing.localOnly(req))) return sendJson(res, 403, { error: 'forbidden' });
  return readBody(req, (b) => {
    assistantHost.handle(b).then((r) => { if (!res.destroyed && !(res.socket && res.socket.destroyed)) sendResult(res, r); },   // req.destroyed is true once its body is read
      () => sendJson(res, 500, { error: 'assistant_failed' }));
  });
}
const sendResult = (res, r) => sendJson(res, r.status, r.body);

async function handleAssistantKey(req, res, u) {
  const p = u.pathname;
  const cred = assistantHost.presentedKey(req, u);
  if (!cred) return sendJson(res, 401, { error: 'unauthorized' });
  if (!assistantLib.readAllowed(req.method, p)) return sendJson(res, 403, { error: 'read_only' });
  req.cmuxRes = res;
  if (p === '/api/assistant/ready') return readBody(req, (b) => sendResult(res, assistantHost.ready(cred, b || {})));
  const qm = u.searchParams.get('machine');
  if (qm) await ensureMachine(qm).catch(() => {});
  if (await sessionsProxy.handle(req, res, u)) return;
  return sendJson(res, 404, { error: 'not_found' });
}

async function handleApi(req, res, u) {
  const p = u.pathname;
  // THE ONE ROUTE THAT IS NOT SERVER_TOKEN-GATED, because it is reached by navigation rather than
  // by fetch: it carries its own credential, a ticket minted below for a single path.
  if (req.method === 'GET' && p === '/api/cmux/fs/download') return relayDownload(req, res, u);
  // p41 pairing: each route has its own rule (start: SERVER_TOKEN or local-only; claim: the one-time
  // code is the credential), so it is dispatched before the SERVER_TOKEN gate and checks for itself.
  if (p.startsWith('/api/pair/')) return pairing.handle(req, res, u);
  // f1b-L2: the direct-path mint + pin-fail report check their own credential (device key only, never authed()).
  if (lanRoutes.handles(p)) return lanRoutes.handle(req, res, u);
  // p54 V-4: an Assistant read key is handled on its own path (never falls through to authed()).
  if (p === '/api/assistant/host') return handleAssistantHost(req, res);
  if (p.startsWith('/api/') && assistantHost.presentsAssistantKey(req, u)) return handleAssistantKey(req, res, u);
  if (!authed(req, u)) return sendJson(res, 401, { error: 'unauthorized' });
  req.cmuxRes = res;   // lib/read-body.js answers 500 through it if a body handler throws
  // BUG2: GET/query routes carry ?machine=; same bridge-machineId learning as readBody does for bodies.
  // p42 R9: /api/sessions?machine=<alias> too, so a cold alias of a disallowed machine resolves (402, not 404).
  if ((p.startsWith('/api/cmux/') && !p.startsWith('/api/cmux/fs/download')) || p === '/api/sessions' || p === '/api/sessions-stream' || p.startsWith('/api/sessions/') || p === '/api/health') {   // p57 H1: health too
    const qm = u.searchParams.get('machine');
    if (qm) await ensureMachine(qm).catch(() => {});
  }
  // p42 R1(a): plan policy after the sync credential check; ?machine= is checked on its canonical (registry) id.
  if (planPolicy) {
    const qm = u.searchParams.get('machine');
    const cm = qm ? findMachine(qm) : null;
    const refusal = await planPolicy.authorize(req, u, { op: 'api', cred: planCred(req, u), local: pairing.localOnly(req), method: req.method, path: p,
      machineId: cm ? cm.id : null, machineIds: machineOrder(), keys: pairing.list() });
    if (refusal) return planPolicyLib.respond(res, refusal);
    trackPlanSession(req, res, u, planCred(req, u), cm ? cm.id : null);
  }

  // RD2-d1 (p57 § 6.3.1): this device's Remote Desktop prefs, on its own record. Only a paired device's own
  // credential (tunnel key or door session, via planCred) sets them; a revoked key fails authed() above, a plan
  // refusal (downgrade, pause) is answered by the policy above. The server token or an open server is not a device.
  if (p === '/api/screen/prefs' && (req.method === 'GET' || req.method === 'POST')) {
    const cred = planCred(req, u);
    if (cred.kind !== 'device') return sendJson(res, 403, { error: 'device_only' });
    if (req.method === 'GET') { const r = pairing.screenPrefs(cred.dev.id); return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: 'not_found' }); }
    return readBody(req, (b) => {
      if (!b || typeof b !== 'object' || typeof b.fitToDevice !== 'boolean' || Object.keys(b).some((k) => k !== 'fitToDevice')) return sendJson(res, 400, { error: 'bad_request' });
      const r = pairing.setScreenPrefs(cred.dev.id, { fitToDevice: b.fitToDevice });
      if (r === 'ok') return sendJson(res, 200, pairing.screenPrefs(cred.dev.id));
      return sendJson(res, r === 'not_found' ? 404 : 500, { error: r });
    });
  }

  // ----- p41 S2c Claude accounts (names only; the token never passes through here) -----
  if (p === '/api/cmux/accounts' || p.startsWith('/api/cmux/accounts/')) return accountsRelay(req, res, u, p);

  // ----- p57 H1 health list: GET /api/health?machine= -> the bridge's /cmux/health ({ checks, at }) -----
  if (req.method === 'GET' && p === '/api/health') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const up = bridge(m, '/cmux/health', { timeout: require('./config/limits').get('health', 'relayTimeoutMs') });
    // p57 H4: phone alerts are sent by THIS server (lib/alerts.js -> lib/expo-push.js), so the push row joins
    // only the answer for this server's own Mac, placed before single-copy (specs §2.1 order).
    if (!alerts || !(m.socketPath || loopbackHttp(m.baseUrl))) return relay(res, up);
    return relay(res, up.then(async (r) => {
      if (r.status !== 200) return r;
      const body = await r.json().catch(() => null);
      if (!body || !Array.isArray(body.checks)) return { status: r.status, json: async () => body || { error: 'bad_upstream' } };
      const [push] = await pushHealth.run();
      const checks = body.checks.filter((c) => c && c.id !== 'push');
      const at = checks.findIndex((c) => c.id === 'single-copy');
      if (push) checks.splice(at < 0 ? checks.length : at, 0, push);
      return { status: 200, json: async () => ({ ...body, checks }) };
    }));
  }

  // ----- p57 H2 button fix: POST /api/health/fix {machine, id} -> the bridge's POST /cmux/health/fix {id} -----
  if (req.method === 'POST' && p === '/api/health/fix') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/health/fix', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: typeof b.id === 'string' ? b.id : '' }), timeout: require('./config/limits').get('health', 'fixTimeoutMs') }));
    }, 4096);
  }

  // ----- p41 D152 task file: GET ?machine=&name= ; POST/PATCH /item {machine, name, text|id,done,text} -----
  if (req.method === 'GET' && p === '/api/cmux/tasks') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    return relay(res, bridge(m, `/cmux/tasks?${new URLSearchParams({ name: u.searchParams.get('name') || '' })}`, { timeout: 10000 }));
  }
  if ((req.method === 'POST' || req.method === 'PATCH') && p === '/api/cmux/tasks/item') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      const fwd = req.method === 'POST' ? { name: b.name, text: b.text } : { name: b.name, id: b.id, done: b.done, text: b.text };
      relay(res, bridge(m, '/cmux/tasks/item', { method: req.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(fwd), timeout: 10000 }));
    }, require('./lib/tasks').LIMITS.bodyMax);
  }

  // ----- k185 avatars: GET/PUT ?machine= (JSON relay); POST image ?machine=&target=&key=&color=&emoji= (raw
  // bytes, 256 KB cap here and on the bridge); GET image ?machine=&id= (relayBytes) -----
  if (p === '/api/cmux/avatars' || p === '/api/cmux/avatar-image') {
    const AV = require('./lib/avatars').LIMITS;
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    if (req.method === 'GET' && p === '/api/cmux/avatars') return relay(res, bridge(m, '/cmux/avatars', { timeout: 10000 }));
    if (req.method === 'PUT' && p === '/api/cmux/avatars') {
      return readRaw(req, AV.putMax, (buf) => {
        if (!buf) return sendJson(res, 413, { error: 'too_large' });
        relay(res, bridge(m, '/cmux/avatars', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: buf, timeout: 10000 }));
      });
    }
    if (req.method === 'POST' && p === '/api/cmux/avatar-image') {
      return readRaw(req, AV.imageMax, (buf) => {
        if (!buf) return sendJson(res, 413, { error: 'too_large' });
        const q = new URLSearchParams();
        for (const k of ['target', 'key', 'color', 'emoji']) { const v = u.searchParams.get(k); if (v != null) q.set(k, v); }
        relay(res, bridge(m, `/cmux/avatar-image?${q}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: buf, timeout: 15000 }));
      });
    }
    if (req.method === 'GET' && p === '/api/cmux/avatar-image') {
      return relayBytes(res, bridge(m, `/cmux/avatar-image?${new URLSearchParams({ id: u.searchParams.get('id') || '' })}`, { timeout: 10000 }));
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  // ----- p27 Chrome "Allow remote debugging?" -----
  if (req.method === 'GET' && p === '/api/cmux/chrome-prompt') {
    return sendJson(res, 200, { machines: visibleMachines().map((m) => ({ id: m.id, label: m.label, ...(chromePrompts.get(m.id) || { present: false }) })) });
  }
  if (req.method === 'POST' && p === '/api/cmux/chrome-prompt') {
    return readBody(req, async (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      try {
        const r = await bridge(m, '/cmux/chrome-prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: b.action }), timeout: 15000 });
        const d = await r.json().catch(() => ({}));
        chromePrompts.delete(m.id);
        setTimeout(() => pollChromePrompt(m), 800);
        return sendJson(res, r.status, d);
      } catch (_) { return sendJson(res, 502, { error: 'bridge_unreachable' }); }
    });
  }

  // ----- p20 phone alerts -----
  if (p.startsWith('/api/push/')) {
    if (!alerts) return sendJson(res, 404, { error: 'push_disabled' });
    if (req.method === 'GET' && p === '/api/push/key') {
      return sendJson(res, 200, { publicKey: alerts.publicKey(), devices: alerts.count(),
        subscribed: alerts.has(u.searchParams.get('endpoint') || '') });
    }
    if (req.method === 'POST' && (p === '/api/push/subscribe' || p === '/api/push/unsubscribe' || p === '/api/push/test')) {
      return readBody(req, async (b) => {
        if (!b) return sendJson(res, 400, { error: 'bad_json' });
        try {
          if (p === '/api/push/subscribe') {
            return alerts.subscribe(b.subscription, req.headers.origin || '')
              ? sendJson(res, 200, { ok: true, devices: alerts.count() }) : sendJson(res, 400, { error: 'bad_subscription' });
          }
          if (p === '/api/push/unsubscribe') return sendJson(res, 200, { ok: alerts.unsubscribe(String(b.endpoint || '')), devices: alerts.count() });
          const results = await alerts.test(b.endpoint ? String(b.endpoint) : '');
          return sendJson(res, 200, { ok: results.length > 0 && results.every((x) => x.ok), results });
        } catch (e) { return sendJson(res, 500, { error: 'push_error', detail: (e && e.message) || String(e) }); }
      });
    }
    // D96: the native app's Expo push token. Device-key auth (the gate above); the token is tied to the
    // device that registered it, so revoking that device stops its pushes.
    if (p === '/api/push/register' && (req.method === 'POST' || req.method === 'DELETE')) {
      return readBody(req, (b) => {
        if (!b) return sendJson(res, 400, { error: 'bad_json' });
        if (req.method === 'DELETE') {
          return sendJson(res, 200, { ok: alerts.unregisterExpo({ installationId: String(b.installationId || ''), token: String(b.token || '') }), devices: alerts.expoCount() });
        }
        const dev = pairing.presentedDevice(req, u);
        return alerts.registerExpo({ token: b.token, installationId: b.installationId, platform: b.platform, deviceId: dev ? dev.id : null })
          ? sendJson(res, 200, { ok: true, devices: alerts.expoCount() }) : sendJson(res, 400, { error: 'bad_registration' });
      });
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  if (req.method === 'GET' && p === '/api/cmux/machines') {
    return sendJson(res, 200, { machines: visibleMachines().map((m) => ({ id: m.id, label: m.label })) });
  }
  // One-round-trip boot: machines + the (default) machine's tree together. Cold load over a tunnel is
  // RTT-bound — the old machines→tree serial chain cost two full round trips before the UI could pick a tab.
  if (req.method === 'GET' && p === '/api/cmux/bootstrap') {
    const machines = MACHINES.map((m) => ({ id: m.id, label: m.label }));
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 200, { machines, machine: null, workspaces: [] });
    try {
      const r = await bridge(m, '/cmux/tree');
      const d = await r.json().catch(() => ({}));
      return sendJson(res, 200, { machines, machine: m.id, workspaces: (d && d.workspaces) || [], error: (d && d.error) || undefined,
        capabilities: (d && d.capabilities) || undefined });
    } catch (_) { return sendJson(res, 200, { machines, machine: m.id, workspaces: [], error: 'bridge_unreachable' }); }
  }
  // p17: every machine's tree in one round trip, for the attention sidebar. The fan-out is parallel
  // and each bridge has its own timeout, so a dead machine costs the others nothing — it comes back
  // as {ok:false, error} in its own slot instead of failing the call. Labels and ids only.
  if (req.method === 'GET' && p === '/api/cmux/fleet') {
    const results = await Promise.allSettled(MACHINES.map(async (m) => {
      // Keep the fleet's bridge budget aligned with /tree. Under cmux contention the bridge can
      // answer after eight seconds; aborting sooner falsely marks a live local machine unreachable.
      const r = await bridge(m, '/cmux/tree', { timeout: 15000 });
      const d = await r.json().catch(() => ({ error: 'bad_upstream' }));
      if (!r.ok || (d && d.error)) {
        return { id: m.id, label: m.label, ok: false, error: (d && d.error) || ('http_' + r.status), workspaces: [] };
      }
      return { id: m.id, label: m.label, ok: true, workspaces: (d && d.workspaces) || [], capabilities: (d && d.capabilities) || undefined };
    }));
    const machines = results.map((x, i) => (x.status === 'fulfilled' ? x.value
      : { id: MACHINES[i].id, label: MACHINES[i].label, ok: false, error: 'bridge_unreachable', workspaces: [] }));
    return sendJson(res, 200, { at: Date.now(), machines });
  }
  // Full workspace > tab tree (replaces the old workspace-as-tab /tabs).
  if (req.method === 'GET' && p === '/api/cmux/tree') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    return relay(res, bridge(m, '/cmux/tree'));
  }
  // Trade the caller's SERVER_TOKEN for a ticket the download navigation can carry in its URL.
  // The path is NOT validated here — the bridge's realpath jail is the authority on what may be
  // read, and duplicating that check on this side would only create a second, weaker copy of it.
  if (req.method === 'GET' && p === '/api/cmux/fs/download-ticket') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const fp = u.searchParams.get('path') || '';
    if (!fp) return sendJson(res, 400, { error: 'bad_path' });
    return sendJson(res, 200, { ticket: mintDlTicket(m.id, fp, planCred(req, u)), ttl: DL_TICKET_TTL });
  }
  // ----- filesystem browse (p4): relay to the bridge, allow-listed params only -----
  if (req.method === 'GET' && p.startsWith('/api/cmux/fs/')) {
    const sub = p.slice('/api/cmux/fs/'.length);
    if (!['roots', 'list', 'read'].includes(sub)) return sendJson(res, 404, { error: 'not_found' });
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    // Re-serialise rather than forwarding the raw query string — the client cannot smuggle
    // extra parameters through to the bridge.
    const qs = new URLSearchParams();
    for (const k of ['path', 'offset', 'limit', 'h', 'hidden']) {
      const v = u.searchParams.get(k);
      if (v != null && v !== '') qs.set(k, v);
    }
    const q = qs.toString();
    return relay(res, bridge(m, `/cmux/fs/${sub}${q ? '?' + q : ''}`, { timeout: 20000 }));
  }

  // Source control (p7 Track C). Re-serialised like every other relay, and the POST bodies are
  // rebuilt key by key so nothing the client sends reaches the bridge unexamined.
  if (p.startsWith('/api/cmux/git/')) {
    const sub = p.slice('/api/cmux/git/'.length);
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    if (req.method === 'GET') {
      if (!['repos', 'status', 'branches', 'worktrees', 'diff'].includes(sub)) return sendJson(res, 404, { error: 'not_found' });
      const qs = new URLSearchParams();
      for (const k of ['repo', 'path', 'staged']) {
        const v = u.searchParams.get(k);
        if (v != null && v !== '') qs.set(k, v);
      }
      const q = qs.toString();
      return relay(res, bridge(m, `/cmux/git/${sub}${q ? '?' + q : ''}`, { timeout: 25000 }));
    }
    if (req.method === 'POST' && ['stage', 'unstage', 'command'].includes(sub)) {
      return readBody(req, (b) => {
        if (!b) return sendJson(res, 400, { error: 'bad_json' });
        const body = sub === 'command'
          ? { verb: b.verb, params: b.params || {} }
          : { repo: b.repo, paths: Array.isArray(b.paths) ? b.paths.slice(0, 200) : [] };
        return relay(res, bridge(m, `/cmux/git/${sub}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), timeout: 25000,
        }));
      });
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  // Source-control READ routes (p8). A separate block beside the p7 one above, not an edit to it:
  // the p7 block's allowlist and body rebuilds are its CONTRACT, and p7 clients still depend on
  // them. This block states its own — `dir`-keyed reads, a probe whose client disconnect
  // propagates upstream, and a command body carrying `dir`. ('/api/cmux/gitread/x' does not
  // start with '/api/cmux/git/', so the two blocks never shadow each other.)
  if (p.startsWith('/api/cmux/gitread/')) {
    const sub = p.slice('/api/cmux/gitread/'.length);
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    if (req.method === 'GET') {
      if (!['probe', 'status', 'branches', 'worktrees', 'diff'].includes(sub)) return sendJson(res, 404, { error: 'not_found' });
      const qs = new URLSearchParams();
      for (const k of ['dir', 'path', 'staged']) {
        const v = u.searchParams.get(k);
        if (v != null && v !== '') qs.set(k, v);
      }
      const q = qs.toString();
      const pq = `/cmux/gitread/${sub}${q ? '?' + q : ''}`;
      if (sub !== 'probe') return relay(res, bridge(m, pq, { timeout: 25000 }));
      // The probe relay propagates CLIENT DISCONNECT upstream: the bridge's cancellation-aware
      // queue can only unlink an abandoned waiter if the abandonment is observable bridge-side.
      // bridge()'s own controller clobbers a passed signal, so the probe goes through a dedicated
      // fetch whose controller aborts on EITHER the timeout or the caller leaving. Disconnect is
      // observed on `res`, never `req`: since Node 16 a completed bodyless GET fires req 'close'
      // while its response is still pending — only res 'close' with !res.writableEnded means the
      // caller actually left. The timeout is an env seam so the timeout-fired settlement is
      // testable through a real child (default 25000, like every other knob here).
      // The knob is VALIDATED, not merely coerced: `Number('fast')` is NaN, `setTimeout(fn, NaN)`
      // fires on the next tick, and a typo in the env would silently turn every probe into a 502.
      // Anything that is not a positive finite number falls back to the default.
      const knob = Number(process.env.GITREAD_PROBE_TIMEOUT_MS);
      const probeTimeoutMs = Number.isFinite(knob) && knob > 0 ? knob : 25000;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), probeTimeoutMs);
      const onResClose = () => { if (!res.writableEnded) ctrl.abort(); };
      res.on('close', onResClose);
      return relay(res, (async () => {
        try {
          return await upstream(m, pq, {
            headers: { 'x-bridge-secret': m.secret, ...accessHeaders(m) },
            signal: ctrl.signal,
          });
        } finally { clearTimeout(timer); res.removeListener('close', onResClose); }
      })());
    }
    if (req.method === 'POST' && sub === 'command') {
      return readBody(req, (b) => {
        if (!b) return sendJson(res, 400, { error: 'bad_json' });
        // Key-by-key rebuild, like every relay here — nothing the client sends reaches the
        // bridge unexamined, and `dir` (not `repo`) is this surface's addressing key.
        const body = { verb: b.verb, dir: b.dir, params: b.params || {} };
        return relay(res, bridge(m, '/cmux/gitread/command', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), timeout: 25000,
        }));
      });
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  // p54 V-4: the Assistant record (selection.json) every device pins.
  const assistFail = () => sendJson(res, 500, { error: 'assistant_failed' });
  if (req.method === 'GET' && p === '/api/assistant') return assistant.status().then((r) => sendResult(res, r), assistFail);
  if (req.method === 'POST' && p === '/api/assistant/start') return readBody(req, (b) => { assistant.start(b || {}).then((r) => sendResult(res, r), assistFail); });
  if (req.method === 'POST' && p === '/api/assistant/stop') return assistant.stop().then((r) => sendResult(res, r), assistFail);
  // p41 B1: /api/sessions* pass-through to the bridges' /cmux/sessions* (lib/sessions-proxy.js).
  if (await sessionsProxy.handle(req, res, u)) return;

  // Compose-box completions (p7). Re-serialised, like the fs relay: the client cannot smuggle extra
  // parameters through to the bridge, and the caret text is length-capped on both sides.
  if (req.method === 'GET' && p === '/api/cmux/completions') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const text = u.searchParams.get('text') || '';
    if (text.length > 4096) return sendJson(res, 413, { error: 'text_too_long' });
    const qs = new URLSearchParams({ surface: u.searchParams.get('surface') || '', text });
    const caret = u.searchParams.get('caret');
    if (caret != null && caret !== '') qs.set('caret', caret);
    return relay(res, bridge(m, `/cmux/completions?${qs.toString()}`, { timeout: 10000 }));
  }

  // Colored grid / text screen for one surface (tab), addressed by surface ref.
  if (req.method === 'GET' && (p === '/api/cmux/grid' || p === '/api/cmux/screen')) {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const qs = new URLSearchParams({ surface: u.searchParams.get('surface') || '' });
    if (p === '/api/cmux/screen' && u.searchParams.get('lines')) qs.set('lines', u.searchParams.get('lines'));
    if (p === '/api/cmux/grid' && u.searchParams.get('h')) qs.set('h', u.searchParams.get('h'));   // conditional poll: unchanged → {same:1}
    return relay(res, bridge(m, `${p.replace('/api/cmux', '/cmux')}?${qs}`));
  }
  // Deep scrollback for one surface: the rows ABOVE what terminal.replay can carry (capped at 240 by
  // cmux). A pane fetches this once when it attaches, so it never rides the streaming frames.
  if (req.method === 'GET' && p === '/api/cmux/history') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const qs = new URLSearchParams({ surface: u.searchParams.get('surface') || '' });
    if (u.searchParams.get('rows')) qs.set('rows', u.searchParams.get('rows'));
    return relay(res, bridge(m, `/cmux/history?${qs}`, { timeout: 25000 }));
  }
  // Pane geometry for the multi-pane mirror (one cheap cmux call; hash-deduped like /grid).
  if (req.method === 'GET' && p === '/api/cmux/layout') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const qs = new URLSearchParams({ workspace: u.searchParams.get('workspace') || '' });
    if (u.searchParams.get('h')) qs.set('h', u.searchParams.get('h'));
    return relay(res, bridge(m, `/cmux/layout?${qs}`));
  }
  // SSE passthrough. Re-serialised per endpoint — the client cannot smuggle extra params upstream.
  if (req.method === 'GET' && ['/api/cmux/stream', '/api/cmux/grid-stream', '/api/cmux/layout-stream',
    '/api/cmux/panes-stream'].includes(p)) {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) { res.writeHead(404); return res.end(); }
    const ctrl = new AbortController();
    req.on('close', () => ctrl.abort());
    const keep = p === '/api/cmux/layout-stream' ? ['workspace', 'h']
      : p === '/api/cmux/panes-stream' ? ['surfaces', 'h']
      : p === '/api/cmux/grid-stream' ? ['surface', 'h']
      : ['surface'];
    const q = new URLSearchParams();
    for (const k of keep) { const v = u.searchParams.get(k); if (v) q.set(k, v); }
    const qs = q.toString();
    let up;
    try {
      up = await upstream(m, `${p.replace('/api/cmux', '/cmux')}?${qs}`, {
        headers: { 'x-bridge-secret': m.secret, ...accessHeaders(m) }, signal: ctrl.signal,
      });
    } catch (_) { res.writeHead(502); return res.end(); }
    if (!up.ok || !up.body) { res.writeHead(up.status || 502); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    try {
      const reader = up.body.getReader();
      res.on('close', () => { try { reader.cancel().catch(() => {}); } catch (_) {} });   // A18: graceful end / client gone. D52: cancel() of an errored upstream REJECTS; unhandled, it killed the server
      for (;;) { const { done, value } = await reader.read(); if (done || res.writableEnded) break; res.write(Buffer.from(value)); }
    } catch (_) { /* client or upstream closed */ }
    try { res.end(); } catch (_) {}
    return;
  }
  // p64 pane password fill: fill_begin {machine, paneId} -> fill_challenge | fill_result; fill {machine, paneId, opId,
  // challengeId, envelope, credentialVersion} -> fill_result; GET status. The body names the target, never who asks.
  if (req.method === 'POST' && (p === '/api/cmux/pane/fill_begin' || p === '/api/cmux/pane/fill')) {
    return readBody(req, (b) => {
      if (!b || typeof b !== 'object') return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      const c = paneFillConn(req, u, m.id);
      if (!c) return sendJson(res, 403, { t: 'fill_result', result: 'mismatch' });
      const msg = { ...b, screen: undefined };   // a screen fill rides the viewer socket (control), never this route
      Promise.resolve(p.endsWith('fill_begin') ? paneFill.begin(msg, c) : paneFill.run(msg, c))
        .then((r) => sendJson(res, 200, r), () => sendJson(res, 200, { t: 'fill_result', reqId: b.reqId, opId: b.opId, result: 'unknown' }));
    });
  }
  if (req.method === 'GET' && p === '/api/cmux/pane/fill/status') {
    const m = findMachine(u.searchParams.get('machine'));
    const c = m && paneFillConn(req, u, m.id);
    if (!c) return sendJson(res, 404, { t: 'fill_result', result: 'unknown_op' });
    return sendJson(res, 200, paneFill.status({ opId: u.searchParams.get('opId') }, c));
  }
  if (req.method === 'POST' && p === '/api/cmux/send') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      // This proxy re-serializes an allowlisted body, so any field it does not name is DROPPED.
      // `expect_seq` is a safety precondition, and a silently dropped precondition is worse than a
      // rejected one: the caller believes the send was guarded and it was not. Refuse it loudly
      // instead. The p9 reply route talks to the bridge directly and never comes through here.
      if (Object.prototype.hasOwnProperty.call(b, 'expect_seq')) {
        return sendJson(res, 400, { error: 'expect_seq_unsupported' });
      }
      const send = () => bridge(m, '/cmux/send', {
        method: 'POST', headers: { 'content-type': 'application/json' }, timeout: SEND_RELAY_TIMEOUT_MS,   // 15 s (as before)
        body: JSON.stringify({ surface: b.surface, text: b.text, submit: b.submit }),
      });
      // D121: a sendId makes the send idempotent (lib/send-idem.js): a retry of a send the bridge
      // already took answers the first result and types nothing. No sendId = the old behaviour.
      if (b.sendId == null) return relay(res, send(), { restarting: true });
      if (!sendIdem.validId(b.sendId)) return sendJson(res, 400, { error: 'bad_send_id' });
      if (!sendIdemMachines.has(m.id)) {
        // D133: bridge not known to dedupe by sendId -> D121 one-shot (no queue, no 202, no retry).
        const once = sendIds.run(sendIdem.idemId(m.id, String(b.surface), b.sendId), async () => {
          const r = await send();
          return { status: r.status, body: await r.json().catch(() => ({ error: 'bad_upstream' })) };
        });
        return relay(res, once.then((r) => ({
          status: r.status,
          json: async () => (r.duplicate && r.body && typeof r.body === 'object' ? { ...r.body, duplicate: true } : r.body),
        })), { restarting: true });
      }
      // D133: through the per-surface queue. The first attempt answers like before (200 / duplicate /
      // bridge error); a transient failure -> 202 queued and the queue keeps retrying.
      const once = sendQueue.submit({ machine: m.id, target: m, surface: String(b.surface), sendId: b.sendId,
        payload: { surface: b.surface, text: b.text, submit: b.submit, sendId: b.sendId } }).then((out) => {
        if (out.queued) return { status: 202, json: async () => ({ queued: true, sendId: b.sendId }) };
        if (out.full) return { status: 429, json: async () => ({ error: 'queue_full' }) };
        if (out.error) throw out.error;
        const r = out.result;
        return { status: r.status, json: async () => (r.duplicate && r.body && typeof r.body === 'object' ? { ...r.body, duplicate: true } : r.body) };
      });
      relay(res, once, { restarting: true });
    });
  }
  // D133: where a queued send is. 404 = unknown (never queued here, expired, or a server restart).
  if (req.method === 'GET' && p === '/api/cmux/send/status') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const id = u.searchParams.get('sendId');
    if (!sendIdem.validId(id)) return sendJson(res, 400, { error: 'bad_send_id' });
    const st = sendQueue.get(m.id, id);
    return st ? sendJson(res, 200, st) : sendJson(res, 404, { error: 'unknown' });
  }
  // p41 D161: cancel a queued send (the app's 'Queued · Edit'). Only the server's own queue; a send the
  // bridge already typed cannot be taken back.
  if (req.method === 'POST' && p === '/api/cmux/send/cancel') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      if (!sendIdem.validId(b.sendId)) return sendJson(res, 400, { error: 'bad_send_id' });
      return sendJson(res, 200, { state: sendQueue.cancel(m.id, b.sendId) });
    });
  }
  // p41 A14: answer a Session.choice atomically (the bridge re-reads and refuses a stale pick).
  if (req.method === 'POST' && p === '/api/cmux/choose') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/choose', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface: b.surface, choiceId: b.choiceId, index: b.index, label: b.label, answers: b.answers }),
        timeout: Array.isArray(b.answers) ? require('./sessions/choice').LIMITS.askFormRelayTimeoutMs : 20000,   // A17 askForm walks every question with readback
      }));
    });
  }
  if (req.method === 'POST' && p === '/api/cmux/key') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/key', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface: b.surface, key: b.key }),
      }));
    });
  }
  // D177: the folders the "+" sheet offers (the bridge lists and validates them).
  if (req.method === 'GET' && p === '/api/cmux/start-dirs') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const fwd = new URLSearchParams();
    for (const k of ['workspace', 'pane', 'surface']) { const v = u.searchParams.get(k); if (v && v.length <= 64) fwd.set(k, v); }
    const qs = fwd.toString();
    return relay(res, bridge(m, '/cmux/start-dirs' + (qs ? '?' + qs : ''), { timeout: 15000 }));
  }
  // "+ Tab" — new tab (surface) inside a workspace.
  if (req.method === 'POST' && p === '/api/cmux/new-surface') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      // p41 S2 final: a session on an account only through a secured server (spec §4.2 / §6.1)
      if (b.account != null && b.account !== 'terminal' && !SERVER_TOKEN) return sendJson(res, 503, { error: 'not_secured' });
      relay(res, bridge(m, '/cmux/new-surface', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        // p41 S2d: `account` passes through when it is a short string; the bridge validates it
        // D176: `cwd` passes through when it is a string; the bridge validates it (400 bad_cwd)
        body: JSON.stringify({ workspace: b.workspace, pane: b.pane, ...(typeof b.account === 'string' && b.account.length <= 16 ? { account: b.account } : {}), ...(typeof b.cwd === 'string' && b.cwd.length <= 1024 ? { cwd: b.cwd } : {}), ...(typeof b.surface === 'string' && b.surface.length <= 64 ? { surface: b.surface } : {}) }),
        timeout: 20000,
      }));
    });
  }
  // "+ New workspace".
  if (req.method === 'POST' && p === '/api/cmux/new-workspace') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/new-workspace', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: b.cwd || '', command: b.command || '' }),
        timeout: 20000,
      }));
    });
  }
  // D188: idle tmux sessions no cmux pane shows (the bridge re-checks every name before it kills it).
  if (req.method === 'GET' && p === '/api/cmux/orphans') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    return relay(res, bridge(m, '/cmux/orphans', { timeout: 15000 }));
  }
  if (req.method === 'POST' && p === '/api/cmux/orphans/close') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/orphans/close', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ names: b.names }),
        timeout: 20000,
      }));
    });
  }
  if (req.method === 'POST' && p === '/api/cmux/close-tab') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/close-tab', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface: b.surface }),
        timeout: 20000,   // close-surface + tmux kill: the same wait as the other cmux write routes (was 45 s only for the stop program, now gone)
      }));
    });
  }
  // "Rename workspace" — a name of its own, instead of the first tab's title.
  if (req.method === 'POST' && p === '/api/cmux/rename-workspace') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/rename-workspace', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace: b.workspace, title: b.title }),
        timeout: 20000,
      }));
    });
  }
  // "Close workspace" — remove a whole workspace and its tabs.
  if (req.method === 'POST' && p === '/api/cmux/close-workspace') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/close-workspace', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace: b.workspace }),
        timeout: 20000,
      }));
    });
  }

  // ----- panes: split / focus / resize (multi-pane mirror) -----
  // The bridge validates every field (pane/surface/workspace shape, direction allow-list, target
  // clamp), so these relay the body straight through like the browser actions do.
  if (req.method === 'POST' && ['/api/cmux/new-pane', '/api/cmux/split-off', '/api/cmux/drop-surface', '/api/cmux/move-pane', '/api/cmux/move-to-workspace', '/api/cmux/reorder-tab', '/api/cmux/close-pane',
    '/api/cmux/focus-pane', '/api/cmux/focus-surface', '/api/cmux/resize-pane',
    '/api/cmux/equalize'].includes(p)) {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, p.replace('/api/cmux', '/cmux'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(b),
        timeout: 25000,   // a drag converges over several cmux round trips
      }));
    });
  }

  // ----- dropped files: raw body straight through to the bridge -----
  // The only non-JSON POST in the API. The body is a file, so it is buffered (with the same cap the
  // bridge enforces, so an oversized upload dies here rather than crossing the tunnel) and forwarded
  // as-is; the machine comes from the query string because there is no JSON body to carry it.
  if (req.method === 'POST' && p === '/api/cmux/upload') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const cap = require('./lib/upload-limits').uploadMaxBytes();   // p41 D116: 512 MB default
    const chunks = []; let size = 0, dead = false;
    req.on('data', (c) => {
      if (dead) return;
      size += c.length;
      if (size > cap) { dead = true; sendJson(res, 413, { error: 'too_large', limit: cap }); return req.destroy(); }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dead) return;
      relay(res, bridge(m, '/cmux/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream',
          'x-file-name': String(req.headers['x-file-name'] || 'file') },
        body: Buffer.concat(chunks),
        timeout: require('./lib/upload-limits').uploadRelayTimeoutMs(size),   // p41 D116: a big video needs longer than 60 s
      }));
    });
    return;
  }

  // ----- browser surfaces: mirror + drive a cmux browser tab -----
  // GET info (one-shot url/title/dims).
  if (req.method === 'GET' && p === '/api/cmux/browser/info') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const qs = new URLSearchParams({ surface: u.searchParams.get('surface') || '' });
    return relay(res, bridge(m, `/cmux/browser/info?${qs}`));
  }
  // p41 D67: GET shot — one base64 frame for a polling client (bridge rate-limits + size-caps it).
  if (req.method === 'GET' && p === '/api/cmux/browser/shot') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const qs = new URLSearchParams({ surface: u.searchParams.get('surface') || '' });
    const px = u.searchParams.get('px');   // D222: pane device-pixel width (bridge parses + clamps)
    if (px && /^\d{1,5}$/.test(px)) qs.set('px', px);
    return relay(res, bridge(m, `/cmux/browser/shot?${qs}`, { timeout: 20000 }));
  }
  // p41 D97: no SERVER_TOKEN -> authed() lets everyone in, so the whole-desktop view/control would be
  // open to anyone who reaches this server (tunnel included). Refuse, like the accounts routes.
  if (p.startsWith('/api/cmux/screen/') && !SERVER_TOKEN) return sendJson(res, 503, { error: 'not_secured' });
  // p41 D189: Remote Desktop setup — status (?fresh=1) and the phone's "Remind on Mac" flag on that Mac's bridge.
  if (req.method === 'GET' && p === '/api/cmux/rd-setup') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    return relay(res, bridge(m, `/cmux/rd-setup${u.searchParams.get('fresh') === '1' ? '?fresh=1' : ''}`, { timeout: 10000 }));
  }
  if (req.method === 'POST' && p === '/api/cmux/rd-setup/remind') {
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine || u.searchParams.get('machine'));
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, '/cmux/rd-setup/remind', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clear: !!b.clear }), timeout: 10000 }));
    });
  }
  // p41 D97: Mac screen — info + one frame (bridge gates on view, rate-limits, size-caps).
  // HMX k110 step 2: system key combos for Remote Desktop, on THIS (viewing) Mac. Loopback-only: a phone or a web
  // page never turns the keyboard tap on; the device key (authed above) is required too. lib/key-capture.js.
  if (p === '/api/keys/capture' && req.method === 'POST') {
    if (!pairing.localOnly(req)) return sendJson(res, 403, { error: 'local_only' });
    return readBody(req, (b) => {
      if (!b || typeof b.on !== 'boolean') return sendJson(res, 400, { error: 'bad_json' });
      if (b.retry === true) keyCapture.retry();
      sendJson(res, 200, keyCapture.capture(b.on));
    });
  }
  if (p === '/api/keys/stream' && req.method === 'GET') {
    if (!pairing.localOnly(req)) return sendJson(res, 403, { error: 'local_only' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${JSON.stringify({ kind: 'hello', ...keyCapture.state() })}\n\n`);
    const off = keyCapture.subscribe((o) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(o)}\n\n`); });
    // Bun front door: 'close' may never fire for a client that left early; poll the socket too (tools:cmux rule).
    const ka = setInterval(() => {
      if (req.destroyed || res.socket?.destroyed || res.writableEnded) { clearInterval(ka); off(); return; }
      res.write(': ka\n\n');
    }, 15000);
    const done = () => { clearInterval(ka); off(); };
    req.on('close', done); res.on('close', done);
    return;
  }
  if (req.method === 'GET' && (p === '/api/cmux/screen/info' || p === '/api/cmux/screen/shot' || p === '/api/cmux/screen/dialogs')) {   // D135: + dialogs
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const d = u.searchParams.get('display');
    const qs = new URLSearchParams(d ? { display: d } : {});
    return relay(res, bridge(m, `${p.slice(4)}${d ? '?' + qs : ''}`, { timeout: 20000 }));
  }
  // p41 D97: Mac screen input — body relayed (never logged); bridge gates on control.
  if (req.method === 'POST' && p.startsWith('/api/cmux/screen/')) {
    const sub = p.slice('/api/cmux/screen/'.length);
    if (!['tap', 'scroll', 'type', 'key', 'mouse', 'dialogs/press', 'dialogs/type'].includes(sub)) return sendJson(res, 404, { error: 'not_found' });   // D136: + dialogs/press|type
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine || u.searchParams.get('machine'));   // D136: ?machine= too
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, `/cmux/screen/${sub}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b), timeout: 15000 }));
    });
  }
  // GET hits (clickable areas for the desktop hand cursor).
  if (req.method === 'GET' && p === '/api/cmux/browser/hits') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) return sendJson(res, 404, { error: 'no_machine' });
    const qs = new URLSearchParams({ surface: u.searchParams.get('surface') || '' });
    return relay(res, bridge(m, `/cmux/browser/hits?${qs}`));
  }
  // GET stream — SSE of base64 PNG frames (same passthrough as /api/cmux/stream).
  if (req.method === 'GET' && p === '/api/cmux/browser/stream') {
    const m = findMachine(u.searchParams.get('machine'));
    if (!m) { res.writeHead(404); return res.end(); }
    const surface = u.searchParams.get('surface') || '';
    const ctrl = new AbortController();
    req.on('close', () => ctrl.abort());
    let up;
    try {
      const qs = new URLSearchParams({ surface });
      for (const k of ['vw', 'vh']) { const v = u.searchParams.get(k); if (v && /^\d{1,4}$/.test(v)) qs.set(k, v); }
      up = await upstream(m, `/cmux/browser/stream?${qs}`, {
        headers: { 'x-bridge-secret': m.secret, ...accessHeaders(m) }, signal: ctrl.signal,
      });
    } catch (_) { res.writeHead(502); return res.end(); }
    if (!up.ok || !up.body) { res.writeHead(up.status || 502); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    try {
      const reader = up.body.getReader();
      res.on('close', () => { try { reader.cancel().catch(() => {}); } catch (_) {} });   // A18: graceful end / client gone. D52: cancel() of an errored upstream REJECTS; unhandled, it killed the server
      for (;;) { const { done, value } = await reader.read(); if (done || res.writableEnded) break; res.write(Buffer.from(value)); }
    } catch (_) { /* client or upstream closed */ }
    try { res.end(); } catch (_) {}
    return;
  }
  // POST actions: open / tap / type / key / scroll / nav / zoom — relay the body straight through
  // (bridge validates surface/coords/keys/url; the extra `machine` field is ignored downstream).
  if (req.method === 'POST' && p.startsWith('/api/cmux/browser/')) {
    const sub = p.slice('/api/cmux/browser/'.length);
    if (!['open', 'tap', 'type', 'key', 'scroll', 'nav', 'zoom', 'unhideframe'].includes(sub)) return sendJson(res, 404, { error: 'not_found' });
    return readBody(req, (b) => {
      if (!b) return sendJson(res, 400, { error: 'bad_json' });
      const m = findMachine(b.machine);
      if (!m) return sendJson(res, 404, { error: 'no_machine' });
      relay(res, bridge(m, `/cmux/browser/${sub}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(b),
        timeout: 20000,
      }));
    });
  }
  return sendJson(res, 404, { error: 'not_found' });
}

if (planPolicy) planPolicy.startPoll({ machineIds: () => machineOrder() });
const httpServer = http.createServer((req, res) => {
  // f1b-L3: a request that came through the direct door reaches only its ticket scope's paths, and is never local.
  const lanS = lanSession(req);
  if (lanS) {
    req.headers.host = 'lan-door.invalid';
    let lp = ''; try { lp = new URL(req.url, 'http://x').pathname; } catch (_) { lp = ''; }
    if (!lanDoorLib.pathAllowed(lanS.scope, lp)) return sendJson(res, 404, { error: 'not_found' });
  }
  if (req.url === '/healthz') return graceful.health(res);
  // p42 HMXB-003: unauthenticated Bridge version for the app's update check; no other fields.
  if (req.method === 'GET' && req.url === '/api/version') return sendJson(res, 200, { bridge: PKG_VERSION, protocol: 1, minClient: null });
  let u; try { u = new URL(req.url, 'http://x'); } catch (_) { res.writeHead(400); return res.end(); }
  // p42 R3: one boundary for every async refusal/throw from handleApi; one response, the process stays up.
  if (u.pathname.startsWith('/api/')) return handleApi(req, res, u).catch((e) => { console.error(`api: ${(e && e.stack) || e}`); planPolicyLib.respond(res, e); });
  if (u.pathname === '/' || u.pathname === '/index.html') return serveStatic(req, res, 'index.html');
  if (u.pathname === '/app.js') return serveStatic(req, res, 'app.js');
  // p7: this handler is an ALLOW-LIST, not a directory. A new client module without a route here
  // 404s, the defensive load path skips the feature, and it ships dark with its flag reading on.
  if (u.pathname === '/menuparse.js') return serveStatic(req, res, 'menuparse.js');
  if (u.pathname === '/git.js') return serveStatic(req, res, 'git.js');
  // p8. Exactly the failure the note above describes, caught by the browser proof: index.html
  // loads /gitbar.js, this allow-list did not, and the defensive mount in app.js turned the 404
  // into "Files browses with no bar" — silently, with the git panel on.
  if (u.pathname === '/gitbar.js') return serveStatic(req, res, 'gitbar.js');
  // p17 sidebar. The third time this allow-list has been the thing that shipped a feature dark, so
  // test/p17-static-routes.test.js now reads index.html and fails if any <script src> has no route
  // here — the note above is a reminder, that test is the control.
  if (u.pathname === '/sidebar.js') return serveStatic(req, res, 'sidebar.js');
  if (u.pathname === '/sw.js') return serveStatic(req, res, 'sw.js');
  if (u.pathname === '/manifest.webmanifest') return serveStatic(req, res, 'manifest.webmanifest');
  if (u.pathname === '/icon-180.png') return serveStatic(req, res, 'icon-180.png');
  // Vendored client libraries (marked / DOMPurify / highlight.js). The routes above are one line
  // per asset, so a directory needs its own prefix route; serveStatic's PUBLIC_DIR check contains
  // the traversal risk.
  if (u.pathname.startsWith('/vendor/')) return serveStatic(req, res, u.pathname.slice(1));
  res.writeHead(404); res.end('not found');
});

// What both listen paths print once the server is reachable.
// HMX-137 S1: the HyprMux app on this Mac finds a Bridge on its random port through a fixed loopback hello (lib/discovery.js).
function startLocalDiscovery(serverPort) {
  if (!process.env.HMX_DISCOVERY_PORT) return;
  require('./lib/discovery').startDiscovery({ port: process.env.HMX_DISCOVERY_PORT, serverPort, hello: () => pairing.hello() });
}

function afterListen() {
  graceful.markReady();
  // id, label and host only — never the secret. This is the first place a two-Mac setup can be
  // checked: a machine missing here was never parsed out of CMUX_MACHINES / CMUX_CONFIG.
  for (const m of MACHINES) {
    let host = m.baseUrl;
    if (m.socketPath) host = `unix:${m.socketPath}`;
    else try { host = new URL(m.baseUrl).host; } catch (_) { /* print as given */ }
    console.log(`  machine "${m.id}" (${m.label}) → ${host}${cfAccess.statusLabel(m, process.env)}`);
  }
  if (!SERVER_TOKEN) console.log('WARNING: SERVER_TOKEN empty → UI/API open. Set it before exposing outside a trusted LAN.');
}
// p43: video Remote Desktop WebSocket (one viewer per machine). Every other upgrade path answers 404.
const { screenInfoFromBridge } = require('./lib/screen-ws');
// HMX k110 step 2: the viewing Mac's key tap (hm-key-tap), driven by /api/keys/capture + /api/keys/stream.
const keyCapture = require('./lib/key-capture').createKeyCapture({ log: (m) => console.log(`${new Date().toISOString()} ${m}`) });
// lib/screen-ws.js owns gates, the grant ledger and input epochs; the Bun front door can call screenWs.attach().
const wsLib = require('./lib/ws');
const fitLib = require('./lib/fit-watchdog');
// p58 U6 unlock run (specs §§ 3, 13.3, 13.18-G/I). This server holds the device record, so it gates and accounts;
// the machine's bridge relays the sealed envelope to its helper (POST /cmux/screen/unlock/open) and answers one
// result. State (attempts, Mac switch, enrolments, public key record) lives in the Bridge support folder.
// p58-U6g R2: same path rule as bridge.js UNLOCK_PUB_PATH (one home; the Bridge's helper writes it).
function unlockStateDirOf() { return path.dirname(require('./lib/hm-home').statePath('unlock-key.pub.json', path.join(require('os').homedir(), '.config', 'cmux-remote', 'unlock-key.pub.json'))); }
const unlockStateDir = unlockStateDirOf();
// p58 U7: pairing (created above) calls this on revoke. Before the unlock run exists (TDZ) only the record goes.
function onDeviceRevokedUnlock(id) {
  try { return void unlockRun.forgetDevice(id, null); } catch (e) { if (!(e instanceof ReferenceError)) throw e; }
  require('./lib/unlock-run').removeEnrolments(unlockStateDirOf(), { deviceId: id });
}
const unlockOps = new Map();   // opId -> machine (cancel goes to the bridge that holds the helper)
const unlockLib = require('./lib/unlock');
const unlockRunLib = require('./lib/unlock-run');
const unlockRun = unlockRunLib.createUnlockRun({
  stateDir: unlockStateDir,
  unlock: unlockLib.createUnlock({ keyId: () => { const r = unlockLib.readPublicRecord(unlockStateDir); return r ? r.keyId : null; } }),
  enrolment: (deviceId, machineId) => unlockRunLib.readEnrolment(unlockStateDir, deviceId, machineId),
  // p58 U6e: readiness (§ 13.18-L) and the setup account (console user == Bridge process user) from that Mac's Bridge.
  readiness: async ({ machineId }) => {
    const m = findMachine(machineId); if (!m) return { ready: false, reason: 'helper_unavailable' };
    const r = await bridge(m, '/cmux/screen/unlock/ready', { timeout: 5000 });
    if (r.status === 404) return { ready: false, reason: 'bridge_too_old' };
    return r.ok ? r.json() : { ready: false, reason: 'helper_unavailable' };
  },
  setupAccount: async ({ machineId }) => {
    const m = findMachine(machineId); if (!m) return { error: 'helper_unavailable' };
    const r = await bridge(m, '/cmux/screen/unlock/ready', { timeout: 5000 });
    return r.ok ? unlockRunLib.setupAccountFrom(await r.json()) : { error: r.status === 404 ? 'bridge_too_old' : 'helper_unavailable' };
  },
  lockProbe: async ({ machineId }) => {
    const m = findMachine(machineId); if (!m) return null;
    const r = await bridge(m, '/cmux/screen/unlock/lock', { timeout: 5000 });
    return r.ok ? r.json() : null;
  },
  helper: {
    open: async (frame) => {
      const m = findMachine(frame.machineId); if (!m) return { result: 'helper_unavailable', verified: false };
      unlockOps.set(frame.opId, m);
      try {
        const r = await bridge(m, '/cmux/screen/unlock/open', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(frame), timeout: require('./config/limits').LIMITS.unlock.helperResultMs + 2000 });
        const j = await r.json().catch(() => null);
        return r.ok && j ? j : { result: r.status === 404 ? 'bridge_too_old' : 'unknown', bridgeSide: true };
      } finally { unlockOps.delete(frame.opId); }
    },
    cancel: (opId) => { const m = unlockOps.get(opId); if (!m) return null;
      return bridge(m, '/cmux/screen/unlock/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ opId }), timeout: 5000 }); },
  },
  log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
});
// p58 U7: the Bridge menu writes the Mac switch file; moving to off_by_owner clears pending setups and cancels the
// in-flight op at once (every gate also re-reads it, so a missed event still clears before the next use).
unlockRun.switchChanged();
try {
  const w = fs.watch(unlockStateDir, (ev, name) => { if (name === unlockRunLib.SWITCH_FILE) { try { unlockRun.switchChanged(); } catch (_) {} } });
  w.on('error', () => {}); if (w.unref) w.unref();
} catch (_) { /* no state folder yet: the gate re-read covers it */ }
// p64 password fill (specs §§ 2.2-2.8). Same state folder and the p58 enrolment (the saved password is the p58 item),
// its OWN challenge store, counter and Mac switch (fill-switch.json, default off, Bridge menu only). The machine's
// bridge checks the target and runs the one-shot helper (POST /cmux/pane/fill/check, /cmux/pane/fill/open).
const paneFillLib = require('./lib/pane-fill');
const paneFillBridge = async (machineId, route, body, timeout) => {
  const m = findMachine(machineId); if (!m) return null;
  const r = await bridge(m, route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeout });
  if (r.status === 404) return { result: 'bridge_too_old', verified: false, bridgeSide: true };
  return r.ok ? r.json().catch(() => null) : null;
};
const paneFill = paneFillLib.createPaneFill({
  stateDir: unlockStateDir,
  unlock: unlockLib.createUnlock({ keyId: () => { const r = unlockLib.readPublicRecord(unlockStateDir); return r ? r.keyId : null; } }),
  enrolment: (deviceId, machineId) => unlockRunLib.readEnrolment(unlockStateDir, deviceId, machineId),
  readiness: async ({ machineId }) => {
    const m = findMachine(machineId); if (!m) return { ready: false, reason: 'helper_unavailable' };
    const r = await bridge(m, '/cmux/screen/unlock/ready', { timeout: 5000 });
    if (r.status === 404) return { ready: false, reason: 'bridge_too_old' };
    return r.ok ? r.json() : { ready: false, reason: 'helper_unavailable' };
  },
  check: async ({ machineId, paneId, screen }) => (await paneFillBridge(machineId, '/cmux/pane/fill/check', screen ? { screen: true } : { surface: paneId },
    require('./config/limits').LIMITS.fill.checkMs * 2)) || { result: 'not_offered', why: 'check_failed' },
  helper: {
    fill: async (frame, where) => (await paneFillBridge(frame.machineId, '/cmux/pane/fill/open',
      { frame, where: where && where.screen ? { screen: true } : { surface: where && where.paneId } }, require('./config/limits').LIMITS.fill.helperResultMs + 2000))
      || { result: 'unknown', bridgeSide: true },
  },
  // Part 3: two confirmed rejections remove the saved password (the enrolment of that device on that Mac).
  onRemove: ({ deviceId, machineId }) => unlockRunLib.removeEnrolments(unlockStateDir, { deviceId, machineId }),
  log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
});
paneFill.switchChanged();
try {
  const w = fs.watch(unlockStateDir, (ev, name) => { if (name === paneFillLib.SWITCH_FILE) { try { paneFill.switchChanged(); } catch (_) {} } });
  w.on('error', () => {}); if (w.unref) w.unref();
} catch (_) { /* no state folder yet: every gate re-reads the switch */ }
// A pane fill over HTTP: identity from the device credential only (never the body). A pane has no viewer socket, so
// the "session" is the device key itself; control is not an RD idea for a pane (the paired device may type there).
function paneFillConn(req, u, machineId) {
  const cred = planCred(req, u);
  const dev = cred.kind === 'device' ? pairing.byId(cred.dev.id) : null;
  if (!dev || dev.keyHash !== cred.dev.keyHash) return null;
  const credOk = () => { const c = planCred(req, u); const d = c.kind === 'device' ? pairing.byId(c.dev.id) : null; return !!d && d.id === dev.id && d.keyHash === dev.keyHash; };
  return { deviceId: dev.id, sessionId: 'key:' + dev.keyHash, machineId, credOk, control: () => true };
}
const screenWs = require('./lib/screen-ws').createScreenWs({
  paneFill,
  serverToken: () => SERVER_TOKEN, authed, findMachine, accept: wsLib.accept, refuse: wsLib.refuse,
  // p58 U6: unlock messages; the device id is rebuilt from the connection's credential on every call, never the body.
  unlock: unlockRun,
  deviceOf: (ctx) => { const cred = planCred(ctx.req, ctx.u); const dev = cred.kind === 'device' ? pairing.byId(cred.dev.id) : null;
    return dev && dev.keyHash === cred.dev.keyHash ? dev.id : null; },
  udp: screenUdp ? { offer: (req, hooks) => screenUdp.offer(lanSession(req), hooks) } : null,
  // RD2-f (p57 § 6.3.1): this server holds the device record. A device whose pref is not off (absent = on) and whose
  // hello asks for fit (an iPad) with points gets a fit want (serial Q5, stored at first fit); the Bridge adds its gate, journal and limits.
  fitWant: (ctx, hello) => {
    const cred = planCred(ctx.req, ctx.u);
    const dev = cred.kind === 'device' ? pairing.byId(cred.dev.id) : null;
    if (!dev || dev.fitToDevice === false || dev.keyHash !== cred.dev.keyHash) return null;   // RD-FIT: pref absent = on; the hello's fit flag asks
    return fitLib.fitWant(dev, hello, pairing.fitSerial(dev.id));
  },
  // HMX-216 RD-CTRL: the paired device a screen socket was opened with (tunnel or direct door alike), with or without
  // a plan policy. A second open from the same device replaces its own viewer instead of getting Fallback{viewers}.
  deviceOf: (ctx) => { const cred = planCred(ctx.req, ctx.u); return cred.kind === 'device' && cred.dev ? cred.dev.id : null; },
  policy: planPolicy ? {
    authorize: async (req, u, ctx) => { const r = await planPolicy.authorize(req, u, ctx); return r ? { status: r.status, body: r.body } : null; },
    plan: () => planPolicy.planCode(),
    ctx: (req, u) => ({ cred: planCred(req, u), local: pairing.localOnly(req), machineIds: machineOrder(), keys: pairing.list() }),
    track: (req, s, ctx, machineId) => {
      const cred = ctx.cred, keyHash = cred && cred.kind === 'device' ? cred.dev.keyHash : null;
      const untrack = planPolicy.track({ cred, machineId, local: ctx.local, keys: () => pairing.list(),
        currentDev: () => (cred && cred.kind === 'device' ? pairing.byId(cred.dev.id) : null),
        credOk: () => (cred && cred.kind === 'device' ? !!pairing.byId(cred.dev.id) && pairing.byId(cred.dev.id).keyHash === keyHash : true),
        close: () => s.destroy(), onChange: () => s.onChange() });
      s.on('close', untrack);
    },
  } : null,
  bridge: {
    open(m, { display, displayId, gen, epoch, fit }, onChunk, onEnd) {
      const ctrl = new AbortController();
      const qs = new URLSearchParams({ displayId: String(displayId != null ? displayId : display), gen: String(gen), epoch: String(epoch), ...fitLib.wantToQuery(fit) });
      upstream(m, `/cmux/screen/video?${qs}`, { headers: { 'x-bridge-secret': m.secret, ...accessHeaders(m) }, signal: ctrl.signal }).then(async (up) => {
        if (!up.ok || !up.body) return onEnd(up.status || 502);
        const reader = up.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; onChunk(Buffer.from(value)); }
        onEnd(0);
      }).catch(() => onEnd(502));
      return { close: () => ctrl.abort() };
    },
    // Helper ops other than input (grant, keyframe, rate, time, release) -> bridge POST /cmux/screen/video/op.
    op: (m, op) => bridge(m, '/cmux/screen/video/op', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(op), timeout: 5000 }),
    input: async (m, body) => { const r = await bridge(m, '/cmux/screen/video/in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeout: 5000 }); return { status: r.status, body: await r.json().catch(() => ({})) }; },
    info: async (m, display) => {
      const r = await bridge(m, `/cmux/screen/info?display=${display}`, { timeout: 10000 });
      if (!r.ok) throw new Error('info_' + r.status);
      return screenInfoFromBridge(await r.json(), display);
    },
  },
});
const graceful = require('./lib/graceful').createGraceful(httpServer);
// p43: under Bun (the compiled runtime) Bun.serve owns the public listener and node:http sits behind it
// on a private Unix socket (lib/front-door.js). Under Node the plain listen below is unchanged.
const frontDoor = require('./lib/front-door');
const FRONT = frontDoor.isBun();
// Under Node, node:http owns upgrades. Under Bun the front door routes a first-head screen upgrade to its own
// Bun.serve socket and its node-side 'upgrade' listener answers every later one 404; a second listener here
// would write to the same socket.
if (!FRONT) httpServer.on('upgrade', (req, socket, head) => { if (lanSession(req)) req.headers.host = 'lan-door.invalid'; screenWs.handleUpgrade(req, socket, head); });
// f1b-L3: where the door hands an admitted connection: the screen socket listener for 'rd', node:http for
// 'sessions' (one listener under Node). Loopback TCP only; none = no direct path.
function lanInnerTarget(scope, p) {
  if (FRONT) {
    // p57 Q4: an rd ticket also reaches /api/screen/prefs, a plain request: only the screen socket goes to the WS listener.
    const port = front ? (scope === 'rd' && (p === undefined || p === lanDoorLib.WS_PATH) ? front.wsPort : front.innerPort) : null;
    return port ? { host: '127.0.0.1', port } : null;
  }
  const a = httpServer.address();
  return a && typeof a === 'object' && a.port ? { host: '127.0.0.1', port: a.port } : null;
}
let front = null;
// The screen socket under Bun: the front door runs screenWs.gate (auth, plan, machine, display) before any 101,
// then the Bun adapter (lib/bun-ws.js: lib/ws.js limits, hello deadline) hands the socket to screenWs.attach.
const screenBunWs = FRONT ? require('./lib/bun-ws').websocket((conn, data) => { screenWs.attach(conn, data.gate); },
  { onHelloTimeout: (w) => w.close(1008, 'hello') }) : null;
const startFront = (o) => frontDoor.start({ nodeServer: httpServer, websocket: screenBunWs, wsGate: screenWs.gate, ...o }).then((f) => { front = f; return f; });
if (SERVER_SOCKET) {
  // lib/unix-listen.js checks the directory (real path, 0700, ours, safe ancestors), refuses a live
  // socket at the path, removes a stale one, listens, then chmods the socket 0600.
  if (process.env.PORT || process.env.HOST || process.env.SERVER_HOST) console.log('note: SERVER_SOCKET is set — PORT/HOST/SERVER_HOST are ignored; no TCP port is opened');
  (FRONT ? startFront({ unix: SERVER_SOCKET, listenUnix: unixListen.listenUnix }).then((f) => f.result)
    : unixListen.listenUnix(httpServer, SERVER_SOCKET)).then(
    (r) => {
      if (r === 'removed') console.log(`removed stale socket ${SERVER_SOCKET}`);
      console.log(`cmux-remote server on unix:${SERVER_SOCKET} with ${MACHINES.length} machine(s)`);
      afterListen();
    },
    (e) => { console.error(`refusing to start: ${e.code || 'listen_failed'}: ${e.detail || e.message}`); process.exit(1); });
} else if (FRONT) {
  startFront({ port: PORT, host: HOST }).then(
    (f) => { console.log(`cmux-remote server on http://${HOST}:${f.port} with ${MACHINES.length} machine(s)`); assistApiPort = f.port; afterListen(); startLocalDiscovery(f.port); },
    (e) => { console.error(`refusing to start: ${e.code || 'listen_failed'}: ${e.detail || e.message}`); process.exit(1); });
} else {
  httpServer.listen(PORT, HOST, () => {
    // The BOUND port, not the requested one — they differ when PORT=0 (ephemeral), which is how the
    // tests boot a server without colliding with the real one on :8080.
    const bound = (httpServer.address() && httpServer.address().port) || PORT;
    assistApiPort = bound;
    console.log(`cmux-remote server on http://${HOST}:${bound} with ${MACHINES.length} machine(s)`);
    afterListen();
    startLocalDiscovery(bound);
  });
}

// p41 A18: SIGTERM/SIGINT -> every open SSE stream gets `event: restarting`, then a short drain and
// exit.
if (FRONT) {
  // Front door first (stop accepting; open streams closed after 5 s), then node's own drain + exit.
  const h = () => { if (front) front.shutdown(); graceful.shutdown(); };
  process.on('SIGTERM', h); process.on('SIGINT', h);
} else graceful.install();
// D52/D93/D99 process guards: installed at the top of this file, before main() (see installProcessGuards).
}
