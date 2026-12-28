'use strict';
// pairing.js — QR pairing for the native app (p41 B2). The host mints a one-time code (shown as a QR
// by bin/cmux-remote-pair.js), the app trades it once for a DEVICE KEY, and that key then works
// anywhere SERVER_TOKEN does. Many devices, each revocable on its own.
//
// Routes (all dispatched here, before server.js's SERVER_TOKEN gate, because each has its own rule):
//   POST   /api/pair/start          SERVER_TOKEN or a device key with canInvite (D40 W2: the desktop app paired on
//                                   the Mac); only an OPEN server (no SERVER_TOKEN) accepts a local-only request
//                                   instead -> { code, expiresAt, qr }. 403 not_allowed (a key without canInvite),
//                                   409 no_public_address (no PUBLIC_URL and a loopback Host: the phone could not
//                                   reach the link), 429 rate_limited (per credential) | too_many_codes (server-wide)
//   POST   /api/pair/claim          no credential: the code is the credential  { code, deviceName } -> { deviceKey }
//                                   optional { hubDeviceId, installId } (p63 AM-6): stored on the key; clears a tombstone
//                                   and asks the hub to restore that install id (best effort, logged)
//   POST   /api/pair/claim reply also carries serverId (P48-S01; null when the server-id file is unreadable)
//   POST   /api/pair/claim and GET /api/pair/me replies carry direct: [{ kind: 'tailscale', host }] only when the
//                                   direct path is on and this Mac is on Tailscale; no port: the door opens on demand and
//                                   its port is in the lan-ticket mint reply (p57 RD1 R4, lib/tailscale-reach.js)
//   POST   /api/pair/claim and GET /api/pair/me replies carry machineId: this Mac's registry id (hello localMachine; the
//                                   id screen-ws unlock seals and looks up under, p58 U6 F1) when known
//   POST   /api/pair/claim and GET /api/pair/me replies carry unlockKey: { v: 1, keyId, publicKey, alg } (p58 U6,
//                                   lib/unlock-pairing.js pairingRecord: the Bridge unlock PUBLIC key the app pins natively;
//                                   /me lets an already-paired device pin it over its device key) only when the
//                                   Bridge core has written the public record
//   POST   /api/pair/prove          no credential (P48-S01 challenge-response, tunnel + LAN) { deviceId, nonce, host }
//                                   -> 200 { mac, serverId }, mac = base64url HMAC-SHA256(key = the device's stored
//                                   keyHash: the 64 ASCII bytes of the lowercase hex sha256 of the device key's UTF-8
//                                   string, exactly as in devices.json), msg = nonce + "\n" + host), host =
//                                   the Host header received, lowercased, port stripped; it must equal body.host the same
//                                   way. Unknown/revoked deviceId, bad nonce, host mismatch, any bad body -> the same
//                                   404 { error: 'not_found' }. 429 rate_limited per source + global (config/limits.js
//                                   pairing.prove*). The device key never travels; serverId is identity, not a credential.
//   POST   /api/pair/me/identity    a device key only (p63 AM-7) { installId, hubDeviceId? } -> 200 { ok, installId, hubDeviceId }:
//                                   names the caller's OWN record once (409 already_set for another value; 401 device_removed
//                                   when the Mac removed that install: the key is revoked)
//   GET    /api/pair/me             a device key only (P48-S01; used after prove) -> { deviceId, serverId, followToken };
//                                   401 unauthorized, 503 server_id_unavailable
//   GET    /api/pair/devices        server credential (SERVER_TOKEN or a device key)
//   DELETE /api/pair/devices/:id    same; revokes one device
//   GET    /api/pair/hello          no credential, local-only (D40): harmless facts for the desktop app's probe
//                                   -> { app, version, serverId, localMachine, hasPublicUrl, autoPair }
//   POST   /api/pair/local          no credential, local-only (D40 W1) { deviceName } -> 202 { requestId, number }
//                                   pops an Allow/Deny dialog on this Mac showing `number`; 409 pending, 429 rate_limited,
//                                   403 local_only | unavailable
//   POST   /api/pair/local/wait     local-only { requestId } -> 200 { deviceKey, id, serverId, localMachine } after the
//                                   Allow click; 403 denied | timeout | unavailable; 404 unknown/used requestId
//
// Local pairing needs a TCP loopback peer. In SERVER_SOCKET mode (p19) the peer is a unix socket with no address,
// localOnly() refuses it, and local pairing is unsupported (403): a shared Mac pairs by QR instead.
// serverId is an identity, never a credential: nothing here trusts a caller because it knows it.
//
// A device key is 32 random bytes, base64url, shown once. Only its sha256 is stored, with
// { id, deviceName, createdAt, lastSeenAt }, in a 0600 file written atomically.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const frontDoor = require('./front-door');
const cfg = require('../config/limits');

const DEFAULT_FILE = path.join(os.homedir(), '.config', 'cmux-remote', 'devices.json');
const CODE_TTL_MS = 10 * 60 * 1000;
// No 0/O, 1/I, l: a code is read off a screen and typed if the camera fails.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;
// 8 chars of this alphabet is ~39 bits; the throttle is what makes guessing one hopeless.
const CLAIM_MISSES = 10;
const CLAIM_WINDOW_MS = 60 * 1000;
const SEEN_WRITE_MS = 60 * 1000;     // lastSeenAt is persisted at most this often per device
const NAME_MAX = 64;
const ID_RE = /^[0-9a-f]{24}$/;
// Local pairing (D40 W1): one dialog at a time, a few per window, and a fixed time to click.
const LOCAL_PENDING_MAX = 1;
const LOCAL_ATTEMPTS = 3;
const LOCAL_WINDOW_MS = 10 * 60 * 1000;
const LOCAL_WAIT_MS = 60 * 1000;
const LOCAL_KEEP_MS = 30 * 1000;      // a decided-but-uncollected result is kept this long for a late /wait
const REQ_ID_RE = /^[0-9a-f]{32}$/;
// Invite gate (D40 W2): starts per credential per window, and unclaimed live codes server-wide.
const INVITE_STARTS = 5;
const INVITE_WINDOW_MS = 60 * 1000;
const LIVE_CODES_MAX = 20;
const PKG_VERSION = (() => { try { return String(require('../package.json').version || ''); } catch (_) { return ''; } })();

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    pragma: 'no-cache',
    expires: '0',
    'surrogate-control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req, cb, cap = 16 * 1024) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > cap) req.destroy(); });
  // Parse inside the try, call back outside it: an error thrown by the callback must not be caught
  // here and answered as a second, bogus "bad body" call.
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(body || '{}'); } catch (_) { /* null = bad body */ }
    cb(parsed);
  });
}

// p41 D199 (HMX-86): a local pair request comes from this same Mac (localOnly: loopback peer), but the iOS-on-Mac
// build reports an iPad model ("iPad Pro (12.9-inch) (3rd generation)"), and the dialog read "Device: iPad Pro".
// An iOS hardware label, or none, from loopback is this Mac's own app; any other label (the app's own
// "This Mac (HyprMux app)", a Mac's name) is kept as sent.
const THIS_MAC_LABEL = 'This Mac (HyprMux app)';
const APP_SLUG = 'hyprmux';           // the hub app slug: bind proofs (PROOF_SLUG) and the pair-grant JWKS path (p63)
const IOS_MODEL_RE = /^(iPad|iPhone|iPod)\b/i;
function thisMacName(deviceName) {
  const n = String(deviceName || '').trim().slice(0, NAME_MAX);
  return !n || n === 'device' || IOS_MODEL_RE.test(n) ? THIS_MAC_LABEL : n;
}

// A request that really came from this machine's own CLI: loopback peer, no sign of a proxy, a
// loopback Host, and not driven by a web page. Only used on an OPEN server (no SERVER_TOKEN); a server
// with a token always wants it.
//  - A tunnel (cloudflared, ngrok, Tailscale funnel) connects from 127.0.0.1 too, so the peer address
//    alone says nothing; it always adds a forwarding header.
//  - DNS rebinding points a web page's own hostname at 127.0.0.1, so the peer is loopback and nothing is
//    forwarded. The Host then names the attacker's domain, and the browser adds Origin and/or
//    Sec-Fetch-Site, which a CLI never sends.
const FORWARD_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'cf-ray'];
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function localOnly(req) {
  // Under the Bun front door node sees the front door's own loopback socket; the door's port map names the peer.
  const a = frontDoor.peerAddress(req);
  const loopback = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  if (!loopback || FORWARD_HEADERS.some((h) => req.headers[h] !== undefined)) return false;
  if (!LOOPBACK_HOST.test(String(req.headers.host || ''))) return false;
  if (req.headers.origin !== undefined) return false;
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'none';
}

// The credential a request presents, in the three forms server.js already accepts.
function presented(req, u) {
  const h = req.headers['authorization'] || '';
  return [h.startsWith('Bearer ') ? h.slice(7) : '', req.headers['x-app-token'] || '', u.searchParams.get('token') || ''];
}

function newCode(randomInt) {
  let c = '';
  for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[randomInt(ALPHABET.length)];
  return c;
}

// Q5 (p57 RD-2): stable u32 virtual display serial for a device id; never 0 (the helper refuses 0).
function serialFor(id) {
  const n = crypto.createHash('sha256').update(String(id)).digest().readUInt32BE(0);
  return n === 0 ? 1 : n;
}
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// serverId: a random id made once and kept next to devices.json, so the desktop app can tell this is
// the same server it already paired through a tunnel. HMX21-03 (BJ-03): only a truly absent file (ENOENT)
// mints one. A file that cannot be read, or does not hold an id, is never replaced: the read is tried
// serverIdReadAttempts times, then this throws (code SERVER_ID_UNREADABLE) and the caller retries later,
// because a new id makes the app see a different Mac. A minted id that cannot be written still serves this run.
// Read (or made) on first use, not at createPairing(): a server that never answers hello writes nothing.
function loadServerId(idFile, log) {
  let last = null;
  for (let i = 0; i < Math.max(1, cfg.get('pairing', 'serverIdReadAttempts')); i++) {
    try {
      const t = fs.readFileSync(idFile, 'utf8').trim();
      if (ID_RE.test(t)) return t;
      last = new Error('not a server id');
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') { last = null; break; }   // absent: first run
      last = e;
    }
  }
  if (last) {
    log.error(`pairing: ${idFile} unreadable, keeping it and not making a new server id: ${last.message}`);
    const err = new Error(`server id unreadable: ${last.message}`);
    err.code = 'SERVER_ID_UNREADABLE';
    throw err;
  }
  const id = crypto.randomBytes(12).toString('hex');
  try { writeAtomic(idFile, `${id}\n`); } catch (e) { log.error(`pairing: could not write ${idFile}, server id will not persist: ${e.message}`); }
  return id;
}

// P48-S09 follow token: 32 random bytes (pairing.followTokenBytes), base64url, in `follow-token` next to devices.json
// (0600). Handed to devices at claim and GET /api/pair/me; the hub keeps only sha256 hex of it (the Swift Bridge reads
// the same file and sends that hash on ensure). Same rule as server-id: only a truly absent file mints one, and the
// mint never replaces a file that appeared meanwhile (link, not rename). A file that cannot be read or does not hold
// a token is UNKNOWN: never replaced except by an explicit rotation (device revoke here; owner change and a hub 409
// in the Swift Bridge). Read per request, never cached: the Swift Bridge may rotate it under this process.
const FOLLOW_RE = /^[A-Za-z0-9_-]{16,128}$/;
const newFollowToken = () => crypto.randomBytes(cfg.get('pairing', 'followTokenBytes')).toString('base64url');
function readFollowToken(followFile, log) {
  let t;
  try { t = fs.readFileSync(followFile, 'utf8').trim(); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') { log.error(`pairing: ${followFile} unreadable, keeping it: ${e.message}`); return null; }
    return mintFollowToken(followFile, log);
  }
  if (FOLLOW_RE.test(t)) return t;
  log.error(`pairing: ${followFile} holds no follow token, keeping it`);
  return null;
}
function mintFollowToken(followFile, log) {
  const tok = newFollowToken();
  const tmp = `${followFile}.${process.pid}.mint`;
  try {
    fs.mkdirSync(path.dirname(followFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${tok}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.linkSync(tmp, followFile);           // EEXIST: someone minted first; theirs stands
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    if (e.code === 'EEXIST') return readFollowToken(followFile, log);
    log.error(`pairing: could not write ${followFile}: ${e.message}`);
    return null;
  }
  try { fs.unlinkSync(tmp); } catch (_) {}
  return tok;
}
// Explicit rotation: a new token replaces the file whatever it held (write-then-rename, 0600). -> true | false.
function rotateFollowToken(followFile, log, write = writeAtomic) {
  try { write(followFile, `${newFollowToken()}\n`); return true; } catch (e) {
    log.error(`pairing: follow token rotation failed: ${e.message}`);
    return false;
  }
}

// `write(file, text)` is injectable so a test can make the disk fail.
// `localMachine` (id or () => id) and `autoPair` (bool or () => bool) feed /api/pair/hello; functions
// are read per request, so server.js can hand over values it builds after this module is created.
function createPairing({ file = process.env.DEVICES_FILE || DEFAULT_FILE, idFile, followFile: followFileOpt, serverToken = '', publicUrl = '', now = Date.now, log = console, write = writeAtomic,
  version = PKG_VERSION, localMachine = null, localMac = null, autoPair, confirm = null, localWaitMs = LOCAL_WAIT_MS, policy = null,
  direct = null, onRevoke = null, unlockKey = null, grant = null } = {}) {
  // p58 U7 (specs § 13.10): a device that leaves (revoked, or replaced by a new claim for its hub id) also loses its
  // unlock enrolment. onRevoke(id) runs after the key is gone from memory; it never blocks or fails the revoke.
  const gone = (id) => { if (typeof onRevoke === 'function') { try { onRevoke(id); } catch (e) { log.error(`pairing: unlock cleanup for a revoked device failed: ${e.message}`); } } };
  // p57 RD1: `direct` () => [{ kind, host }] (lib/tailscale-reach.js). The key is in a device's record only when non-empty.
  // p58 U6: `unlockKey` () => { v: 1, keyId, publicKey, alg } | null (lib/unlock-pairing.js pairingRecord). Public only; a
  // missing or malformed record (or a throw) leaves the key out, so the app answers bridge_too_old, never a bad pin.
  const unlockPart = () => {
    let r = null; try { r = typeof unlockKey === 'function' ? unlockKey() : null; } catch (_) { r = null; }
    return r && r.v === 1 && typeof r.keyId === 'string' && typeof r.publicKey === 'string' && typeof r.alg === 'string'
      ? { unlockKey: { v: 1, keyId: r.keyId, publicKey: r.publicKey, alg: r.alg } } : {};
  };
  // p58 U6 F1: `machineId` = this Mac's registry id (the localMachine provider /api/pair/hello reads). It is the id
  // lib/screen-ws.js unlockConn passes as machineId (m.id) into the unlock seal context and the enrolment lookup, so a
  // device paired through the tunnel (where hello is loopback-only, 403) pins, seals and looks up under the same id.
  // Present only when known; a throwing provider leaves it out.
  const machinePart = () => { let lm = null; try { lm = lmNow(); } catch (_) { lm = null; } return typeof lm === 'string' && lm ? { machineId: lm } : {}; };
  const directPart = () => { let d = []; try { d = typeof direct === 'function' ? direct() : []; } catch (_) { d = []; } return Array.isArray(d) && d.length ? { direct: d } : {}; };
  // p42: plan policy (lib/plan-policy.js), awaited for start, claim and devices*. null = no plan checks.
  const { respond } = require('./plan-policy');
  // A key revoked or replaced closes its open sessions at once (R5).
  const changed = () => { if (policy && policy.recheck) { try { policy.recheck(); } catch (_) {} } };
  // autoPair defaults to "a confirm mechanism exists here". available() is cached by the confirm module, so
  // hello never spawns a process however often it is probed.
  const autoPairNow = () => (autoPair === undefined ? !!(confirm && confirm.available()) : !!(typeof autoPair === 'function' ? autoPair() : autoPair));
  const codes = new Map();               // code -> { exp, by } (by = minting device id | 'token' | 'local')
  const inviteStarts = new Map();        // credential (device id | 'token' | 'local') -> recent start timestamps
  let misses = [];                       // timestamps of recent failed claims
  let unreadableAt = 0;                  // HMX21-03: when devices.json was last found unreadable (0 = readable)
  let backedUp = false;                  // the unreadable file was copied aside once this run
  let devices = load();
  let unsaved = false;                   // a revoke that is in memory but not yet on disk
  const serverIdFile = idFile || path.join(path.dirname(file), 'server-id');
  let serverIdCache = '';
  const serverId = () => serverIdCache || (serverIdCache = loadServerId(serverIdFile, log));
  const followFile = followFileOpt || path.join(path.dirname(file), 'follow-token');
  const followToken = () => readFollowToken(followFile, log);       // null = unknown (unreadable), never re-minted

  // HMX21-03 (BJ-01): a devices.json that exists but cannot be read or parsed is UNKNOWN, not "no devices".
  // It is copied aside once, logged once, and every write is refused until a read succeeds, so a pair or
  // revoke in that state can never write a short list over the paired devices.
  function load() {
    let d;
    try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return [];
      return unreadable(e.message);
    }
    if (!d || !Array.isArray(d.devices)) return unreadable('no devices list');
    unreadableAt = 0;
    return d.devices.filter((x) => x && x.id && x.keyHash);
  }
  function unreadable(why) {
    if (!unreadableAt) {
      log.error(`pairing: ${file} unreadable, refusing pairing writes until it reads again: ${why}`);
      if (!backedUp) {
        const copy = `${file}${cfg.get('pairing', 'unreadableSuffix')}${now()}`;
        try { fs.copyFileSync(file, copy); backedUp = true; log.error(`pairing: copied ${file} to ${copy}`); } catch (e) { log.error(`pairing: could not copy ${file} aside: ${e.message}`); }
      }
    }
    unreadableAt = now() || 1;
    return [];
  }
  // true when devices.json is readable (re-reads it while it is not; `force` skips the retry gap).
  function readable(force) {
    if (!unreadableAt) return true;
    if (!force && now() - unreadableAt < cfg.get('pairing', 'devicesRetryMs')) return false;
    const d = load();
    if (unreadableAt) return false;
    devices = d;
    log.error(`pairing: ${file} readable again (${d.length} devices)`);
    return true;
  }
  // Writes `list` (default: the current devices). Any successful write carries every in-memory change,
  // so it also settles a revoke that failed to persist earlier.
  function save(list = devices) {
    if (unreadableAt) { const e = new Error(`${file} unreadable, write refused`); e.code = 'DEVICES_UNREADABLE'; throw e; }
    write(file, JSON.stringify({ devices: list }, null, 2));
    unsaved = false;
  }
  function saveQuietly() {
    try { save(); } catch (e) { log.error(`pairing: could not write ${file}: ${e.message}`); }
  }

  // ---- p63 removed stays removed (specs p63 § Grant contract) ----
  // A phone removed on the Mac (Account.swift DeviceRemoval -> DELETE /api/pair/devices/:id with SERVER_TOKEN) leaves a
  // tombstone naming its hub device row id (hdi) and its app install id (did = the hub row deviceId). The hub hard-deletes
  // the row, so the app's next POST /devices makes a NEW row id; the install id stays. A grant naming either is refused
  // (401 device_removed); only a code claim for that device clears it. A phone removing itself (AM-5 sign-out) leaves none.
  const tombFile = path.join(path.dirname(file), 'pair-grant-tombstones.json');
  // -> [{ hdi, did, at }] | null (unreadable: unknown, so grants and removals refuse rather than guess).
  function tombstones() {
    let d;
    try { d = JSON.parse(fs.readFileSync(tombFile, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return [];
      log.error(`pairing: ${tombFile} unreadable: ${e.message}`);
      return null;
    }
    return d && Array.isArray(d.tombstones) ? d.tombstones.filter((t) => t && typeof t === 'object') : null;
  }
  const names = (t, k) => (!!k.hdi && t.hdi === k.hdi) || (!!k.did && t.did === k.did);
  // -> true | false | null (unreadable)
  function tombstoned(k) { const l = tombstones(); return l === null ? null : l.some((t) => names(t, k)); }
  // -> true | 'storage_failed'. Written before the key is revoked, so a failed write revokes nothing and the Mac retries.
  function addTombstone(dev) {
    const k = { hdi: dev.hubDeviceId || null, did: dev.installId || null };
    if (!k.hdi && !k.did) return true;          // a device never bound to the hub cannot come back by grant
    const l = tombstones();
    if (l === null) return 'storage_failed';
    try { write(tombFile, JSON.stringify({ tombstones: [...l.filter((t) => !names(t, k)), { ...k, at: now() }] }, null, 2)); } catch (e) {
      log.error(`pairing: could not write ${tombFile}: ${e.message}`);
      return 'storage_failed';
    }
    return true;
  }
  // p63 AM-8: a remove on another Mac of the account reaches this one. Each plan refresh hands over the owner's hub revoke
  // marks [{deviceId (app install id), revokedAt}]; every live phone key bound to a marked install id and minted no later
  // than the mark is tombstoned and revoked (401 from then on), each logged. A key with no installId is never revoked here
  // (scripts list those for review). A key minted after the mark (a code pairing, which clears the mark) is kept.
  function applyRevokedMarks(marks) {
    const at = new Map();
    for (const m of Array.isArray(marks) ? marks : []) {
      const t = m && typeof m.deviceId === 'string' && m.deviceId ? Date.parse(m.revokedAt) : NaN;
      if (Number.isFinite(t)) at.set(m.deviceId, t);
    }
    if (!at.size || !readable(true)) return 0;
    const hits = devices.filter((d) => d.kind !== 'assistant' && d.local !== true && typeof d.installId === 'string' && d.installId
      && at.has(d.installId) && Number(d.createdAt) <= at.get(d.installId));
    let n = 0;
    for (const d of hits) {
      if (addTombstone(d) !== true) { log.error(`pairing: hub revoke mark for install ${d.installId}: key ${d.id} kept, tombstone write failed (next refresh retries)`); continue; }
      const r = revoke(d.id);
      if (r === true) n++;
      log.log(`pairing: hub revoke mark for install ${d.installId}: key ${d.id} (${d.deviceName}) revoked${r === 'storage_failed' ? ' (held in memory, write failed)' : ''}`);
    }
    return n;
  }
  if (policy && typeof policy.onRevokedMarks === 'function') policy.onRevokedMarks(applyRevokedMarks);

  function clearTombstones(k) {
    const l = tombstones();
    if (!l || !l.some((t) => names(t, k))) return;
    try { write(tombFile, JSON.stringify({ tombstones: l.filter((t) => !names(t, k)) }, null, 2)); } catch (e) {
      log.error(`pairing: could not write ${tombFile}, tombstone for ${k.hdi || k.did} kept: ${e.message}`);
    }
  }

  const sweep = () => { for (const [c, e] of codes) if (e.exp + CODE_TTL_MS <= now()) codes.delete(c); };

  // -> { code, expiresAt } | { error: 'rate_limited' | 'too_many_codes' }. `by` is the credential: the minting
  // device id, 'token' or 'local'. Only a mint uses up the per-credential budget.
  function start(by = 'token') {
    sweep();
    const t = now();
    const recent = (inviteStarts.get(by) || []).filter((s) => s > t - INVITE_WINDOW_MS);
    inviteStarts.set(by, recent);
    if (recent.length >= INVITE_STARTS) return { error: 'rate_limited' };
    let live = 0;
    for (const e of codes.values()) if (e.exp > t) live++;
    if (live >= LIVE_CODES_MAX) return { error: 'too_many_codes' };
    let code;
    do { code = newCode(crypto.randomInt); } while (codes.has(code));
    const expiresAt = t + CODE_TTL_MS;
    codes.set(code, { exp: expiresAt, by });
    recent.push(t);
    return { code, expiresAt };
  }

  // -> { deviceKey, id } | { error: 'rate_limited' | 'invalid_code' | 'code_expired' }
  // p42: is this code reservable (exists, not expired)? Checked before the awaited policy so a refusal never consumes it.
  function peekCode(rawCode) {
    const e = codes.get(String(rawCode || '').trim().toUpperCase());
    if (e === undefined) return 'invalid_code';
    return e.exp <= now() ? 'code_expired' : null;
  }

  function claim(rawCode, deviceName, extra = {}) {
    const t = now();
    misses = misses.filter((m) => m > t - CLAIM_WINDOW_MS);
    if (misses.length >= CLAIM_MISSES) return { error: 'rate_limited' };
    if (!readable(true)) return { error: 'storage_failed' };   // HMX21-03: the code stays live for a retry
    const code = String(rawCode || '').trim().toUpperCase();
    const entry = codes.get(code);
    if (entry === undefined) { misses.push(t); return { error: 'invalid_code' }; }
    codes.delete(code);                                   // single use, whether or not it was still good
    if (entry.exp <= t) { misses.push(t); return { error: 'code_expired' }; }
    const r = mint(deviceName, entry.by, extra);
    if (r.error) codes.set(code, entry);     // the app can retry with the same code
    return r;
  }

  // One device key for a code claim or a hub grant (p63 AM-3) -> { deviceKey, id } | { error: 'storage_failed' }.
  function mint(deviceName, by, extra = {}) {
    const t = now();
    const deviceKey = crypto.randomBytes(32).toString('base64url');
    const name = String(deviceName || '').trim().slice(0, NAME_MAX) || 'device';
    // A device paired by code or grant is never local and never invites (D40 W2): only the Allow click makes an inviter.
    const dev = { id: crypto.randomBytes(6).toString('hex'), deviceName: name, keyHash: sha256(deviceKey), createdAt: t, lastSeenAt: t,
      local: false, canInvite: false, invitedBy: by };
    if (extra.hubDeviceId) Object.assign(dev, { hubDeviceId: String(extra.hubDeviceId), ownerSub: extra.ownerSub || null, ownerEpoch: Number(extra.ownerEpoch) || 0 });
    if (extra.installId) dev.installId = String(extra.installId);   // p63: the app install id (hub row deviceId); AM-6: also alone
    // p42 T2: one key per hubDeviceId; a new claim for the same id replaces (revokes) the older key.
    const older = dev.hubDeviceId ? devices.filter((d) => d.hubDeviceId === dev.hubDeviceId) : [];
    // The device joins memory only once it is on disk: a key the app never received must not be a
    // credential, and the app can retry with the same code.
    try { save([...devices.filter((d) => !older.includes(d)), dev]); } catch (e) {
      log.error(`pairing: could not write ${file}: ${e.message}`);
      return { error: 'storage_failed' };
    }
    for (const o of older) devices.splice(devices.indexOf(o), 1);
    devices.push(dev);
    if (older.length) changed();
    for (const o of older) gone(o.id);
    return { deviceKey, id: dev.id };
  }

  // The device behind a key, or null. Never throws: this sits on the auth path of every request.
  function verifyKey(key) {
    if (!key || typeof key !== 'string') return null;
    readable();   // HMX21-03: an unreadable devices.json is re-read (at most every devicesRetryMs) until it reads
    const h = sha256(key);
    const dev = devices.find((d) => d.keyHash === h);
    if (!dev || dev.kind === 'assistant') return null;   // p54 V-4: an Assistant read key is never a device credential
    const t = now();
    if (t - dev.lastSeenAt >= SEEN_WRITE_MS) { dev.lastSeenAt = t; saveQuietly(); }
    return dev;
  }

  // A device saved before W2 has no flags: it is not local and cannot invite.
  // p42: a bound key also lists hubDeviceId (+ owner), so the Bridge maps a hub device to the local key it revokes.
  // p63 0.6.62: and installId (the hub row deviceId), so the menu maps a hub row to its key by either id.
  const list = () => devices.filter((d) => d.kind !== 'assistant').map(({ id, deviceName, createdAt, lastSeenAt, local, canInvite, invitedBy, hubDeviceId, ownerSub, ownerEpoch, installId }) => ({ id, deviceName, createdAt, lastSeenAt,
    local: local === true, canInvite: canInvite === true, invitedBy: typeof invitedBy === 'string' && invitedBy ? invitedBy : null,
    ...(typeof hubDeviceId === 'string' && hubDeviceId ? { hubDeviceId, ownerSub: ownerSub || null, ownerEpoch: Number(ownerEpoch) || 0 } : {}),
    ...(typeof installId === 'string' && installId ? { installId } : {}) }));
  // Credential context for the plan policy.
  const credOf = (req, u) => (isServerToken(req, u) ? { kind: 'server' } : (() => { const d = presentedDevice(req, u); return d ? { kind: 'device', dev: d } : {}; })());

  // -> true | false (no such device) | 'storage_failed'. The revocation takes effect in memory at once
  // and stays even if the write fails: a key someone asked to kill must not work again because the
  // disk hiccuped. The next successful write (or a retried DELETE) persists it.
  function revoke(id) {
    if (!readable(true)) return 'storage_failed';   // HMX21-03: unknown devices, nothing to revoke against
    const i = devices.findIndex((d) => d.id === id);
    if (i < 0) { if (unsaved) saveQuietly(); return false; }     // a retried DELETE settles the held revoke
    const [left] = devices.splice(i, 1);
    unsaved = true;
    changed();
    if (left.kind !== 'assistant') { rotateFollowToken(followFile, log); gone(left.id); }   // p54: an Assistant key never held a follow token     // P48-S09 (D10): a revoked device's follow token stops naming this Mac
    try { save(); } catch (e) {
      log.error(`pairing: could not write ${file}, revoke of ${id} is held in memory: ${e.message}`);
      return 'storage_failed';
    }
    return true;
  }

  // ---- p54 V-4: the Assistant read key, a credential kind of its own (scope read, canInvite false) ----
  // Stored with the devices (same file, same unreadable-is-unknown and revoke paths) but never returned by
  // verifyKey or list(). Bound to one epoch with a fixed expiry; `epochNow()` is the epoch this Mac's
  // Bridge was told is current (POST /cmux/assistant/mint), so a key from any other epoch is refused here.
  let assistantEpoch = null;
  // -> { key, id } | { error: 'storage_failed' }. Mints nothing unless devices.json reads (HMX21-03).
  function mintAssistant({ epoch, ttlMs }) {
    if (!readable(true)) return { error: 'storage_failed' };
    const key = 'hmxa_' + crypto.randomBytes(32).toString('base64url');
    const t = now();
    const dev = { id: crypto.randomBytes(6).toString('hex'), deviceName: 'Assistant', kind: 'assistant', scope: 'read', keyHash: sha256(key),
      epoch: Number(epoch), expiresAt: t + ttlMs, createdAt: t, lastSeenAt: t, local: false, canInvite: false, invitedBy: 'assistant' };
    const prior = devices.filter((d) => d.kind === 'assistant');   // one Assistant key per Mac: a new mint replaces the old
    try { save([...devices.filter((d) => !prior.includes(d)), dev]); } catch (e) {
      log.error(`pairing: could not write ${file}: ${e.message}`);
      return { error: 'storage_failed' };
    }
    for (const o of prior) devices.splice(devices.indexOf(o), 1);
    devices.push(dev);
    assistantEpoch = dev.epoch;
    return { key, id: dev.id };
  }
  // -> { id, epoch, scope: 'read' } | null. Expired, revoked or other-epoch keys are refused.
  function verifyAssistant(key) {
    if (!key || typeof key !== 'string' || !key.startsWith('hmxa_')) return null;
    if (!readable()) return null;
    const h = sha256(key);
    const dev = devices.find((d) => d.kind === 'assistant' && d.keyHash === h);
    if (!dev || now() >= dev.expiresAt || dev.epoch !== assistantEpoch) return null;
    return { id: dev.id, epoch: dev.epoch, scope: 'read' };
  }
  // Renewal for the current epoch only; anything else is refused (R-10).
  function renewAssistant(id, epoch, ttlMs) {
    const dev = devices.find((d) => d.kind === 'assistant' && d.id === id);
    if (!dev || Number(epoch) !== assistantEpoch || dev.epoch !== assistantEpoch || now() >= dev.expiresAt) return false;
    dev.expiresAt = now() + ttlMs;
    saveQuietly();
    return true;
  }
  // The selecting server moved on (Mac change / stop / reconnect with pendingRevoke): this Mac's epoch is set and its keys go.
  function retireAssistant(epoch) {
    if (epoch != null) assistantEpoch = Number(epoch);
    const ids = devices.filter((d) => d.kind === 'assistant' && d.epoch !== assistantEpoch).map((d) => d.id);
    let ok = true;
    for (const id of ids) if (revoke(id) !== true) ok = false;
    return ok;
  }
  const assistantAlive = (id) => devices.some((d) => d.kind === 'assistant' && d.id === id && now() < d.expiresAt && d.epoch === assistantEpoch);

  const isServerToken = (req, u) => !!serverToken && presented(req, u).includes(serverToken);
  const credentialOk = (req, u) => !serverToken || isServerToken(req, u) || presented(req, u).some((k) => verifyKey(k));
  // The device behind the first valid key presented, or null.
  const presentedDevice = (req, u) => { for (const k of presented(req, u)) { const d = verifyKey(k); if (d) return d; } return null; };

  function baseUrl(req) {
    if (publicUrl) return publicUrl.replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return `${proto}://${req.headers.host || 'localhost'}`;
  }

  function hello() {
    const lm = typeof localMachine === 'function' ? localMachine() : localMachine;
    // D296: localMachine is a registry id ('default' on every single-Mac Bridge), so it cannot tell two Macs
    // apart. localMac is an opaque per-Mac id (a hash, never the hostname) the app matches "same Mac" on.
    const mac = lm ? (typeof localMac === 'function' ? localMac() : localMac) : null;
    return { app: 'cmux-remote', version: String(version || ''), serverId: serverId(), localMachine: lm || null, ...(mac ? { localMac: String(mac) } : {}),
      hasPublicUrl: !!publicUrl, autoPair: autoPairNow() };
  }

  // ---- local pairing (D40 W1) ----------------------------------------------------------------------
  // requestId -> { number, deviceName, state: 'pending'|'allow'|'deny'|'timeout'|'unavailable', settle: Promise,
  //               decidedAt, waiting }. The device is minted only when a waiter collects an 'allow', so a key
  //               nobody received is never a credential.
  const localReqs = new Map();
  let localAttempts = [];
  const lmNow = () => { const lm = typeof localMachine === 'function' ? localMachine() : localMachine; return lm || null; };
  function sweepLocal() {
    const t = now();
    for (const [id, r] of localReqs) if (r.state !== 'pending' && r.decidedAt + LOCAL_KEEP_MS <= t) localReqs.delete(id);
  }
  const pendingCount = () => [...localReqs.values()].filter((r) => r.state === 'pending').length;
  // p41 D306 (k104 "Allow, then nothing changes"): one info line per local-pair step, keyed by the first 8 hex of
  // the request id (never the number, never a key), so a failed "Use this Mac" can be read back from server.log.
  const info = (m) => { try { (log.info || log.log).call(log, `pairing: local ${m}`); } catch (_) {} };

  // -> { requestId, number } | { error: 'unavailable' | 'pending' | 'rate_limited' }
  // Only reached through localOnly (loopback peer), so the asking app runs on this same Mac (D199).
  function localStart(deviceName) {
    sweepLocal();
    if (!confirm || !confirm.available()) { info('start refused: unavailable'); return { error: 'unavailable' }; }
    if (pendingCount() >= LOCAL_PENDING_MAX) { info('start refused: pending'); return { error: 'pending' }; }
    const t = now();
    localAttempts = localAttempts.filter((a) => a > t - LOCAL_WINDOW_MS);
    if (localAttempts.length >= LOCAL_ATTEMPTS) { info('start refused: rate_limited'); return { error: 'rate_limited' }; }
    localAttempts.push(t);
    const requestId = crypto.randomBytes(16).toString('hex');
    info(`r=${requestId.slice(0, 8)} dialog shown`);
    const number = String(crypto.randomInt(10000)).padStart(4, '0');
    const name = thisMacName(deviceName);
    const r = { number, deviceName: name, state: 'pending', decidedAt: 0, waiting: false };
    let timer;
    // The server's deadline also closes the dialog (W1 review 3): a dialog nobody can still answer must not linger.
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const decide = (a) => {
      if (r.state !== 'pending') return;           // first answer wins; a late click after the cut-off does nothing
      clearTimeout(timer);
      r.state = ['allow', 'deny', 'timeout', 'unavailable'].includes(a) ? a : 'unavailable';
      r.decidedAt = now();
      info(`r=${requestId.slice(0, 8)} answer=${r.state}`);
    };
    r.settle = new Promise((resolve) => {
      timer = setTimeout(() => { decide('timeout'); if (ac) ac.abort(); resolve(); }, localWaitMs + 2000);
      if (timer.unref) timer.unref();
      let p;
      try { p = Promise.resolve(confirm.ask({ number, deviceName: name, timeoutMs: localWaitMs, signal: ac ? ac.signal : undefined })); } catch (e) { p = Promise.reject(e); }
      p.then((a) => { decide(a); resolve(); }, (e) => { log.error(`pairing: local confirm failed: ${(e && e.message) || e}`); decide('unavailable'); resolve(); });
    });
    localReqs.set(requestId, r);
    return { requestId, number };
  }

  // Mints the device for an allowed request. -> { deviceKey, id } | { error: 'storage_failed' }
  function mintLocal(r) {
    if (!readable(true)) return { error: 'storage_failed' };
    const t = now();
    const deviceKey = crypto.randomBytes(32).toString('base64url');
    const dev = { id: crypto.randomBytes(6).toString('hex'), deviceName: r.deviceName, keyHash: sha256(deviceKey), createdAt: t, lastSeenAt: t,
      local: true, canInvite: true, invitedBy: 'local' };
    try { save([...devices, dev]); } catch (e) {
      log.error(`pairing: could not write ${file}: ${e.message}`);
      return { error: 'storage_failed' };
    }
    devices.push(dev);
    return { deviceKey, id: dev.id };
  }

  function localWait(req, res, requestId) {
    sweepLocal();
    const r = localReqs.get(requestId);
    const rid = String(requestId || '').slice(0, 8);
    if (!r || r.waiting) { info(`r=${rid} wait 404 ${r ? 'already waiting' : 'unknown'}`); return sendJson(res, 404, { error: 'not_found' }); }
    r.waiting = true;
    info(`r=${rid} wait`);
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) gone = true; });
    r.settle.then(() => {
      try {
        if (gone) { r.waiting = false; info(`r=${rid} app gone before ${r.state}, kept for a retried wait`); return; }   // the app went away: keep the result for a retried wait
        if (r.state !== 'allow') { localReqs.delete(requestId); info(`r=${rid} wait 403 ${r.state}`); return sendJson(res, 403, { error: r.state === 'deny' ? 'denied' : r.state }); }
        const m = mintLocal(r);
        // A failed save keeps the Allow (W1 review 2): the app retries the wait, not the dialog, and no attempt is spent.
        if (m.error) { r.waiting = false; r.decidedAt = now(); return sendJson(res, 500, { error: m.error }); }
        localReqs.delete(requestId);                           // single use from here
        info(`r=${rid} device ${m.id} minted (${devices.length} devices)`);
        return sendJson(res, 200, { deviceKey: m.deviceKey, id: m.id, serverId: serverId(), localMachine: lmNow() });
      } catch (e) {
        log.error(`pairing: local wait failed: ${(e && e.stack) || e}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' });
      }
    });
  }

  function handle(req, res, u) {
    const p = u.pathname;
    try {
      if (req.method === 'GET' && p === '/api/pair/hello') {
        // No credential on purpose, so localOnly is the whole gate: it refuses tunnels (forwarding
        // headers) and web pages (Origin / cross-site / non-loopback Host). Never loosened here.
        if (!localOnly(req)) return sendJson(res, 403, { error: 'local_only' });
        let h;
        try { h = hello(); } catch (e) { if (e.code === 'SERVER_ID_UNREADABLE') return sendJson(res, 503, { error: 'server_id_unavailable' }); throw e; }
        return sendJson(res, 200, h);
      }
      if (req.method === 'POST' && (p === '/api/pair/local' || p === '/api/pair/local/wait')) {
        // No credential on purpose: the Allow click on this Mac's screen is the credential, and localOnly keeps
        // tunnels and web pages from even popping the dialog. Never loosened here.
        if (!localOnly(req)) return sendJson(res, 403, { error: 'local_only' });
        return readBody(req, (b) => {
          try {
            if (!b || typeof b !== 'object') return sendJson(res, 400, { error: 'bad_request' });
            if (p === '/api/pair/local') {
              const r = localStart(typeof b.deviceName === 'string' ? b.deviceName : '');
              if (r.error === 'pending') return sendJson(res, 409, { error: r.error });
              if (r.error === 'rate_limited') return sendJson(res, 429, { error: r.error });
              if (r.error) return sendJson(res, 403, { error: r.error });
              return sendJson(res, 202, r);
            }
            if (typeof b.requestId !== 'string' || !REQ_ID_RE.test(b.requestId)) return sendJson(res, 400, { error: 'bad_request' });
            return localWait(req, res, b.requestId);
          } catch (e) {     // runs on a stream event, outside handle's try
            log.error(`pairing: ${p} failed: ${(e && e.stack) || e}`);
            if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' });
          }
        });
      }
      if (req.method === 'POST' && p === '/api/pair/start') {
        // A server with a SERVER_TOKEN always wants a credential (the token or an existing device key):
        // "loopback" proves nothing against DNS rebinding or another local user. The local-only
        // exemption is for an OPEN server, where there is no token to ask for.
        // D40 W2: a device key invites only with canInvite === true (the Mac's own app); a phone paired by QR
        // cannot mint codes for more phones. A pre-W2 device has no flag, so it cannot.
        let by;
        if (serverToken) {
          if (isServerToken(req, u)) by = 'token';
          else {
            const dev = presentedDevice(req, u);
            if (!dev) return sendJson(res, 401, { error: 'unauthorized' });
            if (dev.canInvite !== true) return sendJson(res, 403, { error: 'not_allowed' });
            by = dev.id;
          }
        } else if (!localOnly(req)) {
          return sendJson(res, 403, { error: 'local_only' });
        } else by = 'local';
        // With no PUBLIC_URL the link carries the request Host; a loopback one is unreachable from the phone.
        if (!publicUrl && LOOPBACK_HOST.test(String(req.headers.host || ''))) return sendJson(res, 409, { error: 'no_public_address' });
        if (policy) {
          return policy.authorize(req, u, { op: 'start', cred: credOf(req, u), local: localOnly(req) }).then((refusal) => {
            if (refusal) return respond(res, refusal);
            const s2 = start(by);
            if (s2.error) return sendJson(res, 429, { error: s2.error });
            return sendJson(res, 200, { code: s2.code, expiresAt: s2.expiresAt, qr: `hyprmux://pair?u=${encodeURIComponent(baseUrl(req))}&c=${s2.code}` });
          }).catch((e) => { log.error(`pairing: start failed: ${(e && e.stack) || e}`); respond(res, e, 'pairing_error'); });
        }
        const s = start(by);
        if (s.error) return sendJson(res, 429, { error: s.error });
        const { code, expiresAt } = s;
        return sendJson(res, 200, { code, expiresAt, qr: `hyprmux://pair?u=${encodeURIComponent(baseUrl(req))}&c=${code}` });
      }
      if (policy && req.method === 'GET' && p === '/api/pair/nonce') return nonceRoute(req, res, u);
      if (policy && req.method === 'POST' && p === '/api/pair/bind') {
        return readBody(req, (b) => { bindRoute(req, res, u, b).catch((e) => { log.error(`pairing: bind failed: ${(e && e.stack) || e}`); respond(res, e, 'pairing_error'); }); });
      }
      if (req.method === 'POST' && p === '/api/pair/prove') return proveRoute(req, res);
      if (req.method === 'POST' && p === '/api/pair/me/identity') {
        const dev = presentedDevice(req, u);
        if (!dev) return sendJson(res, 401, { error: 'unauthorized' });
        return readBody(req, (b) => {
          try { identityRoute(res, dev, b); } catch (e) {     // a stream event: an escape would kill the process
            log.error(`pairing: identity failed: ${(e && e.stack) || e}`);
            if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' });
          }
        });
      }
      if (req.method === 'GET' && p === '/api/pair/me') {
        // A device key only: SERVER_TOKEN or an open server proves no device, and /me names the caller's device.
        const dev = presentedDevice(req, u);
        if (!dev) return sendJson(res, 401, { error: 'unauthorized' });
        let sid;
        try { sid = serverId(); } catch (e) { if (e.code === 'SERVER_ID_UNREADABLE') return sendJson(res, 503, { error: 'server_id_unavailable' }); throw e; }
        return sendJson(res, 200, { deviceId: dev.id, serverId: sid, followToken: followToken(), ...directPart(), ...unlockPart(), ...machinePart() });
      }
      if (req.method === 'POST' && p === '/api/pair/claim') {
        return readBody(req, (b) => {
          try {
            if (!b || typeof b.code !== 'string' || !b.code.trim()) return sendJson(res, 400, { error: 'bad_request' });
            if (policy) return policedClaim(req, res, u, b);
            const r = claim(b.code, b.deviceName);
            if (r.error === 'rate_limited') return sendJson(res, 429, { error: r.error });
            if (r.error === 'code_expired') return sendJson(res, 410, { error: r.error });
            if (r.error === 'storage_failed') return sendJson(res, 500, { error: r.error });
            if (r.error) return sendJson(res, 404, { error: r.error });
            return sendJson(res, 200, { deviceKey: r.deviceKey, id: r.id, serverId: serverIdOrNull(), followToken: followToken(), ...directPart(), ...unlockPart(), ...machinePart() });
          } catch (e) {     // runs on a stream event, outside handle's try: an escape would kill the process
            log.error(`pairing: claim failed: ${(e && e.stack) || e}`);
            if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' });
          }
        });
      }
      if (req.method === 'POST' && p === '/api/pair/grant') {
        if (!grant) return sendJson(res, 404, { error: 'not_found' });   // not a HyprMux Bridge: no hub, no grants
        return readBody(req, (b) => {
          grantRoute(res, b).catch((e) => { log.error(`pairing: grant failed: ${(e && e.stack) || e}`); if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' }); });
        });
      }
      if (p === '/api/pair/devices' || p.startsWith('/api/pair/devices/')) {
        if (!credentialOk(req, u)) return sendJson(res, 401, { error: 'unauthorized' });
        if (policy) {
          return policy.authorize(req, u, { op: 'devices', cred: credOf(req, u), local: localOnly(req), keys: list() })
            .then((refusal) => (refusal ? respond(res, refusal) : devicesRoute(req, res, p, u)))
            .catch((e) => { log.error(`pairing: ${p} failed: ${(e && e.stack) || e}`); respond(res, e, 'pairing_error'); });
        }
        return devicesRoute(req, res, p, u);
      }
      return sendJson(res, 404, { error: 'not_found' });
    } catch (e) {
      log.error(`pairing: ${req.method} ${p} failed: ${(e && e.stack) || e}`);
      if (!res.headersSent) return sendJson(res, 500, { error: 'pairing_error' });
      try { return res.end(); } catch (_) { return undefined; }
    }
  }

  // p63 AM-3: POST /api/pair/grant { grant, hubDeviceId, label }. No credential: the hub-signed grant is the
  // credential (lib/pair-grant.js checks). Mints exactly as a code claim, bound to hubDeviceId (one key per id).
  async function grantRoute(res, b) {
    if (!b || typeof b.grant !== 'string' || typeof b.hubDeviceId !== 'string' || !b.hubDeviceId) return sendJson(res, 400, { error: 'bad_request' });
    const v = await grant.verify({ grant: b.grant, hubDeviceId: b.hubDeviceId });
    if (!v.ok) return sendJson(res, v.status, { reason: v.reason });
    const did = typeof v.claims.did === 'string' && v.claims.did ? v.claims.did : null;
    const removed = tombstoned({ hdi: v.claims.hdi, did });
    if (removed === null) return sendJson(res, 500, { error: 'storage_failed' });
    if (removed) return sendJson(res, 401, { reason: 'device_removed' });
    // Sync commit: owner re-read after the awaited JWKS fetch (a sign-out or new owner in between refuses).
    const o = grant.owner();
    if (!o || !o.ownerSub) return sendJson(res, 409, { reason: 'signed_out' });
    if (o.ownerSub !== v.owner.ownerSub || Number(o.ownerEpoch) !== Number(v.owner.ownerEpoch)) return sendJson(res, 401, { reason: 'wrong_owner' });
    if (!readable(true)) return sendJson(res, 500, { error: 'storage_failed' });
    if (policy && !policy.claimAllowed(list())) return respond(res, require('./plan-policy').planLimit('devices'));
    return sendClaim(res, mint(b.label, 'grant', { hubDeviceId: b.hubDeviceId, ownerSub: o.ownerSub, ownerEpoch: o.ownerEpoch, installId: did }));
  }

  // p63 AM-7: POST /api/pair/me/identity { installId, hubDeviceId? }, a device key only. A key paired by code before 351
  // carries no install id, so the Mac menu (remove by install id) cannot find it; the app sends it once on start. It is
  // written on the CALLER's record only (no id in the path), and only where the record has none yet: the same value
  // again -> 200, another -> 409 already_set. hubDeviceId is a name only (no ownerSub: plan binding still needs
  // /api/pair/bind's proof) and is skipped when another key holds it (one key per hubDeviceId). An install or hub row
  // the Mac already removed (tombstone) revokes this key too -> 401 device_removed.
  function identityRoute(res, dev, b) {
    const str = (v) => typeof v === 'string' && v.length > 0;
    if (!b || !str(b.installId) || (b.hubDeviceId !== undefined && b.hubDeviceId !== null && !str(b.hubDeviceId))) return sendJson(res, 400, { error: 'bad_request' });
    if (!readable(true)) return sendJson(res, 500, { error: 'storage_failed' });
    if (!devices.includes(dev)) return sendJson(res, 401, { error: 'unauthorized' });
    if (dev.installId && dev.installId !== b.installId) return sendJson(res, 409, { error: 'already_set' });
    const wantHdi = str(b.hubDeviceId) ? b.hubDeviceId : null;
    const removed = tombstoned({ hdi: dev.hubDeviceId || wantHdi, did: b.installId });
    if (removed === null) return sendJson(res, 500, { error: 'storage_failed' });
    if (removed) {
      const r = revoke(dev.id);
      if (r === 'storage_failed') return sendJson(res, 500, { error: r });
      return sendJson(res, 401, { reason: 'device_removed' });
    }
    const hdi = dev.hubDeviceId || (wantHdi && !devices.some((d) => d !== dev && d.hubDeviceId === wantHdi) ? wantHdi : null);
    if (dev.installId === b.installId && (dev.hubDeviceId || null) === hdi) return sendJson(res, 200, { ok: true, installId: dev.installId, hubDeviceId: hdi });
    const next = devices.map((d) => (d === dev ? { ...d, installId: b.installId, ...(hdi ? { hubDeviceId: hdi } : {}) } : d));
    try { save(next); } catch (e) { log.error(`pairing: could not write ${file}: ${e.message}`); return sendJson(res, 500, { error: 'storage_failed' }); }
    Object.assign(dev, { installId: b.installId }, hdi ? { hubDeviceId: hdi } : {});
    return sendJson(res, 200, { ok: true, installId: b.installId, hubDeviceId: hdi });
  }

  function devicesRoute(req, res, p, u) {
    if (req.method === 'GET' && p === '/api/pair/devices') return sendJson(res, 200, { devices: list() });
    const m = /^\/api\/pair\/devices\/([^/]+)$/.exec(p);
    if (req.method === 'DELETE' && m) {
      let id;
      try { id = decodeURIComponent(m[1]); } catch (_) { return sendJson(res, 404, { error: 'not_found' }); }
      return removeRoute(req, res, u, id).catch((e) => {
        log.error(`pairing: remove ${id} failed: ${(e && e.stack) || e}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' });
      });
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  // p63 0.6.62 (x-release-captain-108): one remove, both effects, from either route. :id is the local key id, else a
  // hub device row id (hubDeviceId), else an app install id (every key matching). The Mac (SERVER_TOKEN) or a device
  // removing ANOTHER device kills the key AND writes the tombstone + the hub mark (the hub row DELETE sets the revoked
  // mark for the install id). A device removing itself (AM-5 sign-out) only kills its own key.
  // -> 200 { ok, revoked, hub: 'marked' | 'not_found' | 'failed' | 'skipped' } | 404 | 500 storage_failed.
  function removeTargets(id) {
    const exact = devices.filter((d) => d.id === id);
    if (exact.length) return exact;
    const byRow = devices.filter((d) => d.kind !== 'assistant' && d.hubDeviceId === id);
    return byRow.length ? byRow : devices.filter((d) => d.kind !== 'assistant' && d.installId === id);
  }
  async function removeRoute(req, res, u, id) {
    if (!readable(true)) return sendJson(res, 500, { error: 'storage_failed' });
    const targets = removeTargets(id);
    if (!targets.length) { revoke(id); return sendJson(res, 404, { error: 'not_found' }); }   // settles a held revoke
    const caller = isServerToken(req, u) ? null : presentedDevice(req, u);
    const self = !!caller && targets.some((d) => d.id === caller.id);
    const marks = self ? [] : targets.filter((d) => d.kind !== 'assistant');
    for (const d of marks) if (addTombstone(d) !== true) return sendJson(res, 500, { error: 'storage_failed' });
    for (const d of targets) {
      const r = revoke(d.id);
      if (r === 'storage_failed') return sendJson(res, 500, { error: r });
    }
    const keys = marks.filter((d) => d.hubDeviceId || d.installId).map((d) => ({ hdi: d.hubDeviceId || null, did: d.installId || null }));
    let hub = 'skipped';
    if (keys.length && policy && typeof policy.markRemoved === 'function') {
      const outs = await Promise.all(keys.map((k) => policy.markRemoved(k)));
      hub = outs.includes('failed') ? 'failed' : outs.includes('marked') ? 'marked' : outs[0];
    }
    return sendJson(res, 200, { ok: true, revoked: targets.length, hub });
  }

  // p42 claim under the plan policy: peek the code (404/410/429 unchanged, never consumed by a refusal), await
  // authorize, then commit synchronously (F re-counts the local key list inside the commit).
  function policedClaim(req, res, u, b) {
    const miss = peekCode(b.code);
    if (miss) { const r = claim(b.code, b.deviceName); return sendClaim(res, r); }
    const hubDeviceId = typeof b.hubDeviceId === 'string' && b.hubDeviceId ? b.hubDeviceId : null;
    return policy.authorize(req, u, { op: 'claim', hubDeviceId, local: localOnly(req) }).then(async (refusal) => {
      if (refusal) return respond(res, refusal);
      const enforced = policy.decide().mode === 'E';
      // The hub row for hubDeviceId: E's proof check, and its deviceId (the app install id) for the device record (p63).
      const ans = hubDeviceId || enforced ? await policy.deviceAnswer(hubDeviceId) : null;
      if (enforced) {                     // E: identity needs the R4 proof (nonce tied to this code)
        const pr = proofRefusal(ans, { ...b, hubDeviceId }, 'code:' + String(b.code).trim().toUpperCase());
        if (pr) return respond(res, pr);
      }
      if (peekCode(b.code)) return sendClaim(res, claim(b.code, b.deviceName));
      if (!policy.claimAllowed(list())) return respond(res, require('./plan-policy').planLimit('devices'));
      const o = hubDeviceId ? policy.owner() : {};
      // The install id: the hub row's deviceId, else the one the app sent (p63 AM-6; old apps send neither).
      const rowId = ans && ans.row && typeof ans.row.deviceId === 'string' && ans.row.deviceId ? ans.row.deviceId : null;
      const installId = rowId || (typeof b.installId === 'string' && b.installId ? b.installId : null);
      // AM-6: installId alone counts. After a Mac-side remove the hub refuses the app's POST /devices (403
      // device_revoked), so the app has no hubDeviceId and names only its install id.
      const r = claim(b.code, b.deviceName, hubDeviceId ? { hubDeviceId, ownerSub: o.ownerSub, ownerEpoch: o.ownerEpoch, installId } : installId ? { installId } : {});
      if (!r.error && (hubDeviceId || installId)) {
        clearTombstones({ hdi: hubDeviceId, did: installId });   // p63: a code pairing brings it back
        if (installId) policy.restoreDevice(installId);         // AM-6: and lifts the hub's revoked mark (best effort, logged)
      }
      return sendClaim(res, r);
    }).catch((e) => { log.error(`pairing: claim failed: ${(e && e.stack) || e}`); respond(res, e, 'pairing_error'); });
  }
  // ---- p42 proof (Ed25519) --------------------------------------------------------------------------------
  // GET /api/pair/nonce: tied to the presenting key id (any valid key, bound or not) or to a reservable code
  // (checked, never reserved or consumed). 32 random bytes, 60 s, single use, <= 100 outstanding. Never 402.
  const nonces = new Map();
  const NONCE_TTL_MS = 60 * 1000, NONCE_MAX = 100, PROOF_SLUG = APP_SLUG;
  const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
  function issueNonce(tie) {
    const t = now();
    for (const [k, v] of nonces) if (v.exp <= t) nonces.delete(k);
    if (nonces.size >= NONCE_MAX) return null;
    const nonce = crypto.randomBytes(32).toString('base64url');
    nonces.set(nonce, { exp: t + NONCE_TTL_MS, tie });
    return { nonce, exp: t + NONCE_TTL_MS, bridgeInstallId: policy.installId() };
  }
  // -> true | false. The nonce is spent whatever the outcome.
  function verifyProof({ nonce, signature, hubDeviceId, ownerSub, publicKey, tie }) {
    const n = typeof nonce === 'string' && nonces.get(nonce);
    if (n) nonces.delete(nonce);
    if (!n || n.exp <= now() || n.tie !== tie || typeof signature !== 'string' || typeof publicKey !== 'string') return false;
    try {
      const raw = Buffer.from(publicKey, 'base64url');
      if (raw.length !== 32) return false;
      const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
      const msg = ['hmx-bind-v1', PROOF_SLUG, ownerSub || '', policy.installId(), hubDeviceId, nonce].join('\n');
      return crypto.verify(null, Buffer.from(msg), key, Buffer.from(signature, 'base64url'));
    } catch (_) { return false; }
  }
  const { PolicyRefusal: PR, planLimit: PL } = require('./plan-policy');
  const BUSY = () => new PR(503, { error: 'BUSY', code: 'BUSY' });
  const BAD_PROOF = () => new PR(401, { error: 'bad_proof' });
  // E-mode identity check shared by claim and bind -> null | PolicyRefusal.
  function proofRefusal(a, b, tie) {
    if (!a.fresh) return BUSY();
    if (!a.row) return PL('devices', 'not_in_plan');
    if (a.row.status !== 'active') return PL('devices', 'paused');
    if (!a.row.publicKey) return PL('devices', 'key_required');
    if (!verifyProof({ nonce: b.nonce, signature: b.signature, hubDeviceId: b.hubDeviceId, ownerSub: a.owner.ownerSub, publicKey: a.row.publicKey, tie })) return BAD_PROOF();
    return null;
  }

  function nonceRoute(req, res, u) {
    const dev = presentedDevice(req, u);
    if (dev) return sendJson(res, 200, issueNonce('key:' + dev.id) || { error: 'rate_limited' });
    const code = u.searchParams.get('code');
    if (!code) return sendJson(res, 401, { error: 'unauthorized' });
    const miss = peekCode(code);
    if (miss === 'code_expired') return sendJson(res, 410, { error: miss });
    if (miss) return sendJson(res, 404, { error: miss });
    const n = issueNonce('code:' + String(code).trim().toUpperCase());
    return n ? sendJson(res, 200, n) : sendJson(res, 429, { error: 'rate_limited' });
  }

  // POST /api/pair/bind {hubDeviceId, nonce, signature}: identity for an existing key (bound, unbound or stale-epoch).
  async function bindRoute(req, res, u, b) {
    const dev = presentedDevice(req, u);
    if (!dev) return sendJson(res, 401, { error: 'unauthorized' });
    if (!b || typeof b.hubDeviceId !== 'string' || !b.hubDeviceId) return sendJson(res, 400, { error: 'bad_request' });
    const o0 = policy.owner();
    if (!o0.ownerSub) return sendJson(res, 200, { bound: false });          // D/F owner-null: no-op, no hub call
    const a = await policy.deviceAnswer(b.hubDeviceId);
    if (a.mode === 'D') {                                                    // migration binding: best effort, never 503
      if (!a.fresh || !a.row || a.row.status !== 'active' || !a.row.publicKey) return sendJson(res, 200, { bound: false });
    }
    const refusal = proofRefusal(a, b, 'key:' + dev.id);
    if (refusal) return a.mode === 'D' ? sendJson(res, refusal.status === 401 ? 401 : 200, refusal.status === 401 ? refusal.body : { bound: false }) : respond(res, refusal);
    // Sync commit: owner re-read after the awaited hub work.
    const o = policy.owner();
    if (o.ownerSub !== a.owner.ownerSub || o.ownerEpoch !== a.owner.ownerEpoch) return respond(res, BUSY());
    if (!readable(true)) return sendJson(res, 500, { error: 'storage_failed' });
    if (!devices.includes(dev)) return sendJson(res, 401, { error: 'unauthorized' });
    if (dev.hubDeviceId === b.hubDeviceId && dev.ownerSub === o.ownerSub && Number(dev.ownerEpoch) === o.ownerEpoch) return sendJson(res, 200, { bound: true });
    if (dev.hubDeviceId && dev.hubDeviceId !== b.hubDeviceId && dev.ownerSub === o.ownerSub && Number(dev.ownerEpoch) === o.ownerEpoch) return sendJson(res, 409, { error: 'already_bound' });
    const others = devices.filter((d) => d !== dev && d.hubDeviceId === b.hubDeviceId);
    const next = devices.filter((d) => !others.includes(d)).map((d) => (d === dev ? { ...d, hubDeviceId: b.hubDeviceId, ownerSub: o.ownerSub, ownerEpoch: o.ownerEpoch } : d));
    try { save(next); } catch (e) { log.error(`pairing: could not write ${file}: ${e.message}`); return sendJson(res, 500, { error: 'storage_failed' }); }
    Object.assign(dev, { hubDeviceId: b.hubDeviceId, ownerSub: o.ownerSub, ownerEpoch: o.ownerEpoch });
    for (const x of others) devices.splice(devices.indexOf(x), 1);
    changed();
    return sendJson(res, 200, { bound: true });
  }

  const serverIdOrNull = () => { try { return serverId(); } catch (e) { if (e.code === 'SERVER_ID_UNREADABLE') return null; throw e; } };

  // ---- P48-S01 challenge proof ---------------------------------------------------------------------------
  // A phone that saw its Mac move asks a candidate host to prove it holds this device's key before it sends the
  // key there. Every refusal is the same 404, so the route says nothing about which device ids exist.
  // Own limiter bucket, never claim's: claim counts misses server-wide and tunnel traffic arrives from loopback, so a
  // shared bucket would let anyone lock real pairing out by spamming /prove.
  // INVARIANT (Host binding): the mac binds the Host header this Bridge received. That holds only while the hosted
  // tunnel's ingress never rewrites Host (hypermux-provision src/cloudflare.ts:27 buildIngress sets no
  // originRequest.httpHostHeader). A rewrite there would make every proof bind the origin host: re-check this route.
  const proveHits = new Map();            // source -> recent request timestamps
  let proveAll = [];                      // recent request timestamps, all sources
  const L = (k) => cfg.get('pairing', k);
  function proveSource(req) {
    const a = frontDoor.peerAddress(req) || '';
    const loopback = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
    const cf = req.headers['cf-connecting-ip'];
    return loopback && typeof cf === 'string' && cf ? 'cf:' + cf.trim().slice(0, 64) : 'peer:' + a;
  }
  // -> true when this request is over a limit. Counts every request.
  function proveLimited(src) {
    const t = now(), from = t - L('proveWindowMs');
    proveAll = proveAll.filter((x) => x > from);
    const mine = (proveHits.get(src) || []).filter((x) => x > from);
    proveHits.delete(src);                          // re-insert: Map order = least recently seen first
    if (mine.length) proveHits.set(src, mine);
    if (proveAll.length >= L('proveGlobalMax') || mine.length >= L('proveSourceMax')) return true;
    mine.push(t); proveAll.push(t);
    proveHits.set(src, mine);
    while (proveHits.size > L('proveSourcesTracked')) proveHits.delete(proveHits.keys().next().value);
    return false;
  }
  // Lowercased host, port stripped ("[::1]:80" -> "[::1]", "Mac.Example:443" -> "mac.example"); '' when not a host.
  function normHost(h) {
    const s = String(h || '').trim().toLowerCase();
    if (!s || s.length > 255 || /[\s/@?#]/.test(s)) return '';
    if (s.startsWith('[')) { const m = /^(\[[0-9a-f:.]+\])(:\d+)?$/.exec(s); return m ? m[1] : ''; }
    const m = /^([a-z0-9.-]+)(:\d+)?$/.exec(s);
    return m ? m[1] : '';
  }
  const NONCE_RE = /^[A-Za-z0-9_-]+$/;
  const DEVICE_ID_RE = /^[0-9a-f]{12}$/;
  function okNonce(n) {
    if (typeof n !== 'string' || !NONCE_RE.test(n)) return false;
    const raw = Buffer.from(n, 'base64url');
    return raw.length >= L('proveNonceMinBytes') && raw.length <= L('proveNonceMaxBytes') && raw.toString('base64url') === n;
  }
  function proveRoute(req, res) {
    if (proveLimited(proveSource(req))) return sendJson(res, 429, { error: 'rate_limited' });
    return readBody(req, (b) => {
      try {
        const NOT_FOUND = () => sendJson(res, 404, { error: 'not_found' });
        const keys = b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : null;
        if (!keys || keys.length !== 3 || !['deviceId', 'nonce', 'host'].every((k) => typeof b[k] === 'string')) return NOT_FOUND();
        const host = normHost(req.headers.host);
        const ok = DEVICE_ID_RE.test(b.deviceId) && okNonce(b.nonce) && !!host && normHost(b.host) === host;
        readable();
        const dev = ok ? devices.find((d) => d.id === b.deviceId) : null;
        // Same work either way: an unknown id is signed under a throwaway key, then refused.
        const key = dev ? dev.keyHash : crypto.randomBytes(32).toString('hex');
        const mac = crypto.createHmac('sha256', key).update(`${b.nonce}\n${host}`).digest('base64url');
        if (!dev) return NOT_FOUND();
        return sendJson(res, 200, { mac, serverId: serverIdOrNull() });
      } catch (e) {     // runs on a stream event, outside handle's try
        log.error(`pairing: prove failed: ${(e && e.stack) || e}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'pairing_error' });
      }
    }, L('proveBodyMax'));
  }

  function sendClaim(res, r) {
    if (r.error === 'rate_limited') return sendJson(res, 429, { error: r.error });
    if (r.error === 'code_expired') return sendJson(res, 410, { error: r.error });
    if (r.error === 'storage_failed') return sendJson(res, 500, { error: r.error });
    if (r.error) return sendJson(res, 404, { error: r.error });
    return sendJson(res, 200, { deviceKey: r.deviceKey, id: r.id, serverId: serverIdOrNull(), followToken: followToken(), ...directPart(), ...unlockPart(), ...machinePart() });
  }

  // p42: the stored record for a key id (download-ticket re-check), or null. Never a credential by itself.
  const byId = (id) => devices.find((d) => d.id === id) || null;

  // ---- RD2-d1 (p57 § 6.3.1): per-device Remote Desktop prefs on the device record. Absent = on for fitToDevice (HMX-216 RD-FIT); only an explicit false is off. ----
  // -> { fitToDevice } | null (no such device). Never an Assistant key.
  function screenPrefs(id) {
    const d = byId(id);
    return d && d.kind !== 'assistant' ? { fitToDevice: d.fitToDevice !== false } : null;
  }
  // -> 'ok' | 'not_found' | 'storage_failed'. Written only while devices.json reads (HMX21-03).
  function setScreenPrefs(id, { fitToDevice }) {
    if (!readable(true)) return 'storage_failed';
    const d = byId(id);
    if (!d || d.kind === 'assistant') return 'not_found';
    const was = d.fitToDevice;
    d.fitToDevice = fitToDevice === true;
    try { save(); } catch (e) { d.fitToDevice = was; log.error(`pairing: could not write ${file}: ${e.message}`); return 'storage_failed'; }
    return 'ok';
  }
  // Q5: the virtual display serial for this device: a stable u32 from the device id (first 4 bytes of
  // sha256(id), 0 -> 1), stored on the record at first fit so it never changes for that device.
  function fitSerial(id) {
    const d = byId(id);
    if (!d) return null;
    if (Number.isInteger(d.fitSerial) && d.fitSerial >= 1 && d.fitSerial <= 0xffffffff) return d.fitSerial;
    const s = serialFor(d.id);
    if (readable(true)) { d.fitSerial = s; saveQuietly(); }
    return s;
  }

  return { handle, start, claim, byId, verifyKey, mintAssistant, verifyAssistant, renewAssistant, retireAssistant, assistantAlive, presentedDevice, list, revoke, screenPrefs, setScreenPrefs, fitSerial, localOnly, file, idFile: serverIdFile, followFile, followToken, hello, get serverId() { return serverId(); } };
}

module.exports = { serialFor, writeAtomic, APP_SLUG, createPairing, localOnly, thisMacName, THIS_MAC_LABEL, DEFAULT_FILE, CODE_TTL_MS, LOCAL_PENDING_MAX, LOCAL_ATTEMPTS, LOCAL_WINDOW_MS, LOCAL_WAIT_MS,
  INVITE_STARTS, INVITE_WINDOW_MS, LIVE_CODES_MAX };
