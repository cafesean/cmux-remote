'use strict';
// p58 U6 unlock run, Bridge Node side (specs §§ 3, 6, 7, 8, 13.3, 13.4, 13.7b, 13.8, 13.9a, 13.18-F/G/I, cases.md).
// Node gates, accounts and relays. It never sees the password: the iPad's sealed envelope goes to the helper
// byte-identical inside an `unlock_open` frame (lib/unlock.js take()); the helper opens it, verifies it with
// OpenDirectory, checks the target before every key and answers one result. Nothing secret is logged or persisted:
// the attempts file holds timestamps, strike counts and deadlines only.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { LIMITS } = require('../config/limits');

const ATTEMPTS_FILE = 'unlock-attempts.json';
const SWITCH_FILE = 'unlock-switch.json';   // written by the Bridge app menu (Mac switch); absent = 'unset'
const SWITCH_STATES = new Set(['unset', 'on', 'off_by_owner']);
// The one result union (specs § 13.18-I + cases.md reasons): config/unlock-results.json, shared with the helper's
// UnlockResults.all (Swift test asserts equality). Anything a helper answers outside it becomes `unknown`.
const RESULTS = new Set(require('../config/unlock-results.json').results.map((r) => r.code));
// Helper answers that end an `unlock` op; anything else (or outside RESULTS) is `unknown`.
const HELPER_RESULTS = new Set(['ok', 'rejected', 'restricted', 'unknown', 'target_changed', 'cancelled', 'too_late',
  'wake_failed', 'field_not_ready', 'verify_unavailable', 'wrong_user', 'bad_chars', 'too_short',
  'helper_crashed', 'challenge_invalid', 'unsupported_mac_os', 'route_permission_missing', 'not_locked', 'busy',
  'bad_request', 'key_changed', 'helper_unavailable', 'bridge_too_old']);
// Helper answers that end a `setup_verify` op (§ 13.7a: `verified` carries the live layout for the enrolment).
const SETUP_RESULTS = new Set(['verified', 'rejected', 'restricted', 'unknown', 'verify_unavailable', 'bad_chars',
  'too_short', 'layout_unsupported', 'helper_crashed', 'challenge_invalid', 'unsupported_mac_os', 'busy',
  'bad_request', 'key_changed', 'helper_unavailable', 'bridge_too_old', 'cancelled']);
// Attempt charging (§§ 13.7b, 13.9a, 13.18-F; lead rulings U6e): an attempt is charged ONLY when the password reached
// OpenDirectory. REACHED_OD answers exist only after the verify call; `helper_crashed` is charged once the envelope
// was handed to the helper (fail safe: no free guesses, cases F21). Every other answer is charged only when the
// helper itself says the verify call was made (`verified: true`, set right before it in UnlockRunner.run); answers
// that by construction come before any verify (NEVER_OD), `field_not_ready` (ruling 6: nothing typed), a
// Bridge-side timeout with no helper word, and codes outside the union are refunded.
const REACHED_OD = new Set(['ok', 'verified', 'rejected', 'restricted', 'helper_crashed']);
const NEVER_OD = new Set(['busy', 'bad_request', 'key_changed', 'helper_unavailable', 'bridge_too_old', 'challenge_invalid',
  'unsupported_mac_os', 'route_permission_missing', 'verify_unavailable', 'bad_chars', 'too_short', 'not_locked',
  'field_not_ready']);
// AFTER_OD_ONLY_IF_SAID: target_changed, cancelled, too_late, wake_failed, wrong_user, unknown,
// layout_unsupported: charged iff the helper answered verified === true.
function charged(helperResult, hr) {
  if (REACHED_OD.has(helperResult)) return true;
  if (NEVER_OD.has(helperResult) || !RESULTS.has(helperResult)) return false;
  return !!(hr && hr.verified === true && !hr.timeout && !hr.bridgeSide);
}
// lib/unlock.js internal errors -> union codes (malformed/bad_op = F18, expired_or_used = F15).
const WIRE = { malformed: 'bad_request', bad_op: 'bad_request', expired_or_used: 'challenge_invalid' };
const wireCode = (e) => WIRE[e] || e;
// Layouts the password map supports (config/unlock-ascii.json `inputSources`); setup refuses any other.
const ASCII_LAYOUTS = new Set(require('../config/unlock-ascii.json').inputSources);

function readSwitch(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, SWITCH_FILE), 'utf8'));
    if (j && j.v === 1 && SWITCH_STATES.has(j.mac)) return j.mac;
  } catch { /* absent or unreadable: unset, which refuses unlock */ }
  return 'unset';
}

// Enrolment (written by setup_commit, § 13.18-D; no password, ids and version only). Absent = not enrolled.
const ENROL_FILE = 'unlock-enrolments.json';
function readEnrolment(stateDir, deviceId, machineId) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, ENROL_FILE), 'utf8'));
    if (!j || j.v !== 1 || !Array.isArray(j.items)) return null;
    const e = j.items.find((x) => x && x.deviceId === deviceId && x.machineId === machineId);
    // `layout` = input source id captured at setup (§ 13.2); a record without one is not usable (fail closed: re-setup).
    if (e && typeof e.accountId === 'string' && Number.isInteger(e.credentialVersion) && typeof e.layout === 'string' && e.layout) {
      return { accountId: e.accountId, credentialVersion: e.credentialVersion, layout: e.layout };
    }
  } catch { /* absent: not enrolled */ }
  return null;
}

function writeAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
// One record per (device, Mac); a new version replaces the old one (§ 13.18-D).
function writeEnrolment(stateDir, rec) {
  const file = path.join(stateDir, ENROL_FILE);
  let j = null;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* fresh */ }
  if (!j || j.v !== 1 || !Array.isArray(j.items)) j = { v: 1, items: [] };
  j.items = j.items.filter((x) => !(x && x.deviceId === rec.deviceId && x.machineId === rec.machineId));
  j.items.push(rec);
  writeAtomic(file, j);
}
// p58 U7 (specs § 6, § 13.10): drop enrolment records. match = { deviceId, machineId? }: a device revoking its own
// enrolment (unlock_revoke: that device + this Mac) or a device unpaired/revoked (every Mac). Returns how many went.
// The enrolment holds no password; the iPad credential and the Bridge keypair are separate and untouched here.
function removeEnrolments(stateDir, match) {
  if (!match || typeof match.deviceId !== 'string' || !match.deviceId) return 0;
  const file = path.join(stateDir, ENROL_FILE);
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 0; }   // absent: nothing enrolled
  if (!j || j.v !== 1 || !Array.isArray(j.items)) return 0;
  const hit = (x) => x && x.deviceId === match.deviceId && (match.machineId == null || x.machineId === match.machineId);
  const keep = j.items.filter((x) => !hit(x));
  const n = j.items.length - keep.length;
  if (n) writeAtomic(file, { ...j, items: keep });
  return n;
}
// p58 U10: how many usable enrolment records this state folder holds (ids only; health row "an enrolment exists").
function countEnrolments(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, ENROL_FILE), 'utf8'));
    if (!j || j.v !== 1 || !Array.isArray(j.items)) return 0;
    return j.items.filter((e) => e && typeof e.deviceId === 'string' && typeof e.accountId === 'string' &&
      Number.isInteger(e.credentialVersion) && typeof e.layout === 'string' && e.layout).length;
  } catch { return 0; }
}
// § 13.7a: a successful commit moves `unset` to `on` ("enabled by <device>"); never touches off_by_owner.
function writeSwitch(stateDir, state, enabledBy) {
  writeAtomic(path.join(stateDir, SWITCH_FILE), { v: 1, mac: state, enabledBy });
}

// Setup account (lead ruling U6e): the console user, read from the SCDynamicStore key State:/Users/ConsoleUser
// (what SCDynamicStoreCopyConsoleUser reads; via /usr/sbin/scutil, no argv secret). `loginwindow` or none = no user.
function parseConsoleUser(out) {
  const m = /^\s*Name\s*:\s*(\S+)\s*$/m.exec(String(out || ''));
  return m && m[1] !== 'loginwindow' ? m[1] : null;
}
function readConsoleUser(L, run) {
  const exec = run || ((cb) => require('child_process').execFile('/usr/sbin/scutil', [], { timeout: L.consoleUserReadMs },
    (err, out) => cb(err ? null : out)).stdin.end('show State:/Users/ConsoleUser\n'));
  return new Promise((res) => exec((out) => res(parseConsoleUser(out))));
}
// The Bridge's own answer for this Mac: { consoleUser, processUser }. Setup refuses unless they are the same user.
async function consoleProbe(L, run) {
  return { consoleUser: await readConsoleUser(L, run), processUser: require('os').userInfo().username };
}
function setupAccountFrom(p) {
  if (!p || typeof p.consoleUser !== 'string' || !p.consoleUser || p.consoleUser !== p.processUser) return { error: 'wrong_user' };
  return { account: p.consoleUser };
}
async function localSetupAccount(_o, L) { return setupAccountFrom(await consoleProbe(L)); }

// deps: { stateDir, unlock (lib/unlock.js createUnlock), helper: { open(frame) -> Promise<{result, verified}>,
//   cancel(opId) }, lockProbe({ fresh }) -> Promise<{locked}>, enrolment(deviceId, machineId) ->
//   { accountId, credentialVersion, layout } | null, readiness({ machineId }) -> Promise<{ ready, reason? }> (specs
//   § 13.18-L: helper present + compatible, route usable, unlock key loadable; absent = not ready),
//   setupAccount({ machineId }) -> Promise<{ account } | { error }> (the console user of that Mac, refused when the
//   Bridge process user differs: F17 `wrong_user`), keyId?() -> current unlock key id, macSwitch?() -> state,
//   onRemove?(rec), now?, setT?, clearT?, limits?, log? }
function createUnlockRun(deps) {
  const L = { ...LIMITS.unlock, ...(deps.limits || {}) };
  const now = deps.now || Date.now;
  const setT = deps.setT || setTimeout, clearT = deps.clearT || clearTimeout;
  const log = deps.log || ((m) => console.warn(m));
  // p58 U8: every unlock.* line goes through lib/unlock.js logEvent (fixed names, reason codes, counts only).
  const ev = (event, fields) => require('./unlock').logEvent(log, event, fields);
  const file = path.join(deps.stateDir, ATTEMPTS_FILE);
  const macSwitch = deps.macSwitch || (() => readSwitch(deps.stateDir));
  // Readiness (§ 13.18-L) replaces the old code switch: fail closed when nothing is wired or the probe throws.
  const readiness = async (machineId) => {
    if (typeof deps.readiness !== 'function') return { ready: false, reason: 'helper_unavailable' };
    try { const r = await deps.readiness({ machineId }); return unlockReadiness(r); }
    catch { return { ready: false, reason: 'helper_unavailable' }; }
  };
  const keyIdNow = deps.keyId || (() => { const r = require('./unlock').readPublicRecord(deps.stateDir); return r ? r.keyId : null; });
  const running = new Map();   // machineId -> { opId, sessionId, deviceId, cancelled }
  const results = new Map();   // opId -> final result (bounded; unlock_status reconcile, F27)
  const setups = new Map();    // setupTxId -> verified setup awaiting setup_commit (§ 13.18-D; memory only, bounded)
  const setupAccount = deps.setupAccount || ((o) => localSetupAccount(o, L));

  function load() {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && j.v === 1 && j.macs && typeof j.macs === 'object') return j; } catch { /* fresh */ }
    return { v: 1, macs: {} };
  }
  let db = load();
  const save = () => writeAtomic(file, db);
  const mac = (id) => (db.macs[id] ||= { tries: [], strikes: {}, restrictedUntilMs: 0 });

  function retryAfter(m, t) {
    m.tries = m.tries.filter((x) => x > t - L.rateWindowMs);
    let wait = 0;
    if (m.restrictedUntilMs > t) wait = m.restrictedUntilMs - t;
    if (m.tries.length >= L.rateMax) wait = Math.max(wait, m.tries[0] + L.rateWindowMs - t);
    return wait;
  }
  // Atomic in the single-threaded Bridge: check and push with no await between.
  function reserve(machineId) {
    const t = now(), m = mac(machineId);
    const wait = retryAfter(m, t);
    if (wait > 0) { save(); return { error: m.restrictedUntilMs > t ? 'restricted' : 'rate_limited', retryAfterMs: wait }; }
    m.tries.push(t); save();
    return { at: t };
  }
  function refund(machineId, at) {
    const m = mac(machineId); const i = m.tries.indexOf(at);
    if (i >= 0) { m.tries.splice(i, 1); save(); }
  }

  // p58 U7: the Mac switch moved to off_by_owner clears pending state (challenges, verified setups awaiting commit,
  // the in-flight op is cancelled). Seen by switchChanged() (server.js watches the switch file) and lazily by every
  // gate, so a missed watch event still clears before anything else happens. Enrolments stay (owner choice, § 6).
  let lastSwitch = null;
  function clearPending(match) {
    let setupsGone = 0, cancelled = 0;
    for (const [id, s] of setups) if (!match || (s.deviceId === match.deviceId && (match.machineId == null || s.machineId === match.machineId))) { setups.delete(id); setupsGone++; }
    for (const op of running.values()) {
      if (match && op.deviceId !== match.deviceId) continue;
      if (!op.cancelled) { op.cancelled = true; cancelled++; Promise.resolve(deps.helper.cancel && deps.helper.cancel(op.opId)).catch(() => {}); }
    }
    deps.unlock.dropAll();   // challenges carry no device filter worth keeping: one-time, 15 s, re-issued on begin
    return { setups: setupsGone, cancelled };
  }
  function switchChanged(state) {
    const now2 = state || macSwitch();
    const was = lastSwitch; lastSwitch = now2;
    if (now2 !== 'off_by_owner' || was === 'off_by_owner') return null;
    const r = clearPending(null);
    ev('unlock.switch off_by_owner cleared', { setups: r.setups, cancelled: r.cancelled });
    return r;
  }
  const sw = () => { const v = macSwitch(); if (v !== lastSwitch) switchChanged(v); return v; };

  // Shared gate (§ 13.3 unlock_* row). Order: enrolment, control, Mac switch. Readiness (async) is checked by the op.
  function gate(conn, machineId) {
    if (!conn || !conn.deviceId || !conn.sessionId) return { error: 'mismatch' };
    // The device credential is rebuilt on every call (revoke/downgrade/replaced key = mismatch from here on).
    if (typeof conn.credOk === 'function' && !conn.credOk()) return { error: 'mismatch' };
    const enr = deps.enrolment(conn.deviceId, machineId);
    if (!enr || typeof enr.layout !== 'string' || !enr.layout) return { error: 'not_enrolled' };
    if (!(conn.control && conn.control())) return { error: 'not_controller' };
    if (sw() !== 'on') return { error: 'unlock_off_on_mac' };
    return { enr };
  }

  // § 13.3 setup_* row: paired device, control, readiness (in the op), Mac switch not off_by_owner (no enrolment: setup
  // creates it). The attempt budget is taken in setup().
  function setupGate(conn) {
    if (!conn || !conn.deviceId || !conn.sessionId) return { error: 'mismatch' };
    if (typeof conn.credOk === 'function' && !conn.credOk()) return { error: 'mismatch' };
    if (!(conn.control && conn.control())) return { error: 'not_controller' };
    if (sw() === 'off_by_owner') return { error: 'unlock_off_on_mac' };
    return {};
  }

  // unlock_begin (§ 13.18-A): gate, then readiness (unsupported_mac_os etc. at begin), re-gate after the await.
  async function begin(msg, conn) {
    const setup = msg && msg.op === 'setup_verify';
    const gateNow = () => (setup ? setupGate(conn) : gate(conn, conn && conn.machineId));
    let g = gateNow();
    if (g.error) return refuse(msg, g.error);
    const rd = await readiness(conn.machineId);
    if (!rd.ready) return refuse(msg, rd.reason, osOf(rd));
    g = gateNow();
    if (g.error) return refuse(msg, g.error);
    // setup: the next version (v+1 replaces an active v, § 13.18-D); unlock: the enrolled one.
    let cv = g.enr ? g.enr.credentialVersion : 1;
    if (setup) { const cur = deps.enrolment(conn.deviceId, conn.machineId); cv = cur && Number.isInteger(cur.credentialVersion) ? cur.credentialVersion + 1 : 1; }
    const c = deps.unlock.begin({ op: setup ? 'setup_verify' : 'unlock', deviceId: conn.deviceId, sessionId: conn.sessionId,
      machineId: conn.machineId, credentialVersion: cv });
    if (c.error) return refuse(msg, wireCode(c.error));
    return { t: 'unlock_challenge', reqId: msg.reqId, ...c };
  }

  function refuse(msg, code, extra) {
    ev('unlock.refused', { reason: code });
    return { t: 'unlock_result', reqId: msg && msg.reqId, opId: msg && msg.opId, result: code, ...(extra || {}) };
  }
  // F27 (lead ruling U9b): a final result is kept per (machine, device, op) and answered only to the device that
  // started the op (identity from the connection, never the body); any other device gets the unknown-op answer.
  const resKey = (conn, opId) => (conn && conn.machineId) + '\u0000' + (conn && conn.deviceId) + '\u0000' + opId;
  function finish(conn, opId, r) {
    results.set(resKey(conn, opId), r);
    while (results.size > L.resultsMax) results.delete(results.keys().next().value);
    return r;
  }

  async function run(msg, conn) {
    const machineId = conn && conn.machineId;
    if (!msg || typeof msg.opId !== 'string' || msg.opId.length > L.opIdMaxChars || !Number.isInteger(msg.credentialVersion)) return refuse(msg, 'bad_request');
    const g = gate(conn, machineId);
    if (g.error) return refuse(msg, g.error);
    if (msg.credentialVersion !== g.enr.credentialVersion) return refuse(msg, 'mismatch');
    if (running.has(machineId)) return refuse(msg, 'busy');
    const rsv = reserve(machineId);
    if (rsv.error) return refuse(msg, rsv.error, { retryAfterMs: rsv.retryAfterMs });
    // p64: a fill challenge never runs as an unlock (separate challenge store in server.js too).
    const taken = msg.type === 'fill' ? { error: 'bad_request' } : deps.unlock.take(msg, conn);   // consume-before-await
    if (taken.error) { refund(machineId, rsv.at); return refuse(msg, wireCode(taken.error)); }
    const op = { opId: msg.opId, sessionId: conn.sessionId, deviceId: conn.deviceId, cancelled: false };
    running.set(machineId, op);
    ev('unlock.requested');
    const base = { t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, credentialVersion: msg.credentialVersion };
    try {
      let ls = null;
      try { ls = await deps.lockProbe({ fresh: true, machineId }); } catch { ls = null; }   // bypasses SCREEN_LOCK_CACHE_MS
      if (!ls || ls.locked !== true) { refund(machineId, rsv.at); return finish(conn, msg.opId, { ...base, result: 'not_locked' }); }
      const rd = await readiness(machineId);
      if (!rd.ready) { refund(machineId, rsv.at); return finish(conn, msg.opId, { ...base, result: rd.reason, ...osOf(rd) }); }
      // Re-check after the await: control, switches, cancel (§ 13.3 "after every await").
      const g2 = gate(conn, machineId);
      if (g2.error || op.cancelled) { refund(machineId, rsv.at); return finish(conn, msg.opId, { ...base, result: op.cancelled ? 'cancelled' : g2.error }); }
      let hr;
      let timer = null, watch = null;
      // While the helper works: a lost credential/control/switch cancels at the helper's next window (§ 13.18-G).
      watch = setInterval(() => {
        if (op.cancelled) return;
        // gate() may itself cancel this op (switch off: clearPending); cancel the helper once, never twice (F10).
        if (gate(conn, machineId).error && !op.cancelled) { op.cancelled = true; Promise.resolve(deps.helper.cancel && deps.helper.cancel(op.opId)).catch(() => {}); }
      }, L.watchMs || 500);
      if (watch.unref) watch.unref();
      try {
        hr = await Promise.race([
          Promise.resolve(deps.helper.open({ ...taken.forward, opId: msg.opId, accountId: g.enr.accountId, layout: g.enr.layout })),
          new Promise((res) => { timer = setT(() => res({ result: 'unknown', timeout: true }), L.helperResultMs); }),
        ]);
      } catch { hr = { result: 'helper_crashed', bridgeSide: true }; }   // handed off, no answer: charged (F21)
      finally { if (timer) clearT(timer); clearInterval(watch); }
      const result = hr && HELPER_RESULTS.has(hr.result) ? hr.result : 'unknown';
      return finish(conn, msg.opId, account(machineId, g.enr, rsv.at, result, charged(hr && hr.result, hr), base));
    } finally {
      if (running.get(machineId) === op) running.delete(machineId);
    }
  }

  // setup_verify (§§ 13.7a, 13.18-D/F/I): same order as run() minus enrolment/lock probe. The helper verifies with
  // OpenDirectory only (nothing typed) and answers `verified` + the live layout, or a refusal. Accounting: refunded
  // unless the password reached OpenDirectory; `rejected` is charged (no strike: nothing is saved yet); `restricted`
  // backs off like unlock; `verified` resets the strikes of that (account, version). Nothing durable until commit.
  async function setup(msg, conn) {
    const machineId = conn && conn.machineId;
    if (!msg || typeof msg.opId !== 'string' || msg.opId.length > L.opIdMaxChars || typeof msg.setupTxId !== 'string' ||
        !msg.setupTxId || msg.setupTxId.length > L.opIdMaxChars || !Number.isInteger(msg.credentialVersion)) return refuse(msg, 'bad_request');
    const g = setupGate(conn);
    if (g.error) return refuse(msg, g.error, { setupTxId: msg.setupTxId });
    if (running.has(machineId)) return refuse(msg, 'busy', { setupTxId: msg.setupTxId });
    const rsv = reserve(machineId);
    if (rsv.error) return refuse(msg, rsv.error, { setupTxId: msg.setupTxId, retryAfterMs: rsv.retryAfterMs });
    const taken = deps.unlock.take({ ...msg, type: 'setup_verify' }, conn);   // consume-before-await
    if (taken.error) { refund(machineId, rsv.at); return refuse(msg, wireCode(taken.error), { setupTxId: msg.setupTxId }); }
    const op = { opId: msg.opId, sessionId: conn.sessionId, deviceId: conn.deviceId, cancelled: false };
    running.set(machineId, op);
    const base = { t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, setupTxId: msg.setupTxId, credentialVersion: msg.credentialVersion };
    let timer = null;
    try {
      // Before the helper: readiness, then the account = that Mac's console user (F17 when the Bridge runs as another).
      const rd = await readiness(machineId);
      if (!rd.ready) { refund(machineId, rsv.at); ev('unlock.setup.fail', { reason: rd.reason }); return { ...base, result: rd.reason, ...osOf(rd) }; }
      let acct; try { acct = await setupAccount({ machineId }); } catch { acct = null; }
      if (!acct || typeof acct.account !== 'string' || !acct.account) {
        const why = acct && RESULTS.has(acct.error) ? acct.error : 'wrong_user';
        refund(machineId, rsv.at); ev('unlock.setup.fail', { reason: why }); return { ...base, result: why };
      }
      const accountId = acct.account;
      const g2 = setupGate(conn);   // § 13.3: re-check after every await
      if (g2.error || op.cancelled) { refund(machineId, rsv.at); return { ...base, result: op.cancelled ? 'cancelled' : g2.error }; }
      const keyId = keyIdNow();
      let hr;
      try {
        hr = await Promise.race([
          Promise.resolve(deps.helper.open({ ...taken.forward, opId: msg.opId, accountId })),
          new Promise((res) => { timer = setT(() => res({ result: 'unknown', timeout: true }), L.helperResultMs); }),
        ]);
      } catch { hr = { result: 'helper_crashed', bridgeSide: true }; }
      finally { if (timer) clearT(timer); }
      let result = hr && SETUP_RESULTS.has(hr.result) ? hr.result : 'unknown';
      // U3 (§ 13.7a): a setup is verified only when the helper also says its OpenDirectory call ran (verified: true,
      // set right before the call in verifyOnly). A bare `verified` is not proof the password matched the account:
      // unknown, refunded (OpenDirectory not reached), never held for setup_commit.
      const odSaid = !!(hr && hr.verified === true);
      if (result === 'verified' && !odSaid) result = 'unknown';
      const verified = hr && hr.result === 'verified' ? odSaid : charged(hr && hr.result, hr);
      // A `verified` without a layout the map supports cannot be enrolled (fail closed, § 13.2).
      if (result === 'verified' && !(typeof hr.layout === 'string' && ASCII_LAYOUTS.has(hr.layout))) result = 'layout_unsupported';
      const m = mac(machineId), key = accountId + '|' + msg.credentialVersion, out = { ...base, result };
      if (!verified) { refund(machineId, rsv.at); ev('unlock.setup.fail', { reason: result }); return out; }
      if (result === 'verified') {
        delete m.strikes[key]; save();
        setups.set(msg.setupTxId, { deviceId: conn.deviceId, sessionId: conn.sessionId, machineId, accountId,
          credentialVersion: msg.credentialVersion, layout: hr.layout, keyId, atMs: now() });
        while (setups.size > L.setupMax) setups.delete(setups.keys().next().value);
        ev('unlock.setup.verified');
        return out;
      }
      if (result === 'restricted') { m.restrictedUntilMs = now() + L.lockoutBackoffMs; out.retryAfterMs = L.lockoutBackoffMs; save(); }
      ev('unlock.setup.fail', { reason: result });
      return out;
    } finally {
      if (running.get(machineId) === op) running.delete(machineId);
    }
  }
  // The verified setup a later setup_commit may make durable (§ 13.18-D: 5 min, same device/session/version).
  function pendingSetup(setupTxId, conn) {
    const s = setups.get(setupTxId);
    if (!s || s.committed || now() - s.atMs > L.commitWaitMs || !conn || s.deviceId !== conn.deviceId || s.sessionId !== conn.sessionId) return null;
    return { ...s };
  }

  // setup_commit (§§ 13.7a, 13.18-D/I): makes a verified setup durable. Gate = § 13.3 setup row (no attempt: nothing
  // is submitted). Only the device + session that verified it, same version, within commitWaitMs; an unknown, late or
  // foreign id = `setup_unknown` (nothing said about whether it exists). Idempotent: a repeat of a committed id from
  // the same device + session answers the same ack. Writes {deviceId, machineId, accountId, layout,
  // credentialVersion, keyId, atMs} atomically (no password), resets that account's strikes, moves `unset` to `on`.
  async function commit(msg, conn) {
    const machineId = conn && conn.machineId;
    if (!msg || typeof msg.setupTxId !== 'string' || !msg.setupTxId || msg.setupTxId.length > L.opIdMaxChars || !Number.isInteger(msg.credentialVersion)) return refuse(msg, 'bad_request');
    const base = { t: 'unlock_result', reqId: msg.reqId, setupTxId: msg.setupTxId, credentialVersion: msg.credentialVersion };
    const g = setupGate(conn);
    if (g.error) { ev('unlock.commit.refused', { reason: g.error }); return { ...base, result: g.error }; }
    const s = setups.get(msg.setupTxId);
    const mine = s && s.deviceId === conn.deviceId && s.sessionId === conn.sessionId && s.machineId === machineId &&
      s.credentialVersion === msg.credentialVersion;
    if (mine && s.committed) return { ...base, result: 'committed' };
    if (!mine || now() - s.atMs > L.commitWaitMs) { ev('unlock.commit.refused', { reason: 'setup_unknown' }); return { ...base, result: 'setup_unknown' }; }
    const rd = await readiness(machineId);
    if (!rd.ready) { ev('unlock.commit.refused', { reason: rd.reason }); return { ...base, result: rd.reason, ...osOf(rd) }; }
    const g2 = setupGate(conn);   // re-check after the await
    if (g2.error) return { ...base, result: g2.error };
    if (s.committed) return { ...base, result: 'committed' };
    if (now() - s.atMs > L.commitWaitMs) return { ...base, result: 'setup_unknown' };
    const kid = keyIdNow();
    if (!kid || (s.keyId && kid !== s.keyId)) { ev('unlock.commit.refused', { reason: 'key_changed' }); return { ...base, result: 'key_changed' }; }
    writeEnrolment(deps.stateDir, { deviceId: s.deviceId, machineId, accountId: s.accountId, layout: s.layout,
      credentialVersion: s.credentialVersion, keyId: kid, atMs: now() });
    const m = mac(machineId);
    for (const k of Object.keys(m.strikes)) if (k.startsWith(s.accountId + '|')) delete m.strikes[k];
    save();
    if (macSwitch() === 'unset') writeSwitch(deps.stateDir, 'on', s.deviceId);
    s.committed = true;
    ev('unlock.setup.committed');
    return { ...base, result: 'committed' };
  }

  // § 13.18-F accounting after the helper answered.
  function account(machineId, enr, at, result, verified, base) {
    const m = mac(machineId), key = enr.accountId + '|' + enr.credentialVersion, out = { ...base, result };
    if (!verified) { refund(machineId, at); ev('unlock.fail', { reason: result }); return out; }
    if (result === 'ok') { m.tries = []; m.strikes = {}; m.restrictedUntilMs = 0; save(); ev('unlock.ok'); return out; }
    if (result === 'rejected') {
      m.strikes[key] = (m.strikes[key] || 0) + 1;
      if (m.strikes[key] >= L.rejectStrikes) { out.removed = true; delete m.strikes[key]; if (deps.onRemove) deps.onRemove({ machineId, ...enr }); }
      save();
    } else if (result === 'restricted') {
      m.restrictedUntilMs = now() + L.lockoutBackoffMs; out.retryAfterMs = L.lockoutBackoffMs; save();
    }
    ev('unlock.fail', { reason: result });
    return out;
  }

  function cancel(msg, conn) {
    const op = conn && running.get(conn.machineId);
    if (!op || op.opId !== (msg && msg.opId) || op.sessionId !== conn.sessionId) return { t: 'unlock_cancel', opId: msg && msg.opId, result: 'unknown_op' };
    op.cancelled = true;
    Promise.resolve(deps.helper.cancel && deps.helper.cancel(op.opId)).catch(() => {});
    return { t: 'unlock_cancel', opId: op.opId, result: 'cancelled' };   // too_late comes from the helper's own result
  }
  // Session gone, control lost, switch off, revoke: drop challenges and cancel the running op (§ 13.18-G).
  function endSession(sessionId) {
    deps.unlock.dropSession(sessionId);
    for (const op of running.values()) if (op.sessionId === sessionId && !op.cancelled) { op.cancelled = true; Promise.resolve(deps.helper.cancel && deps.helper.cancel(op.opId)).catch(() => {}); }
  }
  function revoke(deviceId) {
    deps.unlock.dropAll();
    for (const op of running.values()) if ((!deviceId || op.deviceId === deviceId) && !op.cancelled) { op.cancelled = true; Promise.resolve(deps.helper.cancel && deps.helper.cancel(op.opId)).catch(() => {}); }
  }
  // p58 U7 unlock_revoke (specs § 6 "Remove saved password", § 13.10): the device revokes ITS OWN enrolment on this
  // Mac. Identity from the authenticated connection only (never the body); no control or switch needed (removing is
  // always allowed). Removes the enrolment record (device + this Mac), clears that device's verified setups, cancels
  // its in-flight op. Idempotent: `revoked` with removed 0 when nothing was there. Never touches the keypair or the
  // attempt counter (a revoke must not reset the rate window).
  function revokeOwn(msg, conn) {
    const base = { t: 'unlock_result', reqId: msg && msg.reqId };
    if (!conn || !conn.deviceId || !conn.sessionId || !conn.machineId) return { ...base, result: 'mismatch' };
    if (typeof conn.credOk === 'function' && !conn.credOk()) return { ...base, result: 'mismatch' };
    return { ...base, result: 'revoked', ...forgetDevice(conn.deviceId, conn.machineId) };
  }
  // Device unpaired / revoked in lib/pairing.js (machineId null = every Mac), or unlock_revoke (this Mac).
  function forgetDevice(deviceId, machineId) {
    if (typeof deviceId !== 'string' || !deviceId) return { removed: 0, setups: 0, cancelled: 0 };
    const match = { deviceId, machineId: machineId == null ? null : machineId };
    let removed = 0;
    try { removed = typeof deps.removeEnrolments === 'function' ? deps.removeEnrolments(match) : removeEnrolments(deps.stateDir, match); }
    catch (e) { ev('unlock.revoke.write_failed', { errno: e && e.code }); }
    const r = clearPending(match);
    ev('unlock.revoke', { removed, setups: r.setups, cancelled: r.cancelled });
    return { removed, setups: r.setups, cancelled: r.cancelled };
  }

  function status(msg, conn) {
    const opId = msg && msg.opId;
    const unknown = { t: 'unlock_result', opId, result: 'unknown_op' };
    if (!conn || !conn.deviceId || typeof opId !== 'string') return unknown;
    const done = results.get(resKey(conn, opId));
    if (done) return done;
    const op = running.get(conn.machineId);
    return op && op.opId === opId && op.deviceId === conn.deviceId ? { t: 'unlock_result', opId, result: 'running' } : unknown;
  }

  return { begin, run, setup, commit, pendingSetup, cancel, endSession, revoke, revokeOwn, forgetDevice, switchChanged,
    pendingCounts: () => ({ setups: setups.size, running: running.size }), status, busy: (machineId) => running.has(machineId),
    attempts: (machineId) => { const m = db.macs[machineId]; return m ? { tries: m.tries.length, strikes: { ...m.strikes }, restrictedUntilMs: m.restrictedUntilMs } : null; },
    reload: () => { db = load(); } };
}

// /screen/info `unlock` capability (specs § 13.18-A, additive; old peers ignore it). macOS majors with a PASSING U1 row
// only (LIMITS.unlock.supportedMacOS); HPKE availability alone never enables it. darwinMajor = os.release() major
// (Darwin 25 = macOS 26, 24 = 15, 23 = 14).
function macOsMajor(darwinRelease) {
  const d = parseInt(String(darwinRelease || '').split('.')[0], 10);
  if (!(d >= 20)) return null;
  // Darwin 20-24 = macOS 11-15, Darwin 25 = macOS 26. From macOS 27 Darwin carries the macOS number (macOS 27.3 =
  // Darwin 27.3.0, read on a 27.3 guest and host, p58 u1-results-27.md). No release reports Darwin 26: fail closed.
  if (d <= 24) return d - 9;
  if (d === 25) return 26;
  return d >= 27 ? d : null;
}
// Readiness (§ 13.18-L): helper present, route usable (permission on a supportedMacOS major), key loadable. Reads a
// capability object ({ ready, reason? }); anything else = not ready (fail closed).
// An unsupported macOS also names its major (`macOS: 27`), so the app and the health row can say "not available on
// macOS 27 yet" instead of a generic not-ready. Only a major with a PASSING U1 row is ever ready (no version guessing).
function unlockReadiness(cap) {
  if (cap && cap.ready === true) return { ready: true };
  const reason = (cap && RESULTS.has(cap.reason) && cap.reason) || 'helper_unavailable';
  return { ready: false, reason, ...(reason === 'unsupported_mac_os' ? osOf(cap) : {}) };
}
function osOf(r) {
  return r && r.reason === 'unsupported_mac_os' && Number.isInteger(r.macOS) && r.macOS > 0 ? { macOS: r.macOS } : {};
}
function unlockCapability({ stateDir, darwinRelease, helperPresent, axTrusted, limits } = {}) {
  const L = { ...LIMITS.unlock, ...(limits || {}) };
  const pub = require('./unlock').readPublicRecord(stateDir);
  const major = macOsMajor(darwinRelease);
  let support = 'ok';
  if (!major || !(L.supportedMacOS || []).includes(major)) support = 'unsupported_mac_os';
  else if (!helperPresent || !pub) support = 'helper_unavailable';
  else if (axTrusted !== true) support = 'route_permission_missing';
  // One schema (lead Q4): `ready` + `reason` (the old `support` value) replace `support`.
  return { v: 1, ready: support === 'ok', ...(support === 'ok' ? {} : { reason: support }),
    ...(support === 'unsupported_mac_os' && major ? { macOS: major } : {}), macSwitch: readSwitch(stateDir), ...(pub ? { keyId: pub.keyId } : {}) };
}

module.exports = { createUnlockRun, readSwitch, readEnrolment, writeEnrolment, removeEnrolments, countEnrolments, unlockCapability, unlockReadiness, macOsMajor,
  wireCode, charged, parseConsoleUser, readConsoleUser, consoleProbe, setupAccountFrom, RESULTS, HELPER_RESULTS, SETUP_RESULTS,
  REACHED_OD, NEVER_OD, ATTEMPTS_FILE, SWITCH_FILE, ENROL_FILE };
