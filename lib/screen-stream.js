'use strict';
// Video Remote Desktop, bridge side: owns the hm-screen-stream helper (one per display), turns its
// framed stdout into the chunked body of GET /cmux/screen/video, forwards POST /cmux/screen/video/in
// batches, and is the ONLY release owner for buttons/modifiers the forwarded input may have left down.
//
// Helper wire: stdin JSON lines (start|rate|grant|keyframe|time|input|release|stop); stdout = outer
// u32 BE length L + one packet (42-byte header). Type 5 packets are meta (UTF-8 JSON payload).
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const cfg = require('../config/limits');

const HEADER = 42;
const MAX_PACKET = 4 * 1024 * 1024;
const STOP_AFTER_MS = 10000;              // helper kept this long after the last viewer leaves
const RESTART_BACKOFF_MS = cfg.LIMITS.screenStream.restartBackoffMs;
const RELEASE_RETRY_MS = 1000;            // JXA fallback release retried while AX is denied
const FOCUS_POLL_MS = 500;                // focusSecure poll while a control viewer exists
// HMX-216 RD-LOCKVIDEO: the lock-state poll runs while ANY video viewer is attached (not only with control open), at
// the focus poll's period. The probe itself is cached SCREEN_LOCK_CACHE_MS (mac-screen), so this is one JXA run per s.
const LOCK_POLL_MS = FOCUS_POLL_MS;
const T_META = 5;
const OPS = new Set(['grant', 'keyframe', 'rate', 'time', 'release']);
// HMX-216 RD-AUTO-KEYS: a tap / mouse-up re-probes the focus this long after it was forwarded (the click has landed and the
// AX focus moved) and says it again even when nothing changed, so the phone sees "a text field has focus" after every tap.
const TAP_FOCUS_REPROBE_MS = 250;
const LIMITS = { HEADER, MAX_PACKET, STOP_AFTER_MS, RESTART_BACKOFF_MS, RELEASE_RETRY_MS, FOCUS_POLL_MS, LOCK_POLL_MS, TAP_FOCUS_REPROBE_MS };

function parseHeader(b) {
  return { type: b[0], flags: b[1], gen: b.readUInt32BE(2), seq: b.readUInt32BE(6), captureTs: b.readBigUInt64BE(10),
    encodeDoneTs: b.readBigUInt64BE(18), postedInput: b.readUInt32BE(26), rev: b.readUInt32BE(30), grantId: b.readUInt32BE(34),
    length: b.readUInt32BE(38) };
}

function encodePacket(h, payload) {
  const p = Buffer.from(payload || []);
  const b = Buffer.alloc(HEADER + p.length);
  b[0] = h.type; b[1] = h.flags || 0;
  b.writeUInt32BE(h.gen >>> 0, 2); b.writeUInt32BE((h.seq || 0) >>> 0, 6);
  b.writeBigUInt64BE(BigInt(h.captureTs || 0), 10); b.writeBigUInt64BE(BigInt(h.encodeDoneTs || 0), 18);
  b.writeUInt32BE((h.postedInput || 0) >>> 0, 26); b.writeUInt32BE((h.rev || 0) >>> 0, 30);
  b.writeUInt32BE((h.grantId || 0) >>> 0, 34); b.writeUInt32BE(p.length, 38);
  p.copy(b, HEADER);
  return b;
}
const frame = (packet) => { const l = Buffer.alloc(4); l.writeUInt32BE(packet.length, 0); return Buffer.concat([l, packet]); };

// Outer-length deframer. L < 42, L > 4 MiB or payloadLength != L - 42 -> onError (caller restarts the stream).
function createDeframer({ onPacket, onError, max = MAX_PACKET }) {
  let chunks = [], have = 0, dead = false;
  function take(n) {
    const out = Buffer.allocUnsafe(n); let o = 0;
    while (o < n) {
      const c = chunks[0], k = Math.min(c.length, n - o);
      c.copy(out, o, 0, k); o += k;
      if (k === c.length) chunks.shift(); else chunks[0] = c.subarray(k);
    }
    have -= n; return out;
  }
  function peek32() {   // read the outer length without consuming it
    const h = Buffer.allocUnsafe(4); let o = 0;
    for (const c of chunks) { const k = Math.min(c.length, 4 - o); c.copy(h, o, 0, k); o += k; if (o === 4) break; }
    return h.readUInt32BE(0);
  }
  return {
    push(buf) {
      if (dead || !buf || !buf.length) return;
      chunks.push(Buffer.from(buf)); have += buf.length;
      if (chunks.length > 64) chunks = [Buffer.concat(chunks)];
      while (have >= 4) {
        const L = peek32();
        if (L < HEADER || L > max) { dead = true; chunks = []; have = 0; return onError(new Error('bad_frame_length ' + L)); }
        if (have < 4 + L) return;
        take(4);
        const p = take(L);
        if (p.readUInt32BE(38) !== L - HEADER) { dead = true; chunks = []; have = 0; return onError(new Error('length_mismatch')); }
        onPacket(p, parseHeader(p));
      }
    },
    get dead() { return dead; },
  };
}

// RD2-h: helper stderr -> log, ONLY whole lines that start with `rd2 ` or `rd2-` (FitDriver's fit start / refused /
// restore lines: display ids, point sizes, fixed reason words). Every other stderr byte stays dropped. Line-buffered
// across chunks; a partial line longer than PROOF_LINE_MAX is discarded up to its newline (bounded memory).
const PROOF_LINE_MAX = 1024;
const isProofLine = (s) => s.startsWith('rd2 ') || s.startsWith('rd2-');
function createProofLines(log, onProof) {
  let buf = '', skipping = false;
  return (d) => {
    let s = String(d);
    while (s.length) {
      const i = s.indexOf('\n');
      if (i < 0) {
        if (!skipping) { buf += s; if (buf.length > PROOF_LINE_MAX) { buf = ''; skipping = true; } }
        return;
      }
      const line = skipping ? null : (buf + s.slice(0, i)).replace(/\r$/, '');
      buf = ''; skipping = false; s = s.slice(i + 1);
      if (line != null && line.length <= PROOF_LINE_MAX && isProofLine(line)) { log(line); if (onProof) onProof(line); }
    }
  };
}

// Helper binary lookup. Compiled runtime: SCREEN_STREAM_BIN, else dirname(execPath)/hm-screen-stream, never the toolchain.
// Dev (node running the repo): swift build from the repo found via __dirname (never cwd).
function helperLookup(o = {}) {
  const env = o.env || process.env;
  const exists = o.exists || ((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
  const compiled = o.compiled != null ? o.compiled : !/(^|\/)node$/.test(o.execPath || process.execPath);
  const execPath = o.execPath || process.execPath;
  if (env.SCREEN_STREAM_BIN) return exists(env.SCREEN_STREAM_BIN) ? { bin: env.SCREEN_STREAM_BIN } : { error: 'helper_missing' };
  if (compiled) {
    const p = path.join(path.dirname(execPath), 'hm-screen-stream');
    return exists(p) ? { bin: p } : { error: 'helper_missing' };
  }
  const run = o.run || ((cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const pkg = path.join(o.repoRoot || path.join(__dirname, '..'), 'native', 'hyprmux-bridge');
  const base = ['build', '-c', 'debug', '--package-path', pkg, '--product', 'hm-screen-stream'];
  try {
    run('swift', base);
    const dir = String(run('swift', [...base, '--show-bin-path'])).trim();
    const p = path.join(dir, 'hm-screen-stream');
    return exists(p) ? { bin: p } : { error: 'helper_missing' };
  } catch (_) { return { error: 'helper_missing' }; }
}

// Consecutive move/drag items of one type (same gen/epoch) collapse to the last, as the helper's Coalesce.moves.
// -> { items: kept, in order; dropped: the superseded ones }.
function coalesceMoves(list) {
  const items = [], dropped = [];
  const mt = (it) => (it && it.t === 'mouse' ? (it.type || it.kind) : null);
  const isMove = (it) => mt(it) === 'move' || mt(it) === 'drag';
  for (const it of list) {
    const last = items[items.length - 1];
    if (isMove(it) && last && isMove(last) && mt(last) === mt(it) && last.gen === it.gen && last.epoch === it.epoch) {
      dropped.push(last); items[items.length - 1] = it;
    } else items.push(it);
  }
  return { items, dropped };
}

// Conservative possiblyHeld: parts enter on forward, leave only on the helper's posted for the up (or a
// confirmed release). Each down is a press (id = its seq); an up retires the oldest open press of that button.
function createHeld() {
  const presses = new Map();     // part -> [pressSeq, ...] open presses
  const pendingUp = new Map();   // up seq -> [{part, press}]
  const add = (part, seq) => { if (!presses.has(part)) presses.set(part, []); presses.get(part).push(seq); };
  const claim = (part) => { const l = presses.get(part) || []; const taken = new Set([].concat(...[...pendingUp.values()].map((v) => v.filter((x) => x.part === part).map((x) => x.press)))); return l.find((s) => !taken.has(s)); };
  function forward(it) {
    if (!it || typeof it.seq !== 'number') return;
    const parts = [];
    const kind = it.t === 'mouse' ? (it.type || it.kind) : null;   // the app wire says type; older callers kind
    if (kind === 'down') add(it.button === 'right' ? 'right' : 'left', it.seq);
    else if (kind === 'up') {
      const part = it.button === 'right' ? 'right' : 'left';
      const press = claim(part);
      if (press != null) parts.push({ part, press });
    } else if (it.t === 'tap') { add(it.button === 'right' ? 'right' : 'left', it.seq); parts.push({ part: it.button === 'right' ? 'right' : 'left', press: it.seq }); }
    else if (it.t === 'key') {
      for (const m of [...(Array.isArray(it.mods) ? it.mods : []), 'key:' + it.key]) { add(m, it.seq); parts.push({ part: m, press: it.seq }); }
    }
    if (parts.length) pendingUp.set(it.seq, parts);
  }
  function posted(seq) {
    const parts = pendingUp.get(seq);
    if (!parts) return;
    pendingUp.delete(seq);
    for (const { part, press } of parts) {
      const l = presses.get(part) || []; const i = l.indexOf(press);
      if (i >= 0) l.splice(i, 1);
      if (!l.length) presses.delete(part);
    }
  }
  function clear() { presses.clear(); pendingUp.clear(); }
  return { forward, posted, clear, empty: () => presses.size === 0, parts: () => [...presses.keys()] };
}

function createScreenStream(o = {}) {
  const env = o.env || process.env;
  const log = o.log || ((m) => console.error(m));
  const spawnFn = o.spawn || spawn;
  const lookup = o.lookup || (() => helperLookup({ env }));
  const jxaRelease = o.jxaRelease || (async () => 'noax');   // -> 'ok' | 'noax' | other failure
  const focusProbe = o.focusSecure || (async () => null);
  const editableProbe = o.focusEditable || null;   // HMX-216 RD-AUTO-KEYS: absent -> the focus meta stays focusSecure-only
  const lockProbe = o.lockState || (async () => null);
  const lockStale = o.lockStale || (() => {});   // HMX-216 p58: mac-screen lockStale (drop lock answers read before an unlock)
  const lockWake = o.lockWake || (async () => ({ wake: false }));   // RD-LOCKWAKE: mac-screen lockWake (shared with the JPEG route)
  const isTyping = (it) => it.t === 'key' || it.t === 'type';   // p43 locked-state -> { locked, secureInputOwner } | null
  const jpegIdle = o.jpegIdle || (async () => true);          // resolves once osaTail settled + no JPEG hold
  const stopAfter = o.stopAfterMs != null ? o.stopAfterMs : STOP_AFTER_MS;
  const backoff = o.backoffMs || RESTART_BACKOFF_MS;
  const retryMs = o.releaseRetryMs != null ? o.releaseRetryMs : RELEASE_RETRY_MS;
  const pollMs = o.focusPollMs != null ? o.focusPollMs : FOCUS_POLL_MS;
  const lockPollMs = o.lockPollMs != null ? o.lockPollMs : o.focusPollMs != null ? o.focusPollMs : LOCK_POLL_MS;
  const flags = o.flags || { view: false, control: false };
  const captureBlocked = o.captureBlocked || (() => false);
  const now = o.now || Date.now;
  const logEvery = o.refusalLogEveryMs != null ? o.refusalLogEveryMs : cfg.get('screenInput', 'refusalLogEveryMs');
  const stuckMs = o.heldStuckMs != null ? o.heldStuckMs : cfg.get('screenInput', 'heldStuckMs');
  const okEvery = o.okLogEveryMs != null ? o.okLogEveryMs : cfg.get('screenInput', 'okLogEveryMs');

  const helpers = new Map();   // displayId -> helper state
  const held = createHeld();
  let releaseChain = Promise.resolve();
  let releasePending = false, retryTimer = null;
  let videoControl = null;     // { displayId, gen, epoch, open } while a video viewer with control exists
  let lastFocus = null, focusTimer = null, lastLock = null, lockTimer = null;

  // ---- HMX25-04: input refusal + stuck-press evidence (rate limited: one line per reason per viewer per logEvery) ----
  const logged = new Map();   // reason|viewer -> last log ms
  let lastUp = null, stuckTimer = null;   // { seq, at } of the last forwarded up/tap/key
  const viewerCount = () => { let n = 0; for (const h of helpers.values()) n += h.viewers.size; return n; };
  function controlState(gen) {
    const vc = videoControl;
    if (!vc) return 'none';
    if (gen != null && gen !== vc.gen) return 'retired';
    return vc.open ? 'open' : 'pending';
  }
  function limited(key) {
    const t = now(), last = logged.get(key);
    if (last != null && t - last < logEvery) return false;
    logged.set(key, t);
    if (logged.size > 256) logged.delete(logged.keys().next().value);
    return true;
  }
  function refused(reason, gen, epoch, viewer) {
    if (!limited(reason + '|' + viewer)) return;
    log('screen-input: refused reason=' + reason + ' gen=' + (gen == null ? '-' : gen) + ' epoch=' + (epoch == null ? '-' : epoch) +
      ' held=' + (held.parts().join(',') || '-') + ' control=' + controlState(gen) + ' viewers=' + viewerCount() +
      (videoControl ? ' controlGen=' + videoControl.gen + ' controlEpoch=' + videoControl.epoch : ''));
  }
  // Logs the refusal under its own reason; the HTTP answer is unchanged.
  const refuse = (r, b, status, body) => { refused(r || body.reason || body.error, b.gen, b.epoch, 'gen' + b.gen); return { status, body }; };
  function noteUpForwarded(seq) {
    lastUp = { seq, at: now() };
    if (stuckTimer) return;
    stuckTimer = setTimeout(checkStuck, stuckMs);
    if (stuckTimer.unref) stuckTimer.unref();
  }
  function checkStuck() {
    stuckTimer = null;
    if (!lastUp || held.empty()) return;
    const age = now() - lastUp.at;
    if (age < stuckMs) { stuckTimer = setTimeout(checkStuck, stuckMs - age); if (stuckTimer.unref) stuckTimer.unref(); return; }
    if (limited('held_stuck|all')) {
      log('screen-input: held_stuck parts=' + held.parts().join(',') + ' lastUpSeq=' + lastUp.seq + ' ageMs=' + age +
        ' control=' + controlState(null) + ' releasePending=' + releasePending + ' viewers=' + viewerCount());
    }
    stuckTimer = setTimeout(checkStuck, stuckMs); if (stuckTimer.unref) stuckTimer.unref();   // keep watching while it stays stuck
  }

  // ---- HMX k295: positive input evidence. One line per burst of forwarded items, at most one per okEvery:
  // `screen-input: ok kind=<last kind> n=<items since the last line> seq=<last seq> kinds=<kind:count,...>
  // posted=<last seq the helper posted> gen= epoch=`. Kinds and counts only: no coordinates, no key or typed text.
  const ok = { n: 0, kinds: new Map(), kind: null, seq: 0, gen: 0, epoch: 0, posted: 0, at: null, timer: null };
  const kindOf = (it) => (it.t === 'mouse' ? String(it.type || it.kind) : it.t);
  function flushOk() {
    if (ok.timer) { clearTimeout(ok.timer); ok.timer = null; }
    if (!ok.n) return;
    ok.at = now();
    log('screen-input: ok kind=' + ok.kind + ' n=' + ok.n + ' seq=' + ok.seq + ' kinds=' + [...ok.kinds].map(([k, c]) => k + ':' + c).join(',') +
      ' posted=' + ok.posted + ' gen=' + ok.gen + ' epoch=' + ok.epoch);
    ok.n = 0; ok.kinds.clear();
  }
  function noteOk(items, gen, epoch) {
    for (const it of items) { const k = kindOf(it); ok.kinds.set(k, (ok.kinds.get(k) || 0) + 1); ok.kind = k; ok.seq = it.seq; ok.n++; }
    ok.gen = gen; ok.epoch = epoch;
    const wait = ok.at == null ? 0 : okEvery - (now() - ok.at);
    if (wait <= 0 && !ok.timer) {
      // the first burst after a quiet second: let the helper's posted for it land, so the line can say posted=
      ok.timer = setTimeout(flushOk, Math.min(okEvery, 100)); if (ok.timer.unref) ok.timer.unref();
    } else if (!ok.timer) { ok.timer = setTimeout(flushOk, wait); if (ok.timer.unref) ok.timer.unref(); }
  }

  // RD2-g: while a helper runs a fit, the fitted (virtual) display is main, so a reopen that resolves "display 1"
  // names the virtual display's id. That id is an alias of the helper that owns the fit: a second helper keyed on it
  // would try to make a second virtual display (refused: createRefused) and end up capturing the wrong screen.
  function fitOwnerOf(displayId) {
    for (const x of helpers.values()) if (x.proc && x.fitRun && x.fitDisplayId === displayId && x.displayId !== displayId) return x;
    return null;
  }
  function byDisplay(displayId) { return helpers.get(displayId) || fitOwnerOf(displayId) || null; }
  function helperFor(displayId) {
    let h = helpers.get(displayId);
    if (h) return h;
    const owner = fitOwnerOf(displayId);
    if (owner) { log('screen-stream: display ' + displayId + ' is the fitted display of helper ' + owner.displayId + ', attaching there'); return owner; }
    h = { displayId, proc: null, viewers: new Set(), stopTimer: null, restarts: 0, gen: 0, epoch: 0, acceptedEpoch: 0, posted: 0, released: new Map(), dead: false };
    helpers.set(displayId, h);
    return h;
  }
  function send(h, op) { if (h.proc && h.proc.stdin && !h.proc.stdin.destroyed) h.proc.stdin.write(JSON.stringify(op) + '\n'); }
  function broadcast(h, packet) { for (const v of h.viewers) v.write(packet); }
  function emitMeta(h, obj) {
    const p = encodePacket({ type: T_META, gen: h.gen }, Buffer.from(JSON.stringify(obj)));
    broadcast(h, frame(p));
  }

  // RD2-Q2 (lead ruling, HMX-216): the sizes of the helper's last own `started`, kept ONLY while the helper runs a fit,
  // so a viewer that attaches to the running helper (no new start op, so no new helper started) gets the virtual
  // display too. Fit off: nothing cached, and the Bridge's started stays today's bytes.
  const FIT_KEYS = ['nativeW', 'nativeH', 'ptsW', 'ptsH', 'originX', 'originY', 'scale'];
  function noteStart(h, opts) { h.fitRun = !!(opts && opts.fit); h.fitStarted = null; if (!h.fitRun) h.fitDisplayId = null; }
  function noteStarted(h, m) {
    if (!h.fitRun) { h.fitStarted = null; h.fitDisplayId = null; return; }
    if (Number.isInteger(m.displayId) && m.displayId > 0) h.fitDisplayId = m.displayId;
    const ok = (v) => typeof v === 'number' && Number.isFinite(v);
    if (!['nativeW', 'nativeH', 'ptsW', 'ptsH'].every((k) => ok(m[k]) && m[k] > 0)) return;
    const c = {}; for (const k of FIT_KEYS) if (ok(m[k])) c[k] = m[k];
    h.fitStarted = c;
  }
  // RD2-g reopen (owner's Mac mini, Bridge 0.6.71, 2026-12-29): the helper names the virtual display it made on stderr
  // (`rd2 fit start id=<n>`) even when its start never reaches `started` (it answered display_gone on every gen), so
  // the fit owner is known from that line too: a reopen on the fitted display attaches here instead of a second helper.
  // A restore or a refusal means this helper holds no virtual display.
  const FIT_START_RE = /^rd2 fit start id=(\d+) /;
  const FIT_GONE_RE = /^rd2 (restore (ok|failed) |fit refused )/;
  function noteFitLine(h, line) {
    const m = FIT_START_RE.exec(line);
    if (m) { const id = Number(m[1]); if (Number.isInteger(id) && id > 0) h.fitDisplayId = id; return; }
    if (FIT_GONE_RE.test(line)) h.fitDisplayId = null;
  }
  function bridgeStarted(h) {
    return { kind: 'started', displayId: h.displayId, gen: h.gen, ...(h.fitRun && h.fitStarted ? { ...h.fitStarted, fit: true } : {}) };
  }
  function onMeta(h, m) {
    if (!m || typeof m.kind !== 'string') return;
    if (m.kind === 'started') noteStarted(h, m);
    if (m.kind === 'posted') { held.posted(m.seq); h.posted = Math.max(h.posted, m.seq >>> 0); ok.posted = Math.max(ok.posted, m.seq >>> 0); }
    else if (m.kind === 'released') { held.clear(); resolveRelease(h, m.epoch); }
    else if (m.kind === 'failed') {
      // HMX25-04: the helper refused an item (stale gen/epoch, not_down, noax ...); screen-ws bumps its epoch on this.
      // p58 U8: `why` is helper text; only a bare word reaches the log line (never a field value or a frame).
      refused('helper_' + (typeof m.why === 'string' && /^[a-z_]+$/.test(m.why) ? m.why : 'failed'), h.gen, m.epoch, 'helper' + h.displayId);
      if (m.why === 'noax' || m.why === 'not_trusted') blockAndRelease(); }
    else if (m.kind === 'watchdog_up' || m.kind === 'skipped' || m.kind === 'idr_over_budget') { /* passed through to the server */ }
  }

  function startHelper(h) {
    const L = lookup();
    if (L.error) { log('screen-stream: helper missing (' + L.error + ')'); h.missing = true; return false; }
    let proc;
    try { proc = spawnFn(L.bin, [], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (_) { h.missing = true; return false; }
    h.proc = proc; h.missing = false;
    const df = createDeframer({
      onPacket: (p, hd) => {
        if (hd.type === T_META) {
          let m = null; try { m = JSON.parse(p.subarray(HEADER).toString('utf8')); } catch (_) {}
          // p58 U6: the unlock result frame goes to lib/unlock-run.js only, never to the viewers' video body.
          if (m && m.kind === 'unlock_result') { onUnlockResult(h, m); return; }
          onMeta(h, m);
        }
        broadcast(h, frame(p));
      },
      onError: (e) => { log('screen-stream: stream error ' + e.message + ', restarting'); try { proc.kill('SIGKILL'); } catch (_) {} },
    });
    proc.stdout.on('data', (d) => df.push(d));
    if (proc.stderr) proc.stderr.on('data', createProofLines(log, (line) => { if (h.proc === proc) noteFitLine(h, line); }));   // RD2-h: only the `rd2 ` / `rd2-` proof lines
    if (proc.stdin) proc.stdin.on('error', () => {});
    proc.on('error', () => {});
    proc.on('exit', () => onExit(h, proc));
    const so = startOpts(h);
    send(h, { op: 'start', gen: h.gen, displayId: h.displayId, ...so });
    noteStart(h, so);
    // Tell the viewers the helper runs for this gen (grant ops before this answer 409 no_stream). Deferred so a
    // viewer that is attaching writes its response head first.
    const started = setImmediate(() => { if (h.proc === proc) emitMeta(h, { kind: 'started', displayId: h.displayId, gen: h.gen }); });
    if (started.unref) started.unref();
    return true;
  }
  function onExit(h, proc) {
    if (h.proc !== proc) return;
    h.proc = null; h.fitRun = false; h.fitStarted = null; h.fitDisplayId = null;
    const unlockOpenGone = unlockHelperGone(h);
    if (typeof o.onHelperExit === 'function') { try { o.onHelperExit(h.displayId); } catch (_) {} }   // RD2-c watchdog
    // Helper died before answering release: the bridge releases what it forwarded through JXA. p58 F21: an unlock op
    // open when it died may have left a modifier down that `held` never saw (the helper posts the unlock keys itself).
    if (unlockOpenGone || !held.empty() || h.releaseWaiter) blockAndRelease();
    if (h.viewers.size && !h.stopping) {
      const ms = backoff[Math.min(h.restarts, backoff.length - 1)]; h.restarts++;
      h.restartTimer = setTimeout(() => { h.restartTimer = null; if (h.viewers.size) { h.gen++; startHelper(h); } }, ms);
      if (h.restartTimer.unref) h.restartTimer.unref();
    }
  }

  // ---- release owner (serialized) ----
  function resolveRelease(h, epoch) {
    if (h.releaseWaiter && epoch >= h.releaseWaiter.epoch) { const w = h.releaseWaiter; h.releaseWaiter = null; clearTimeout(w.t); w.resolve('ok'); }
  }
  function release(displayId, epoch) {
    const h = helperFor(displayId);
    const run = releaseChain.then(() => new Promise((resolve) => {
      if (!h.proc) return resolve('dead');
      h.acceptedEpoch = Math.max(h.acceptedEpoch, epoch);
      const t = setTimeout(() => { if (h.releaseWaiter) { h.releaseWaiter = null; resolve('timeout'); } }, 2000);
      h.releaseWaiter = { epoch, resolve, t };
      send(h, { op: 'release', epoch });
    })).then((r) => { if (r !== 'ok') blockAndRelease(); return r; });
    releaseChain = run.then(() => {}, () => {});
    return run;
  }
  function blockAndRelease() {
    releasePending = true;
    if (retryTimer) return;
    const attempt = async () => {
      retryTimer = null;
      let r = 'fail'; try { r = await jxaRelease(); } catch (_) {}
      if (r === 'ok') { held.clear(); releasePending = false; for (const h of helpers.values()) emitMeta(h, { kind: 'released', epoch: h.acceptedEpoch, by: 'bridge' }); return; }
      retryTimer = setTimeout(attempt, retryMs); if (retryTimer.unref) retryTimer.unref();
    };
    retryTimer = setTimeout(attempt, 0); if (retryTimer.unref) retryTimer.unref();
  }
  const inputBlocked = () => releasePending || !held.empty() && !videoControl;

  // ---- viewers ----
  // RD2-g (p57 § 6.3.1): one fitted viewer at a time, the controlling viewer's want wins, other viewers see that display.
  // The fit is kept per attached viewer (h.fits: sink -> fit, newest last); every start op carries the fit of the newest
  // still-attached viewer that has one. A viewer without a want never ends a running fit; the fit ends (next start has
  // no fit) only when no attached viewer wants one. Other start keys stay as the last open stated them.
  function startOpts(h) {
    const fits = h.fits ? [...h.fits.values()] : [];
    const { fit: _drop, ...rest } = h.startRest || {};
    return fits.length ? { ...rest, fit: fits[fits.length - 1] } : rest;
  }
  function attach(displayId, gen, sink, opts2 = {}) {
    if (!flags.view) return { error: 'screen_disabled', status: 403 };
    if (captureBlocked()) return { error: 'screen_permission', need: 'screen_recording', status: 403 };   // D253
    const h = helperFor(displayId);
    if (h.stopTimer) { clearTimeout(h.stopTimer); h.stopTimer = null; }
    h.viewers.add(sink);
    const newGen = gen != null && (gen >>> 0) !== h.gen;
    if (gen != null) h.gen = gen >>> 0;
    if (opts2.start) h.startRest = opts2.start;
    if (!h.fits) h.fits = new Map();
    h.fits.delete(sink);
    if (opts2.start && opts2.start.fit) h.fits.set(sink, opts2.start.fit);
    else if (h.fits.size) log('screen-stream: open without fit kept running fit gen=' + h.gen);
    if (!h.proc) { if (!startHelper(h)) { h.viewers.delete(sink); h.fits.delete(sink); return { error: 'helper_missing', status: 503, fallback: true }; } }
    else if (newGen) {
      // HMX k191 (RD connected but no click worked): a viewer opening a new gen on a running
      // helper (screen-ws downscale / rebuild, or a reconnect before the helper stopped) restarts the helper's
      // capture in that gen. Without it the helper kept its old gen and refused every click as 'stale'.
      log('screen-stream: helper gen -> ' + h.gen + ' (new viewer gen)');
      const so = startOpts(h);
      send(h, { op: 'start', gen: h.gen, displayId: h.displayId, ...so });
      noteStart(h, so);
      const p0 = h.proc;
      const t = setImmediate(() => { if (h.proc === p0) emitMeta(h, { kind: 'started', displayId: h.displayId, gen: h.gen }); });
      if (t.unref) t.unref();
    } else {                                              // helper already running: announce it to this viewer only
      const p0 = h.proc;
      const t = setImmediate(() => { if (h.proc === p0 && h.viewers.has(sink)) sink.write(frame(encodePacket({ type: T_META, gen: h.gen }, Buffer.from(JSON.stringify(bridgeStarted(h)))))); });
      if (t.unref) t.unref();
    }
    probeLockOnce(h, true);   // p43 locked-state: a new viewer learns the lock state at once
    startLockPoll();          // HMX-216 RD-LOCKVIDEO: every video viewer hears lock changes, control open or not
    return { ok: true, detach: () => detach(h, sink) };
  }
  function detach(h, sink) {
    h.viewers.delete(sink);
    if (h.fits) h.fits.delete(sink);
    if (!viewerCount()) stopLockPoll();
    if (h.viewers.size) return;
    if (videoControl && videoControl.displayId === h.displayId) closeControl();
    h.stopTimer = setTimeout(() => {
      h.stopTimer = null;
      if (h.viewers.size) return;
      h.stopping = true; send(h, { op: 'stop' });
      const p = h.proc; setTimeout(() => { try { p && p.kill('SIGTERM'); } catch (_) {} }, 1000).unref();
      helpers.delete(h.displayId);
    }, stopAfter);
    if (h.stopTimer.unref) h.stopTimer.unref();
  }

  // ---- control: JPEG -> video proves release first; video owns control until retired ----
  async function openControl(displayId, gen, epoch) {
    if (!flags.control) return { ok: false, reason: 'screen_disabled' };
    videoControl = { displayId, gen, epoch, open: false };
    const vc = videoControl;
    await jpegIdle();
    let r = 'fail'; try { r = await jxaRelease(); } catch (_) {}
    if (videoControl !== vc) return { ok: false, reason: 'retired' };
    if (r !== 'ok') {
      vc.retry = setTimeout(() => { if (videoControl === vc) openControl(displayId, gen, epoch); }, retryMs);
      if (vc.retry.unref) vc.retry.unref();
      return { ok: false, reason: 'screen_permission' };
    }
    vc.open = true;
    startFocusPoll();
    return { ok: true };
  }
  function closeControl() {
    const vc = videoControl; if (!vc) return;
    if (vc.retry) clearTimeout(vc.retry);
    videoControl = null; stopFocusPoll();
    if (!held.empty()) blockAndRelease();
  }
  // JPEG input routes: refused while a video control viewer exists or a release is outstanding.
  function jpegInputAllowed() {
    const ok = !videoControl && !releasePending && held.empty();
    if (!ok) refused(videoControl ? 'control_busy' : releasePending ? 'release_pending' : 'held', null, null, 'jpeg');
    return ok;
  }

  async function input(b) {
    if (!flags.control) return { status: 403, body: { error: 'screen_disabled' } };
    if (!b || !Array.isArray(b.items) || !Number.isInteger(b.gen) || !Number.isInteger(b.epoch)) return { status: 400, body: { error: 'bad_input' } };
    const vc = videoControl;
    if (!vc) return refuse('stale_no_control', b, 409, { error: 'stale' });
    if (b.gen !== vc.gen) return refuse('stale_gen', b, 409, { error: 'stale' });
    if (b.epoch < vc.epoch) return refuse('stale_epoch', b, 409, { error: 'stale' });
    if (!vc.open || releasePending) return refuse(null, b, 409, { error: 'input_blocked', reason: releasePending ? 'release_pending' : 'control_busy' });
    if (b.epoch > vc.epoch) vc.epoch = b.epoch;
    let items = b.items.slice(0, 64).filter((it) => it && typeof it.seq === 'number' && typeof it.t === 'string');
    // p43 locked-state: a locked Mac takes no remote typing (loginwindow holds Secure Keyboard Entry). Key/type items
    // are refused with 423 mac_locked; clicks in the same batch still go.
    let locked = null;
    if (items.some(isTyping)) {
      const lg = lockEpoch;
      try { const ls = await lockProbe({}); if (ls && ls.locked === true && lg === lockEpoch) locked = ls; } catch (_) {}
      // HMX-216 RD-LOCKWAKE: lock UI closed -> wake it before this batch, so its first key reaches the password field
      // (the server keeps one input POST in flight, so later batches wait behind this one and keys keep their order).
      if (locked) { try { await lockWake({ route: 'video' }); } catch (_) {} }
      if (videoControl !== vc || !vc.open || releasePending) return refuse('stale_after_lock_probe', b, 409, { error: 'stale' });
      if (locked) noteLock(null, locked);   // 0.3.2: typing still goes (lock-screen password), the app only shows the state
    }
    const h = helperFor(vc.displayId);
    if (!h.proc) return refuse(null, b, 409, { error: 'input_blocked', reason: 'helper_down' });
    // Drag fix: the helper collapses consecutive moves/drags and posts only the last, so the others never got a
    // posted ack; the app (and screen-ws) count them pending forever, fill at 64 and hold every later drag.
    // Collapse here and ack the superseded ones at once.
    const co = coalesceMoves(items);
    items = co.items;
    for (const d of co.dropped) emitMeta(h, { kind: 'posted', epoch: b.epoch, seq: d.seq, coalesced: true });
    if (items.length) {
      for (const it of items) {
        held.forward(it);
        const k = it.t === 'mouse' ? (it.type || it.kind) : null;
        if (k === 'up' || it.t === 'tap' || it.t === 'key') noteUpForwarded(it.seq);
      }
      send(h, { op: 'input', gen: b.gen, epoch: b.epoch, items });
      noteOk(items.concat(co.dropped), b.gen, b.epoch);
      probeFocusOnce(h, true);
      if (editableProbe && items.some((it) => it.t === 'tap' || (it.t === 'mouse' && (it.type || it.kind) === 'up'))) {
        const tm = setTimeout(() => probeFocusOnce(null, true, true), TAP_FOCUS_REPROBE_MS);
        if (tm.unref) tm.unref();
      }
    }
    return { status: 200, body: { ok: true, postedUpTo: h.posted } };
  }

  // ---- helper ops from the server (grant, keyframe, rate, time, release) ----
  // Only primitive fields go to the helper stdin; the helper is picked by displayId (or the only one running).
  async function op(b) {
    if (!flags.view) return { status: 403, body: { error: 'screen_disabled' } };
    if (!b || typeof b !== 'object' || !OPS.has(b.op)) return { status: 400, body: { error: 'bad_op' } };
    if (b.op === 'release' && !flags.control) return { status: 403, body: { error: 'screen_disabled' } };
    const intOk = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
    if ((b.op === 'grant' || b.op === 'keyframe') && (!intOk(b.gen) || !intOk(b.grantId))) return { status: 400, body: { error: 'bad_op' } };
    if (b.op === 'release' && !intOk(b.epoch)) return { status: 400, body: { error: 'bad_op' } };
    let h = null;
    if (b.displayId != null) h = byDisplay(Number(b.displayId));
    else if (helpers.size === 1) h = [...helpers.values()][0];
    if (!h || !h.proc) return { status: 409, body: { error: 'no_stream' } };
    if (b.op === 'release') {
      if (videoControl && videoControl.displayId === h.displayId && b.epoch > videoControl.epoch) videoControl.epoch = b.epoch;
      const r = await release(h.displayId, b.epoch);
      return { status: 200, body: { ok: r === 'ok', release: r } };
    }
    const clean = {};
    for (const [k, v] of Object.entries(b)) {
      if (k === 'displayId') continue;
      if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 64)) clean[k] = v;
    }
    send(h, clean);
    return { status: 200, body: { ok: true } };
  }

  // ---- focusSecure meta (type 5) on change ----
  function probeFocusOnce(h, fresh, force) {
    Promise.all([focusProbe({ fresh }), editableProbe ? editableProbe({ fresh }) : undefined]).then(([v, ed]) => {
      const key = v + ':' + ed;
      if (key === lastFocus && !force) return;
      lastFocus = key;
      const meta = editableProbe ? { kind: 'focus', focusSecure: v, focusEditable: ed === undefined ? null : ed } : { kind: 'focus', focusSecure: v };
      for (const x of (h ? [h] : helpers.values())) emitMeta(x, meta);
    }, () => {});
  }
  // ---- p43 locked-state meta (type 5) {kind:'locked', locked, secureInputOwner} on change (and to a new viewer) ----
  function noteLock(h, ls, force) {
    if (!ls || typeof ls.locked !== 'boolean') return;
    const v = { kind: 'locked', locked: ls.locked, secureInputOwner: ls.secureInputOwner || null };
    const same = lastLock && lastLock.locked === v.locked && lastLock.secureInputOwner === v.secureInputOwner;
    if (same && !force) return;
    lastLock = v;
    // HMX-216 RD-LOCKVIDEO: one line per lock meta sent (a change, or the state a new viewer is told), so a log can
    // show whether the lock reached the viewers.
    log('screen-stream: lock locked=' + v.locked + ' owner=' + (v.secureInputOwner || '-') + ' viewers=' + viewerCount() + ' reason=' + (same ? 'viewer' : 'change'));
    for (const x of (h ? [h] : helpers.values())) emitMeta(x, v);
  }
  // HMX-216 p58: lockEpoch moves when an unlock succeeds; an answer to a probe started before it is stale and dropped.
  let lockEpoch = 0;
  function probeLockOnce(h, force) {
    const e = lockEpoch;
    Promise.resolve(lockProbe({})).then((ls) => { if (e === lockEpoch) noteLock(h, ls, force); }, () => {});
  }
  function startFocusPoll() { stopFocusPoll(); focusTimer = setInterval(() => probeFocusOnce(null, false), pollMs); if (focusTimer.unref) focusTimer.unref(); }
  function stopFocusPoll() { if (focusTimer) clearInterval(focusTimer); focusTimer = null; }
  function startLockPoll() {
    if (lockTimer) return;
    lockTimer = setInterval(() => { if (viewerCount()) probeLockOnce(null, false); else stopLockPoll(); }, lockPollMs);
    if (lockTimer.unref) lockTimer.unref();
  }
  function stopLockPoll() { if (lockTimer) clearInterval(lockTimer); lockTimer = null; }

  // ---- p58 U6 unlock (specs § 13.18-G/I). stdin `unlock_open` carries the sealed envelope byte-identical plus
  // expiresAtMs and the challenge context; `unlock_cancel {opId}` stops at the next window. stdout answers one meta
  // `{kind:'unlock_result', opId, result, verified, charsPosted?, returnPosted?}`. Nothing here logs a frame. ----
  const unlockWait = new Map();   // opId -> { h, resolve, t }
  const UNLOCK_FRAME_KEYS = ['op', 'machineId', 'deviceId', 'credentialVersion', 'keyId', 'challengeId', 'nonce', 'expiresAtMs', 'envelope', 'opId', 'accountId', 'layout'];
  function unlockHelper() {
    const ctl = videoControl && byDisplay(videoControl.displayId);
    if (ctl && ctl.proc) return ctl;
    for (const h of helpers.values()) if (h.proc) return h;
    return null;
  }
  function unlockOpen(f) {
    if (!f || typeof f.opId !== 'string' || typeof f.envelope !== 'string') return Promise.resolve({ result: 'bad_request', verified: false });
    if (unlockWait.has(f.opId)) return Promise.resolve({ result: 'busy', verified: false });
    const h = unlockHelper();
    if (!h) return Promise.resolve({ result: 'helper_unavailable', verified: false });
    const frameOut = { op: 'unlock_open' };
    for (const k of UNLOCK_FRAME_KEYS) if (f[k] !== undefined && k !== 'op') frameOut[k] = f[k];
    frameOut.unlockOp = f.op;   // 'unlock' | 'setup_verify' (the stdin `op` key names the frame)
    return new Promise((resolve) => {
      const w = { h, resolve, t: null };
      const ms = cfg.LIMITS.unlock.helperResultMs + cfg.LIMITS.unlock.helperSocketGraceMs;   // covers the lock wake (<= SCREEN_LOCK_WAKE_WAIT_MS) too
      w.t = setTimeout(() => { if (unlockWait.get(f.opId) === w) { unlockWait.delete(f.opId); resolve({ result: 'unknown', timeout: true }); } }, ms);
      if (w.t.unref) w.t.unref();
      unlockWait.set(f.opId, w);   // reserved before the wake: a second frame with this opId answers busy
      if (f.op !== 'unlock') { send(h, frameOut); return; }
      // RD-LOCKWAKE (one path with the JPEG and video routes): a locked Mac whose lock UI closed eats the first key even
      // with secure input on. mac-screen lockWake declares user activity and waits for the UI (no key, no click). When
      // the lock-UI notify key then reads true it is live on this macOS, and the helper's field-ready check requires it.
      w.waking = true;
      Promise.resolve().then(() => lockWake({ route: 'unlock' })).catch(() => null).then((lw) => {
        w.waking = false;
        if (unlockWait.get(f.opId) !== w) return;   // helper gone or timed out meanwhile: already answered
        if (w.cancelled) {   // cancelled during the wake: the helper never saw the frame, nothing verified or typed
          unlockWait.delete(f.opId); clearTimeout(w.t); resolve({ result: 'cancelled', verified: false }); return;
        }
        if (lw && lw.ls && lw.ls.lockUi === true) frameOut.lockUiLive = true;
        send(h, frameOut);
      });
    });
  }
  function unlockCancel(opId) {
    const w = unlockWait.get(opId);
    if (!w) return false;
    if (w.waking) { w.cancelled = true; return true; }   // frame not sent yet (lock wake): answered after the wake
    send(w.h, { op: 'unlock_cancel', opId });
    return true;
  }
  function onUnlockResult(h, m) {
    const w = unlockWait.get(m.opId);
    if (!w || w.h !== h) return;   // late/stale result for an op this bridge no longer waits on: dropped
    unlockWait.delete(m.opId); clearTimeout(w.t);
    // HMX-216 p58: the helper unlocked the Mac. Lock answers read before now are stale (r5: a cached locked=1 told the
    // reopened viewer, card flashed 0.6 s, second reopen); forget them before the app hears ok and reopens video.
    if (m.result === 'ok') { lockEpoch++; lockStale(); }
    w.resolve({ result: typeof m.result === 'string' ? m.result : 'unknown', verified: m.verified === true,
      charsPosted: Number.isInteger(m.charsPosted) ? m.charsPosted : undefined, returnPosted: m.returnPosted === true,
      ...(typeof m.layout === 'string' ? { layout: m.layout } : {}) });
  }
  // The helper died with an op open: verification may have started, so it is charged (§ 13.18-F); the bridge
  // releases modifiers itself (onExit: blockAndRelease when an unlock op was open or anything is held). -> any op open.
  function unlockHelperGone(h) {
    let any = false;
    for (const [id, w] of unlockWait) if (w.h === h) { any = true; unlockWait.delete(id); clearTimeout(w.t); w.resolve({ result: 'helper_crashed', bridgeSide: true }); }
    return any;
  }

  function stopAll() {
    stopFocusPoll(); stopLockPoll(); if (retryTimer) clearTimeout(retryTimer); retryTimer = null;
    if (stuckTimer) clearTimeout(stuckTimer); stuckTimer = null;
    if (ok.timer) clearTimeout(ok.timer); ok.timer = null;
    for (const h of helpers.values()) { h.stopping = true; if (h.stopTimer) clearTimeout(h.stopTimer); if (h.restartTimer) clearTimeout(h.restartTimer); try { h.proc && h.proc.kill('SIGKILL'); } catch (_) {} }
    helpers.clear();
  }

  return { viewerCount, attach, input, op, release, openControl, closeControl, jpegInputAllowed, inputBlocked, stopAll, held,
    unlockOpen, unlockCancel, unlockPending: () => unlockWait.size,
    state: () => ({ releasePending, control: videoControl && { ...videoControl, retry: undefined }, helpers: [...helpers.keys()], lockPoll: !!lockTimer }) };
}

module.exports = { createScreenStream, createDeframer, helperLookup, createProofLines, createHeld, coalesceMoves, parseHeader, encodePacket, frame, LIMITS };
