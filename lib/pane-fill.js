'use strict';
// p64 fill the saved Mac password into the Mac's own password prompt (specs §§ 2.2-2.8, Part 3, Part 5).
// Split like p58: the server (holds the device record and the state folder) gates, accounts and issues the one-time
// challenge; the Bridge checks the pane itself and hands the sealed envelope to a one-shot helper
// (\`hm-screen-stream --pane-fill\`, the frame on STDIN, argv holds nothing else). The helper opens it, verifies it with
// OpenDirectory, re-checks the pane and types it with tmux load-buffer from stdin + paste-buffer -d + one Enter.
// Node never holds the password. Nothing secret is logged: every fill.* line goes through logEvent below.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { LIMITS } = require('../config/limits');

// ---- prompt text (same rule as the app: cmux-remote-app src/workspace/secure-prompt.ts PASSWORD_PROMPT_RE) --------
const PROMPT_RE = /\b(password|passphrase|passcode|pin)\b[^\n]{0,40}:\s*$/i;
// The last non-blank line when it is a password prompt (trailing white space dropped), else null.
function promptLine(screen) {
  if (typeof screen !== 'string' || !screen) return null;
  const lines = screen.replace(/\s+$/, '').split('\n');
  const l = (lines[lines.length - 1] || '').replace(/\s+$/, '');
  return l && PROMPT_RE.test(l) ? l : null;
}
// test/fixtures/p64-prompt-hash.json pins this for the helper (Swift PaneFill) too.
function promptHash(line) { return crypto.createHash('sha256').update(String(line), 'utf8').digest('hex').slice(0, 16); }

// ---- terminal state, read by the terminal's own settings (nothing is sent to the pane) ---------------------------
// \`stty -a -f /dev/ttysN\` -> true (echo on), false (echo off), null (unreadable: fail closed).
function parseEcho(out) {
  const toks = String(out || '').split(/\s+/);
  if (toks.includes('-echo')) return false;
  if (toks.includes('echo')) return true;
  return null;
}
// \`ps -t ttysN -o pid=,pgid=,tpgid=,ucomm=\` -> the foreground group's program names ([] when none is known).
function parseForeground(out) {
  const rows = String(out || '').split('\n').map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 4 && /^\d+$/.test(r[0]));
  const fg = [];
  for (const [, pgid, tpgid, ...comm] of rows) if (Number(tpgid) > 0 && pgid === tpgid) fg.push(comm.join(' '));
  return fg;
}
const TTY_RE = /^\/dev\/ttys\d{1,4}$/;

// Bridge side (§ 2.3 points 1-3): fresh prompt, echo off, foreground program on the allow-list. Fails closed.
// deps: { resolve(paneId) -> Promise<{ kind:'tmux', tmuxBin, socket, pane } | { kind:'cmux' } | null>,
//         screen(t) -> Promise<string|null>, tty(t) -> Promise<string|null>, run(bin, args, ms) -> Promise<string|null>,
//         limits? }  -> { ok:true, target } | { result, why }   (why = internal word for tests and the trace, never shown)
async function checkPane(deps, paneId) {
  const L = { ...LIMITS.fill, ...(deps.limits || {}) };
  const no = (result, why) => ({ result, why });
  let t = null;
  try { t = await deps.resolve(paneId); } catch { t = null; }
  if (!t) return no('prompt_gone', 'no_pane');
  // Part 3: a backend with no argument-free route gets no offer. tmux: load-buffer from stdin; cmux: its socket.
  if (t.kind !== 'tmux' && !(t.kind === 'cmux' && typeof t.surface === 'string' && SURFACE_RE.test(t.surface))) return no('not_offered', 'backend');
  let screen = null, tty = null;
  try { [screen, tty] = await Promise.all([deps.screen(t), deps.tty(t)]); } catch { /* fail closed below */ }
  const line = promptLine(screen);
  if (!line) return no('prompt_gone', 'no_prompt');
  if (typeof tty !== 'string' || !TTY_RE.test(tty)) return no('not_offered', 'no_tty');
  const [stty, ps] = await Promise.all([
    deps.run('/bin/stty', ['-a', '-f', tty], L.checkMs).catch(() => null),
    deps.run('/bin/ps', ['-t', tty.slice(5), '-o', 'pid=,pgid=,tpgid=,ucomm='], L.checkMs).catch(() => null),
  ]);
  const echo = parseEcho(stty);
  if (echo !== false) return no('not_offered', echo === true ? 'echo_on' : 'echo_unknown');
  const fg = parseForeground(ps);
  if (!fg.length || !fg.every((c) => L.allowPrograms.includes(c))) return no('not_offered', 'foreground');
  if (t.kind === 'cmux') return { ok: true, target: { kind: 'cmux', surface: t.surface, tty, promptHash: promptHash(line) } };
  return { ok: true, target: { kind: 'tmux', tmuxBin: t.tmuxBin, socket: t.socket, pane: t.pane, tty, promptHash: promptHash(line) } };
}

// A plain cmux pane's terminal: cmux's own record (`cmux tree --all --json --id-format both`: each surface has `id`
// and `tty`, set when the pane's shell reports it). No record, an odd value or two surfaces with this id = null.
const SURFACE_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
function ttyFromTree(treeJson, surface) {
  if (typeof surface !== 'string' || !SURFACE_RE.test(surface)) return null;
  let data; try { data = typeof treeJson === 'string' ? JSON.parse(treeJson) : treeJson; } catch { return null; }
  const hits = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 8) return;
    if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
    if (o.id === surface && Object.prototype.hasOwnProperty.call(o, 'tty')) hits.push(o.tty);
    for (const k of Object.keys(o)) if (o[k] && typeof o[k] === 'object') walk(o[k], depth + 1);
  };
  walk(data, 0);
  if (hits.length !== 1 || typeof hits[0] !== 'string') return null;
  const m = /^(?:\/dev\/)?(ttys\d{1,4})$/.exec(hits[0]);
  return m ? '/dev/' + m[1] : null;
}

// The Bridge's reads of a tmux pane (no key, no text is ever sent here). run(bin, args, ms) -> stdout | null.
function defaultRun(bin, args, ms, maxBuffer) {
  return new Promise((resolve) => {
    const env = require('./secrets-stdin').childEnv({ LANG: 'en_US.UTF-8' });
    delete env.TMUX; delete env.TMUX_PANE;
    try {
      require('child_process').execFile(bin, args, { timeout: ms, maxBuffer: maxBuffer || LIMITS.fill.readMaxBytes, env }, (err, out) => resolve(err ? null : String(out || '')));
    } catch { resolve(null); }
  });
}
function tmuxPaneIo(o = {}) {
  const L = { ...LIMITS.fill, ...(o.limits || {}) };
  const run = o.run || defaultRun;
  return {
    run,
    screen: (t) => run(t.tmuxBin, ['-u', '-S', t.socket, 'capture-pane', '-p', '-J', '-t', t.pane], L.checkMs),
    tty: async (t) => { const s = await run(t.tmuxBin, ['-u', '-S', t.socket, 'display-message', '-p', '-t', t.pane, '#{pane_tty}'], L.checkMs); return s == null ? null : s.trim(); },
  };
}

// § 2.8 (PF5, Bridge side): a Remote Desktop password box. Only the system's authentication UI (never a web page or
// another app), never the lock screen (that is p58 unlock; PRD decision 4: no second path into it).
// ls = lib/mac-screen.js lockState { locked, secureInput, secureInputOwner }; focusSecure = /screen/info focusSecure.
function checkScreen(ls, focusSecure, limits) {
  const L = { ...LIMITS.fill, ...(limits || {}) };
  if (!ls || ls.locked !== false) return { result: 'not_offered', why: ls && ls.locked === true ? 'locked' : 'lock_unknown' };
  if (!focusSecure || !ls.secureInput) return { result: 'prompt_gone', why: 'no_secure_box' };
  if (!L.systemAuthOwners.includes(ls.secureInputOwner)) return { result: 'not_offered', why: 'owner' };
  return { ok: true, target: { kind: 'screen', secureInputOwner: ls.secureInputOwner } };
}

// ---- Mac switch (§ 2.5, PRD decision 5): own file, three states, DEFAULT OFF. Only the Bridge menu writes it
// (BridgeCore/FillSwitch.swift); there is no setup path that turns it on. Absent, unreadable or 'unset' = off. -------
const SWITCH_FILE = 'fill-switch.json';
const SWITCH_STATES = new Set(['unset', 'on', 'off_by_owner']);
function readFillSwitch(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, SWITCH_FILE), 'utf8'));
    if (j && j.v === 1 && SWITCH_STATES.has(j.mac)) return j.mac;
  } catch { /* absent or unreadable: unset = off */ }
  return 'unset';
}

// ---- result codes (Part 3, Bridge rows) and the scrubbed log ------------------------------------------------------
const RESULTS = new Set(['ok', 'rejected', 'restricted', 'prompt_gone', 'not_offered', 'not_controller', 'fill_off_on_mac',
  'bridge_too_old', 'helper_crashed', 'helper_unavailable', 'rate_limited', 'bad_chars', 'too_short', 'verify_unavailable',
  'wrong_user', 'target_changed', 'challenge_invalid', 'key_changed', 'bad_request', 'busy', 'mismatch', 'unknown',
  'unsupported_mac_os', 'route_permission_missing', 'not_enrolled']);
// Charged only once the password reached OpenDirectory (§ 2.6 = p58 § 13.9a/13.18-F): the helper says verified, or it
// crashed after the hand-off (fail safe: no free guesses).
const REACHED_OD = new Set(['ok', 'rejected', 'restricted', 'helper_crashed']);
const LOG_EVENTS = new Set(['fill.offered', 'fill.refused', 'fill.requested', 'fill.ok', 'fill.fail', 'fill.removed',
  'fill.switch off_by_owner cleared']);
// PF7: the ONE emitter of fill.* lines: fixed event, reason codes from RESULTS, a short why word, counts. Any other
// field is dropped, so no caller can put an envelope, nonce, screen text, pane id or password into a log line.
const WHY_RE = /^[a-z_]{1,24}$/;
function logEvent(log, event, fields = {}) {
  let line = LOG_EVENTS.has(event) ? event : 'fill.bad_event';
  for (const [k, v] of Object.entries(fields || {})) {
    if (k === 'reason') line += ' reason=' + (RESULTS.has(v) ? v : 'unknown');
    else if (k === 'why') line += ' why=' + (typeof v === 'string' && WHY_RE.test(v) ? v : 'other');
    else if (k === 'kind') line += ' kind=' + (v === 'tmux' || v === 'cmux' || v === 'screen' ? v : 'other');
    else if (k === 'charged') line += ' charged=' + (v === true ? 1 : 0);
  }
  log(line);
  return line;
}

function writeAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const ATTEMPTS_FILE = 'fill-attempts.json';

// ---- the op (server side) ----------------------------------------------------------------------------------------
// deps: { stateDir, unlock (lib/unlock.js createUnlock: its OWN instance, never the unlock run's), enrolment(deviceId,
//   machineId) -> { accountId, credentialVersion } | null (the p58 enrolment: the saved password is the p58 item),
//   readiness({ machineId }) -> Promise<{ ready, reason? }> (helper + unlock key, p58 § 13.18-L),
//   check({ machineId, paneId | screen }) -> Promise<{ ok, target } | { result, why }> (the Bridge's own read),
//   helper: { fill(frame) -> Promise<{ result, verified, returnPosted?, bridgeSide? }> }, onRemove?(rec),
//   macSwitch?() -> state, now?, limits?, log? }
function createPaneFill(deps) {
  const L = { ...LIMITS.fill, ...(deps.limits || {}) };
  const now = deps.now || Date.now;
  const log = deps.log || ((m) => console.warn(m));
  const ev = (event, fields) => logEvent(log, event, fields);
  const macSwitch = deps.macSwitch || (() => readFillSwitch(deps.stateDir));
  const file = path.join(deps.stateDir, ATTEMPTS_FILE);
  const running = new Map();   // machineId -> { opId, deviceId, sessionId }
  const results = new Map();   // machine\0device\0opId -> final answer (fill_status)

  function load() {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && j.v === 1 && j.macs && typeof j.macs === 'object') return j; } catch { /* fresh */ }
    return { v: 1, macs: {} };
  }
  let db = load();
  const save = () => writeAtomic(file, db);
  const mac = (id) => (db.macs[id] ||= { tries: [], strikes: {}, restrictedUntilMs: 0 });
  function reserve(machineId) {   // atomic in the single-threaded server: no await between check and push
    const t = now(), m = mac(machineId);
    m.tries = m.tries.filter((x) => x > t - L.rateWindowMs);
    let wait = m.restrictedUntilMs > t ? m.restrictedUntilMs - t : 0;
    if (m.tries.length >= L.rateMax) wait = Math.max(wait, m.tries[0] + L.rateWindowMs - t);
    if (wait > 0) { save(); return { error: m.restrictedUntilMs > t ? 'restricted' : 'rate_limited', retryAfterMs: wait }; }
    m.tries.push(t); save();
    return { at: t };
  }
  function refund(machineId, at) { const m = mac(machineId), i = m.tries.indexOf(at); if (i >= 0) { m.tries.splice(i, 1); save(); } }

  const targetOf = (msg) => (msg && msg.screen === true ? { screen: true } : { paneId: msg && msg.paneId });
  const badTarget = (msg) => !msg || (msg.screen !== true && (typeof msg.paneId !== 'string' || !msg.paneId || msg.paneId.length > L.paneIdMaxChars));

  // § 2.3 point 4 order: device credential, enrolment on THIS Mac (another Mac = not_offered), control, Mac switch.
  function gate(conn) {
    if (!conn || !conn.deviceId || !conn.sessionId || !conn.machineId) return { error: 'mismatch' };
    if (typeof conn.credOk === 'function' && !conn.credOk()) return { error: 'mismatch' };
    const enr = deps.enrolment(conn.deviceId, conn.machineId);
    if (!enr || typeof enr.accountId !== 'string' || !Number.isInteger(enr.credentialVersion)) return { error: 'not_offered', why: 'not_enrolled' };
    if (typeof conn.control === 'function' && !conn.control()) return { error: 'not_controller' };
    if (macSwitch() !== 'on') return { error: 'fill_off_on_mac' };
    return { enr };
  }
  const answer = (t, msg, result, extra) => ({ t, reqId: msg && msg.reqId, opId: msg && msg.opId, result, ...(extra || {}) });
  const refuse = (t, msg, result, why, extra) => { ev('fill.refused', { reason: result, why }); return answer(t, msg, result, extra); };
  const ready = async (machineId) => {
    if (typeof deps.readiness !== 'function') return { ready: false, reason: 'helper_unavailable' };
    try { const r = await deps.readiness({ machineId }); return r && r.ready === true ? { ready: true } : { ready: false, reason: (r && RESULTS.has(r.reason) && r.reason) || 'helper_unavailable' }; }
    catch { return { ready: false, reason: 'helper_unavailable' }; }
  };
  const check = async (conn, msg) => {
    try { const r = await deps.check({ machineId: conn.machineId, ...targetOf(msg) }); return r && (r.ok || RESULTS.has(r.result)) ? r : { result: 'not_offered', why: 'check_bad' }; }
    catch { return { result: 'not_offered', why: 'check_failed' }; }
  };

  // fill_begin {paneId | screen:true}: every gate, then the Bridge's own pane check, then a one-time challenge that
  // binds device, Mac, session, credential version, key id, the target and the prompt line hash.
  async function begin(msg, conn) {
    const T = 'fill_result';   // a refused begin ends the op: the app hears the result code, never a challenge
    if (badTarget(msg)) return refuse(T, msg, 'bad_request');
    let g = gate(conn);
    if (g.error) return refuse(T, msg, g.error, g.why);
    const rd = await ready(conn.machineId);
    if (!rd.ready) return refuse(T, msg, rd.reason);
    const c = await check(conn, msg);
    if (!c.ok) return refuse(T, msg, c.result, c.why);
    g = gate(conn);   // re-check after the awaits
    if (g.error) return refuse(T, msg, g.error, g.why);
    const bind = { ...targetOf(msg), ...(c.target.promptHash ? { promptHash: c.target.promptHash } : {}) };
    const ch = deps.unlock.begin({ op: 'fill', deviceId: conn.deviceId, sessionId: conn.sessionId, machineId: conn.machineId,
      credentialVersion: g.enr.credentialVersion, bind });
    if (ch.error) return refuse(T, msg, ch.error === 'expired_or_used' ? 'challenge_invalid' : (RESULTS.has(ch.error) ? ch.error : 'bad_request'));
    ev('fill.offered', { kind: c.target.kind });
    return { t: 'fill_challenge', reqId: msg.reqId, ...ch, ...(bind.promptHash ? { promptHash: bind.promptHash } : {}) };
  }

  const resKey = (conn, opId) => conn.machineId + '\u0000' + conn.deviceId + '\u0000' + opId;
  function finish(conn, opId, r) {
    results.set(resKey(conn, opId), r);
    while (results.size > L.resultsMax) results.delete(results.keys().next().value);
    return r;
  }

  // fill {opId, challengeId, envelope, credentialVersion, paneId | screen}: reserve, consume the challenge (before any
  // await), the target must be the bound one (a fill started for one terminal never completes in another, § 2.7),
  // re-check the pane, hand the envelope to the helper, account. Exactly one helper call; never a retry.
  async function run(msg, conn) {
    const T = 'fill_result';
    if (!msg || typeof msg.opId !== 'string' || !msg.opId || msg.opId.length > L.opIdMaxChars || !Number.isInteger(msg.credentialVersion) || badTarget(msg)) return refuse(T, msg, 'bad_request');
    const g = gate(conn);
    if (g.error) return refuse(T, msg, g.error, g.why);
    if (msg.credentialVersion !== g.enr.credentialVersion) return refuse(T, msg, 'mismatch');
    if (running.has(conn.machineId)) return refuse(T, msg, 'busy');
    const rsv = reserve(conn.machineId);
    if (rsv.error) return refuse(T, msg, rsv.error, null, { retryAfterMs: rsv.retryAfterMs });
    const taken = deps.unlock.take({ ...msg, type: 'fill' }, conn);   // consume-before-await
    if (taken.error) { refund(conn.machineId, rsv.at); return refuse(T, msg, taken.error === 'expired_or_used' ? 'challenge_invalid' : taken.error === 'malformed' ? 'bad_request' : taken.error); }
    const bind = taken.forward.bind || {};
    const want = targetOf(msg);
    if (bind.screen !== want.screen || bind.paneId !== want.paneId) { refund(conn.machineId, rsv.at); return refuse(T, msg, 'mismatch', 'other_target'); }
    const op = { opId: msg.opId, deviceId: conn.deviceId, sessionId: conn.sessionId };
    running.set(conn.machineId, op);
    ev('fill.requested');
    try {
      const c = await check(conn, msg);
      if (!c.ok) { refund(conn.machineId, rsv.at); return finish(conn, msg.opId, refuse(T, msg, c.result, c.why)); }
      if ((bind.promptHash || null) !== (c.target.promptHash || null)) { refund(conn.machineId, rsv.at); return finish(conn, msg.opId, refuse(T, msg, 'prompt_gone', 'prompt_changed')); }
      const frame = { v: 1, opId: msg.opId, ...taken.forward, bind: undefined, type: undefined, op: undefined, accountId: g.enr.accountId,
        allow: [...L.allowPrograms], resultWaitMs: L.resultWaitMs, pollMs: L.pollMs, target: c.target };
      let hr;
      // want = { paneId } | { screen }: where the Bridge re-checks before the helper runs.
      try { hr = await deps.helper.fill(frame, want); } catch { hr = { result: 'helper_crashed', bridgeSide: true }; }
      const result = hr && RESULTS.has(hr.result) ? hr.result : 'unknown';
      const verified = REACHED_OD.has(result) || !!(hr && hr.verified === true);
      return finish(conn, msg.opId, account(conn, g.enr, rsv.at, result, verified, answer(T, msg, result)));
    } finally {
      if (running.get(conn.machineId) === op) running.delete(conn.machineId);
    }
  }

  // § 2.6 accounting; Part 3 "rejected: strike, two remove it", "helper crashed: charged".
  function account(conn, enr, at, result, verified, out) {
    const machineId = conn.machineId, m = mac(machineId), key = enr.accountId + '|' + enr.credentialVersion;
    if (!verified) { refund(machineId, at); ev('fill.fail', { reason: result, charged: false }); return out; }
    if (result === 'ok') { m.strikes = {}; save(); ev('fill.ok'); return out; }
    if (result === 'rejected') {
      m.strikes[key] = (m.strikes[key] || 0) + 1;
      if (m.strikes[key] >= L.rejectStrikes) {
        delete m.strikes[key]; out.removed = true;
        if (deps.onRemove) { try { deps.onRemove({ machineId, deviceId: conn.deviceId, ...enr }); } catch { /* the answer still says removed */ } }
        ev('fill.removed');
      }
      save();
    } else if (result === 'restricted') {
      m.restrictedUntilMs = now() + L.lockoutBackoffMs; out.retryAfterMs = L.lockoutBackoffMs; save();
    }
    ev('fill.fail', { reason: result, charged: true });
    return out;
  }

  function status(msg, conn) {
    const opId = msg && msg.opId, unknown = { t: 'fill_result', reqId: msg && msg.reqId, opId, result: 'unknown_op' };
    if (!conn || !conn.deviceId || typeof opId !== 'string') return unknown;
    const done = results.get(resKey(conn, opId));
    if (done) return { ...done, reqId: msg.reqId };   // echo this request's reqId (the app matches replies by it)
    const op = running.get(conn.machineId);
    return op && op.opId === opId && op.deviceId === conn.deviceId ? { t: 'fill_result', reqId: msg.reqId, opId, result: 'running' } : unknown;
  }
  // The Mac switch went off: pending challenges go (the running helper call finishes; it re-checks the pane itself).
  let lastSwitch = null;
  function switchChanged() {
    const s = macSwitch(), was = lastSwitch; lastSwitch = s;
    if (s === 'on' || was === s) return null;
    deps.unlock.dropAll();
    ev('fill.switch off_by_owner cleared');
    return true;
  }
  function endSession(sessionId) { deps.unlock.dropSession(sessionId); }

  return { begin, run, status, switchChanged, endSession, busy: (id) => running.has(id),
    attempts: (id) => { const m = db.macs[id]; return m ? { tries: m.tries.length, strikes: { ...m.strikes }, restrictedUntilMs: m.restrictedUntilMs } : null; },
    reload: () => { db = load(); } };
}

// Capability next to p58's unlock (Part 5, additive; old peers ignore it; an app that finds none = bridge_too_old).
// unlockCap = lib/unlock-run.js unlockCapability(...): fill rides on the same helper, key and macOS rows.
function fillCapability({ stateDir, unlockCap } = {}) {
  const macSwitchState = readFillSwitch(stateDir);
  let reason = null;
  if (!unlockCap || unlockCap.ready !== true) reason = (unlockCap && unlockCap.reason) || 'helper_unavailable';
  else if (macSwitchState !== 'on') reason = 'fill_off_on_mac';
  return { v: 1, ready: !reason, ...(reason ? { reason } : {}), macSwitch: macSwitchState };
}

// ---- the one-shot helper (Bridge side): argv \`--pane-fill\` only, the frame on stdin, one JSON line back ---------
// deps: { bin, spawn?, limits? } -> fill(frame) -> Promise<{ result, verified, returnPosted }>; never rejects.
function createFillHelper(deps) {
  const L = { ...LIMITS.fill, ...(deps.limits || {}) };
  const spawn = deps.spawn || require('child_process').spawn;
  return {
    fill(frame) {
      return new Promise((resolve) => {
        const line = JSON.stringify(frame) + '\n';
        if (Buffer.byteLength(line) > L.helperFrameMaxBytes) return resolve({ result: 'bad_request', verified: false, bridgeSide: true });
        if (!deps.bin) return resolve({ result: 'helper_unavailable', verified: false, bridgeSide: true });
        let out = '', done = false, child;
        const end = (r) => { if (done) return; done = true; clearTimeout(t); resolve(r); };
        try {
          child = spawn(deps.bin, ['--pane-fill'], { stdio: ['pipe', 'pipe', 'ignore'], env: require('./secrets-stdin').childEnv({}) });
        } catch { return resolve({ result: 'helper_unavailable', verified: false, bridgeSide: true }); }
        // Handed over from here: a death without an answer is charged (helper_crashed).
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } end({ result: 'unknown', verified: false, timeout: true }); }, L.helperResultMs);
        if (t.unref) t.unref();
        child.on('error', () => end({ result: 'helper_unavailable', verified: false, bridgeSide: true }));
        child.stdout.on('data', (d) => { out += d; if (out.length > L.helperFrameMaxBytes) { try { child.kill('SIGKILL'); } catch { /* gone */ } } });
        child.on('close', () => {
          let j = null;
          try { j = JSON.parse(out.trim().split('\n').pop()); } catch { /* no answer */ }
          if (!j || typeof j.result !== 'string') return end({ result: 'helper_crashed', verified: false, bridgeSide: true });
          end({ result: RESULTS.has(j.result) ? j.result : 'unknown', verified: j.verified === true, returnPosted: j.returnPosted === true });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(line);
      });
    },
  };
}

module.exports = { ttyFromTree, SURFACE_RE, tmuxPaneIo, defaultRun, PROMPT_RE, promptLine, promptHash, parseEcho, parseForeground, checkPane, checkScreen, readFillSwitch,
  fillCapability, createPaneFill, createFillHelper, logEvent, RESULTS, LOG_EVENTS, SWITCH_FILE, ATTEMPTS_FILE };
