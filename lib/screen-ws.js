'use strict';
// Video Remote Desktop, server side: the WebSocket endpoint /api/cmux/screen/ws for ONE video viewer per machine.
// Transport-neutral: handleUpgrade() serves node:http 'upgrade' (lib/ws.js); attach(ws, ctx) is the per-socket
// session any front door can call with an object that has send/close/markHello/bufferedAmount and emits
// 'message' (data, isBinary) and 'close'.
//
// Flow control is a grant ledger keyed by grantId: at most 2 charged grants outstanding (requested, encoding, in
// flight or sent-unacked); the client's {t:"ack", gen, seq} is a contiguous watermark over sent video. One
// emergency keyframe slot sits outside the window and outside the stall timer.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createRateController } = require('./screen-rate');
const { createDeframer, parseHeader, HEADER_LEN } = (() => {
  const S = require('./screen-stream');
  return { createDeframer: S.createDeframer, parseHeader: S.parseHeader, HEADER_LEN: S.LIMITS.HEADER };
})();

const PATH = '/api/cmux/screen/ws';
// p58 U9b F18: the unlock message family. A frame whose raw text names one of these types goes through
// lib/unlock.js readMessage (the unlock.messageMaxBytes cap BEFORE JSON.parse); an oversize one is refused bad_request
// with nothing parsed. An unlock type that reached JSON.parse any other way (a non-literal encoding of `t`) is refused too.
const UNLOCK_T = new Set(['unlock_begin', 'unlock', 'setup_verify', 'setup_commit', 'unlock_cancel', 'unlock_status', 'unlock_revoke', 'fill_begin', 'fill', 'fill_status']);
const UNLOCK_SNIFF = /"t"\s*:\s*"(?:unlock_begin|unlock|setup_verify|setup_commit|unlock_cancel|unlock_status|unlock_revoke|fill_begin|fill|fill_status)"/;
const LIMITS = Object.freeze({
  WINDOW: 2,                 // charged grants outstanding
  STALL_MS: 3000,            // sent, unprocessed charged video with no ack advance -> Fallback{stalled}
  SILENT_MS: 6000,           // HMX k215: no client message (the app pings every 1 s) -> close 4408 'silent', the slot and
                             // control free. 6 s = the §16.7 control-yield idle; < the app's 10 s control_busy wait
  EMERGENCY_MS: 3000,        // emergency keyframe unacked -> gen reset
  QUEUE_MS: 400,             // send-queue admission bound
  IDR_ADMIT_KBPS: 4000,      // an IDR is admitted against max(controller, this) while the socket is not backed up (k220-P0:
                             // at a 300 kbps controller every IDR over ~15 KB was dropped -> downscale -> fallback)
  DRAIN_WINDOW_MS: 2000,
  RECOVERY_MAX: 3,           // HMX-216 RD-CTRL: rebuilds in a row with no client-acked video between them; one more ->
                             // Fallback{no_video}. A count, not a time window: a 3.7 s rebuild loop slipped under 3-per-10 s
                             // forever and held the one viewer slot and video control
  KEYFRAME_PER_S: 2,
  // HMX-216 RD-LOCKVIDEO: capture restarts in one down spell (no captured frame since) wait this long after the previous
  // restart: the first is at once, then these steps, the last repeating. = screen-stream RESTART_BACKOFF_MS (the helper
  // restart schedule). A sleeping display (locked Mac) wakes at most every SCREEN_WAKE_EVERY_MS (15 s) and stays on ~30 s,
  // so a 10 s cap always lands one try inside an awake window.
  CAPTURE_RETRY_MS: require('./screen-stream').LIMITS.RESTART_BACKOFF_MS,
  PENDING_HELLO: 4,          // messages accepted before a valid hello
  PENDING_INPUT: 64,         // unposted input items; up/release always pass
  BATCH_MS: 8, BATCH_MAX: 16,
  MAX_DIM: 8192,
  GRANT_WARN_MS: 5000,       // a grant still held for the helper start -> warning
  GRANT_FAIL_MS: 15000,      // ... still held -> error helper_start_timeout + close 1011 (never a frozen stream)
  RATE_TICK_MS: 500,         // rate controller period (§5.2)
  IDR_DOWNSCALES: 2,         // oversize IDR: x0.75 then x0.56, then Fallback{bandwidth} (§16.1)
  TIME_PER_S: 5,             // clock-sync requests relayed to the helper per second
  UDP_RETRY_MS: require('../config/limits').LIMITS.screenUdp.udpRetryMs,   // p57 RD-3: re-offer a lane that went down
});
// p61 RDC-1: an app install id (a UUID; 16-128 of these characters), read from the socket URL's device= query.
const DEVICE_CLAIM_RE = /^[A-Za-z0-9-]{16,128}$/;
const INPUT_T = new Set(['mouse', 'tap', 'scroll', 'type', 'key']);
const T_VIDEO = 1, T_TIME = 4, T_META = 5;

/** Drain estimator: bytes the socket actually wrote over the last 2 s, idle intervals excluded.
 *  An interval counts only when the socket was still backed up at BOTH ends: if the buffer emptied in between, the
 *  link was idle for an unknown part of it, and bytes / interval would measure the send rate, not the link. On a fast
 *  link that took every frame at once this read ~250 kbps for a static screen, so the next big frame failed admission,
 *  counted as a drop, and the controller stepped down to a black 140 px picture (0.3.3). */
function createDrain(now, windowMs = LIMITS.DRAIN_WINDOW_MS) {
  const samples = []; let last = null;
  return {
    /** call with the socket's bufferedAmount and the bytes just handed to it */
    tick(buffered, added = 0) {
      const t = now();
      if (last && last.buffered > 0 && buffered > 0) {   // backed up the whole interval: the link was the limit
        const wrote = last.buffered + added - buffered;
        if (wrote > 0 && t > last.t) samples.push({ t, ms: t - last.t, bytes: wrote });
      }
      last = { t, buffered };
      while (samples.length && t - samples[0].t > windowMs) samples.shift();
    },
    /** kbps measured, or null with no sample (startup, after idle) */
    kbps() {
      if (!samples.length) return null;
      let ms = 0, bytes = 0; for (const s of samples) { ms += s.ms; bytes += s.bytes; }
      return ms > 0 ? (bytes * 8) / ms : null;              // bits per ms = kbps
    },
  };
}

// The hello keys the Bridge reads (the app's test asserts its hello against this literal list). ptsW/ptsH/scale
// (RD2-f, p57 § 6.3.1): the RD surface in points and the screen scale, optional; present but bad refuses the hello.
// clientTs: sent by the app since p43, accepted and not read.
// fit (HMX-216 RD-FIT): an iPad's optional boolean, "size the Mac display to my points"; absent = no ask (phones, the Mac app, old builds).
const HELLO_KEYS = Object.freeze(['t', 'v', 'codecs', 'maxW', 'maxH', 'maxFps', 'clientTs', 'ptsW', 'ptsH', 'scale', 'fit']);
function validHello(m) {
  const dim = (v) => Number.isInteger(v) && v >= 1 && v <= LIMITS.MAX_DIM;
  const pts = (v) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= LIMITS.MAX_DIM);
  const scale = (v) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 8);
  return !!m && m.v === 1 && Array.isArray(m.codecs) && m.codecs.includes('h264') && dim(m.maxW) && dim(m.maxH) && (m.maxFps === 30 || m.maxFps === 60)
    && pts(m.ptsW) && pts(m.ptsH) && scale(m.scale) && (m.fit === undefined || typeof m.fit === 'boolean');
}
function validConfig(m) {
  const dim = (v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= LIMITS.MAX_DIM);
  return dim(m.maxW) && dim(m.maxH) && (m.maxFps === undefined || m.maxFps === 30 || m.maxFps === 60);
}

/**
 * o: {
 *   serverToken(): string, authed(req, u): bool, findMachine(id), accept(req, socket, head, opts) -> ws|null,
 *   refuse(socket, status, body),
 *   policy: null | { authorize(req, u, ctx) -> null | {status, body}, ctx(req, u, machine) -> {cred, local, machineIds, keys},
 *                    track(req, adapter, ctx, machineId) },   // adapter: on('close'), destroy(), onChange()
 *   bridge: { open(m, {display, gen, epoch}, onChunk, onEnd) -> {close()},  // framed packets (outer u32 L)
 *             op(m, op) -> Promise, input(m, body) -> Promise<{status, body}>,
 *             info(m, display) -> Promise<{w, h, displayW, displayH, fps, axTrusted, control, focusSecure}> },
 *   kbps?(m) -> number, now?, setT?, clearT?, limits?, log?(msg),
 *   deviceOf?(ctx) -> paired device id | null   // default: ctx.policyCtx.cred.dev.id; same device = replaces its viewer
 *   udp?: { offer(req, hooks) -> Promise<lane|null> }   // p57 RD-3 (lib/screen-udp.js): null for any non-door socket
 * }
 * Grants are held until the bridge reports the helper started for the current gen (type-5 meta kind 'started'
 * or the helper's own 'ready', header gen = gen). A grant op answered 409 no_stream goes back to the held queue
 * and is re-sent on the next start; a grant held past GRANT_FAIL_MS closes the socket with helper_start_timeout.
 */
function createScreenWs(o) {
  const L = { ...LIMITS, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const setT = o.setT || setTimeout, clearT = o.clearT || clearTimeout;
  const log = o.log || ((msg) => console.warn(msg));
  const bridge = o.bridge;
  const byMachine = new Map();       // machineId -> session (one video viewer per machine)
  const noVideo = new Map();         // machineId -> rebuilds since the last client-acked video; survives resets and reconnects
  const unref = (t) => { if (t && t.unref) t.unref(); return t; };

  // The gates every transport runs before a socket is accepted: path, secured, auth (sync), then plan policy,
  // machine and display (async). Refusal = { status, body }; never upgrade on one.
  function precheck(req) {
    let u; try { u = new URL(req.url, 'http://x'); } catch (_) { return { refusal: { status: 400, body: { error: 'bad_request' } } }; }
    if (u.pathname !== PATH) return { refusal: { status: 404, body: { error: 'not_found' } } };
    if (!o.serverToken()) return { refusal: { status: 503, body: { error: 'not_secured' } } };
    if (!o.authed(req, u)) return { refusal: { status: 401, body: { error: 'unauthorized' } } };
    return { u };
  }
  async function admitCheck(req, u) {
    const m = o.findMachine(u.searchParams.get('machine'));
    let ctx = null;
    if (o.policy) {
      ctx = { op: 'api', method: 'GET', path: PATH, machineId: m ? m.id : null, ...o.policy.ctx(req, u, m) };
      const refusal = await o.policy.authorize(req, u, ctx);
      if (refusal) return { refusal: { status: refusal.status || 402, body: refusal.body || { error: 'plan_limit' } } };
    }
    if (!m) return { refusal: { status: 404, body: { error: 'no_machine' } } };
    const display = Number(u.searchParams.get('display') || 1);
    if (!Number.isInteger(display) || display < 1 || display > 8) return { refusal: { status: 400, body: { error: 'bad_display' } } };
    return { ctx: { req, u, m, display, policyCtx: ctx } };
  }
  function handleUpgrade(req, socket, head) {
    const p = precheck(req);
    if (p.refusal) return o.refuse(socket, p.refusal.status, JSON.stringify(p.refusal.body));
    return admit(req, socket, head, p.u).catch(() => o.refuse(socket, 500, JSON.stringify({ error: 'internal' })));
  }
  async function admit(req, socket, head, u) {
    const r = await admitCheck(req, u);
    if (r.refusal) return o.refuse(socket, r.refusal.status, JSON.stringify(r.refusal.body));
    const ws = o.accept(req, socket, head, { onHelloTimeout: (w) => w.close(1008, 'hello') });
    if (!ws) return;
    return attach(ws, r.ctx);
  }
  /** Front-door gate (Bun): the same checks as handleUpgrade on a node-like req ({ url, headers, socket }).
   *  Resolves { ctx } to pass to attach() after the upgrade, or { refusal: { status, body } }. */
  async function gate(req) {
    try {
      const p = precheck(req);
      if (p.refusal) return p;
      return await admitCheck(req, p.u);
    } catch (_) { return { refusal: { status: 500, body: { error: 'internal' } } }; }
  }

  // HMX-216 p61 RDC-1: the app's install id, sent as ?device= on the socket URL (app RSOpenArgs.socketURL). A random
  // UUID only the app and this Bridge know (push registration uses the same id), so it identifies the viewer's device
  // where the credential cannot: the desktop host's Mac app opens with the server token (no device id), and a re-paired
  // record opens with a new device key. Shape-checked; anything else is no claim. Never logged.
  const claimOf = (ctx) => {
    try {
      const v = ctx && ctx.u && ctx.u.searchParams ? ctx.u.searchParams.get('device') : null;
      return typeof v === 'string' && DEVICE_CLAIM_RE.test(v) ? v : null;
    } catch (_) { return null; }
  };
  // The device credential a socket was opened with (paired device key id), or null (server token, no credential).
  const deviceOf = (ctx) => {
    try { if (typeof o.deviceOf === 'function') return o.deviceOf(ctx) || null; } catch (_) { return null; }
    const c = ctx && ctx.policyCtx && ctx.policyCtx.cred;
    return c && c.kind === 'device' && c.dev && c.dev.id != null ? c.dev.id : null;
  };

  /** Per-socket session. ctx: { req, u, m, display, policyCtx } */
  function attach(ws, ctx) {
    const m = ctx.m;
    const device = deviceOf(ctx);
    const claim = claimOf(ctx);
    const connId = crypto.randomBytes(8).toString('hex');
    const holder = byMachine.get(m.id);
    // HMX-216 RD-CTRL: the same device opening again replaces its own viewer (a stuck or orphaned socket must never
    // lock its own device out); the old one is cleaned up like a socket close, so the slot and video control free.
    // p61 RDC-1: same device = the same paired device key, or the same app install id (claimOf).
    if (holder && ((device != null && holder.device === device) || (claim != null && holder.claim === claim))) {
      log('screen-input: control conn=' + holder.connId + ' -> ' + connId + ' reason=same-device-takeover');
      holder.replace();
    }
    if (byMachine.has(m.id)) {                            // §13.0: second open on the same machine, another device
      log('screen-input: refused conn=' + connId + ' holder=' + byMachine.get(m.id).connId + ' reason=control_busy');
      try { ws.send(JSON.stringify({ t: 'fallback', reason: 'viewers' })); } catch (_) {}
      try { ws.close(1000, 'viewers'); } catch (_) {}
      return null;
    }
    const s = new EventEmitter();
    s.connId = connId;
    s.machineId = m.id;
    s.device = device;
    s.claim = claim;
    let gen = 0, epoch = 0, hello = null, preHello = 0, dead = false, fit = null;   // fit: RD2-f want, fixed at hello
    let fitGeo = null;   // p57 Q2: with fit on, the display the helper says it captures (its started meta), else null
    let stream = null, deframer = null, readySeen = false, nextGrant = 1;
    const grants = new Map();             // grantId -> { gen, emergency, seq|null, sent }
    let helperUp = false, heldWarnT = null, heldFailT = null;   // helper started for this gen; held-grant timers
    let lastSent = -1, watermark = -1, stallT = null, emergency = null, keyframeWaiting = null, kfTimes = [];
    let inputAllowed = false, inputWhy = null, plan = null, info = null, welcomeSent = false;
    let pendingInput = 0, batch = [], batchT = null, inputInFlight = false;   // §12.10: one input POST in flight
    let queuedBytes = 0;
    let rc = null, rateT = null, downscales = 0, oversizedIdr = 0, timeTimes = [];
    let lane = null, laneSeq = 0, laneRetryT = null;   // p57 RD-3: the UDP lane (door sockets only)
    // HMX-216 RD-LOCKVIDEO: capture restarts (display sleep stopped ScreenCaptureKit). Not rebuilds: no RECOVERY_MAX charge.
    let captureAt = null, captureT = null, captureGen = null, captureRestarts = 0, captureSpell = 0, videoEver = false;
    const sentAt = new Map();             // seq -> send time (ack round trip for the controller)
    const drain = createDrain(now, L.DRAIN_WINDOW_MS);
    byMachine.set(m.id, s);
    // HMX k215: a viewer that stopped sending (app gone, half-open socket) must not hold the Mac. Every client message
    // counts as heard; silence past SILENT_MS closes the socket, and cleanup frees the slot and the bridge's control.
    let heardAt = now(), silentT = null;
    const armSilent = (ms = L.SILENT_MS) => {
      silentT = unref(setT(() => {
        silentT = null;
        if (dead) return;
        const left = L.SILENT_MS - (now() - heardAt);
        if (left > 0) return armSilent(left);
        log('screen-ws: viewer silent ' + L.SILENT_MS + ' ms, retired');
        try { ws.close(4408, 'silent'); } catch (_) {}
        cleanup(s.connId);
      }, ms));
    };

    // Helper ops carry the display's CGDirectDisplayID (from bridge info) so the bridge picks the right helper.
    const opOut = (x) => bridge.op(m, info && info.displayId != null ? { ...x, displayId: info.displayId } : x);
    const text = (obj) => { if (!dead) try { ws.send(JSON.stringify(obj)); } catch (_) {} };

    // ---- input capability: all three gates, recomputed on every change (§13.2, §14.2) ----
    async function computeInput() {
      let why = null;
      if (o.policy) {
        const r = await o.policy.authorize(ctx.req, ctx.u, { ...(ctx.policyCtx || {}), op: 'api', method: 'POST', path: '/api/cmux/screen/tap' });
        const code = o.policy.plan ? o.policy.plan() : null;   // the plan code the policy decision ran on
        if (r) { why = { code: 'PLAN_LIMIT', body: r.body }; plan = { code: (r.body && r.body.details && r.body.details.plan) || code || 'free', remoteDesktop: 'view' }; }
        else plan = code ? { code, remoteDesktop: 'full' } : null;
      }
      if (!why && !(info && info.control)) why = { code: 'screen_disabled' };
      if (!why && !(info && info.axTrusted)) why = { code: 'screen_permission' };
      inputWhy = why;
      return !why;
    }
    function welcome() {
      welcomeSent = true;
      // HMX k295 (Remote Desktop dead after one pointer drag): Welcome carried connId + gen but no epoch, while every
      // posted ack names the socket's epoch. The app matches acks on connId + gen + epoch and had no epoch until a first
      // {t:'epoch'} bump, so no ack ever matched: its pending set filled at 64 (about a second of pointer moves) and it
      // sent no tap, move or down again. Welcome now states the epoch the acks will carry.
      // p57 Q2: with fit on, the sizes the app maps pointer fractions against are the virtual display's (fitGeo), not
      // the physical display /screen/info names. Fit off: fitGeo stays null and Welcome is today's, byte for byte.
      const d = fitGeo || info;
      text({ t: 'welcome', v: 1, connId: s.connId, gen, epoch, codec: 'h264', display: ctx.display, w: d.w, h: d.h, displayW: d.displayW, displayH: d.displayH,
        fps: info.fps, inputAllowed, focusSecure: !!info.focusSecure, focusEditable: edOrNull(info.focusEditable), plan, serverTs: now() * 1000 });
    }
    s.onChange = async () => {           // policy decision / flag / AX change: new Welcome, stream not cut
      if (dead || !welcomeSent) return;
      try { info = { ...info, ...(await bridge.info(m, ctx.display)) }; } catch (_) {}
      const was = inputAllowed;
      inputAllowed = await computeInput();
      if (dead) return;
      if (was && !inputAllowed) bumpEpoch('revoked');
      if (was !== inputAllowed) welcome();
    };

    // ---- media generation ----
    function openStream() {
      if (stream) { try { stream.close(); } catch (_) {} }
      helperUp = false; clearHeld();
      deframer = createDeframer({ onPacket: (p, h) => onPacket(p, h), onError: () => rebuild('stream_error') });
      const df = deframer;
      stream = bridge.open(m, { display: ctx.display, displayId: info && info.displayId, gen, epoch, ...(fit ? { fit } : {}) }, (chunk) => { if (!dead && df === deframer) df.push(chunk); }, () => {});
    }
    function startGen(reason) {
      gen++; readySeen = false; grants.clear(); lastSent = -1; watermark = -1; queuedBytes = 0; sentAt.clear();
      clearEmergency(); clearStall();
      text({ t: 'reset', gen, reason });
      const old = lane; lane = null;                    // the new gen opens on a keyframe anyway: no extra ask
      if (old) old.close('gen_reset');                  // key dropped; the new gen gets a fresh lane
      openStream();
      if (old) offerLane();
    }

    // ---- p57 RD-3: UDP lane for video (type 1) on the direct path ----
    async function offerLane() {
      if (!o.udp || dead || lane || s.mediaStopped) return;
      if (laneRetryT) { clearT(laneRetryT); laneRetryT = null; }
      const my = ++laneSeq;
      let l = null;
      try { l = await o.udp.offer(ctx.req, { text, onUp: onLaneUp, onEnd: onLaneEnd }); } catch (_) { l = null; }
      if (!l) return;
      if (dead || my !== laneSeq || lane || s.mediaStopped) { l.close('stale'); return; }
      lane = l;
      text(l.offerMsg());
    }
    function onLaneUp(l) { if (l === lane) requestKeyframe('udp_up'); }
    function onLaneEnd(l, reason, { wasUp, retry }) {
      if (l !== lane) return;
      lane = null;
      if (dead) return;
      if (wasUp) requestKeyframe('udp_down');           // video is back on the WS from the next packet
      if (retry && !s.mediaStopped && !laneRetryT) laneRetryT = unref(setT(() => { laneRetryT = null; offerLane(); }, L.UDP_RETRY_MS));
    }
    // HMX-216 RD-CTRL: a gen the client acked video in resets the count (the ack handler); rebuilds with no acked video
    // between them count up, and past RECOVERY_MAX the socket falls back to JPEG, freeing video control.
    function rebuild(reason) {
      if (dead) return;
      const n = (noVideo.get(m.id) || 0) + 1;
      noVideo.set(m.id, n);
      if (n > L.RECOVERY_MAX) {
        noVideo.delete(m.id);                           // spent: the next open starts with a full budget
        log('screen-ws: no video after ' + n + ' rebuilds (last ' + reason + ', gen ' + gen + '), fallback conn=' + s.connId);
        return fallback('no_video');
      }
      startGen(reason);
    }
    function fallback(reason) {
      if (dead) return;
      text({ t: 'fallback', reason });
      if (stream) { try { stream.close(); } catch (_) {} stream = null; }
      grants.clear(); clearEmergency(); clearStall(); clearHeld(); stopRate();
      s.mediaStopped = reason;
      if (lane) lane.close('fallback');
      if (laneRetryT) { clearT(laneRetryT); laneRetryT = null; }
      if (captureT) { clearT(captureT); captureT = null; }
    }

    // ---- grant ledger ----
    const charged = () => { let n = 0; for (const g of grants.values()) if (!g.emergency) n++; return n; };
    function replenish() {
      if (dead || !readySeen || !stream || s.mediaStopped) return;
      for (let n = L.WINDOW - charged(); n > 0; n--) {
        const grantId = nextGrant++;
        grants.set(grantId, { gen, emergency: false, seq: null, sent: false });
        sendGrant(grantId);
      }
    }
    // A grant op goes out only once the helper runs for this gen; until then it is held (still charged).
    function sendGrant(grantId) {
      const g = grants.get(grantId);
      if (!g || g.sent || g.gen !== gen || dead || s.mediaStopped) return;
      if (!helperUp) return armHeld();
      g.sent = true;
      const g0 = gen;
      Promise.resolve(opOut({ op: 'grant', gen: g0, grantId })).then(async (r) => {
        if (!r || r.status !== 409) return;
        let body = r.body;
        if (typeof r.json === 'function') body = await r.json().catch(() => ({}));
        if (!body || body.error !== 'no_stream') return;
        if (dead || gen !== g0 || grants.get(grantId) !== g || g.seq != null) return;
        g.sent = false; helperUp = false;               // the bridge has no helper now: hold until it reports one
        armHeld();
      }, () => {});
    }
    function held() { let n = 0; for (const g of grants.values()) if (!g.emergency && !g.sent) n++; return n; }
    function armHeld() {
      if (!held()) return clearHeld();
      if (!heldWarnT) heldWarnT = unref(setT(() => {
        if (dead || !held()) return;
        log('screen-ws: ' + held() + ' grant(s) held ' + L.GRANT_WARN_MS + ' ms waiting for the helper start (gen ' + gen + ')');
      }, L.GRANT_WARN_MS));
      if (!heldFailT) heldFailT = unref(setT(() => {
        heldFailT = null;
        if (dead || !held()) return;
        log('screen-ws: helper did not start in ' + L.GRANT_FAIL_MS + ' ms (gen ' + gen + '), closing');
        text({ t: 'error', code: 'helper_start_timeout', gen });
        try { ws.close(1011, 'helper_start_timeout'); } catch (_) {}
        cleanup(s.connId);
      }, L.GRANT_FAIL_MS));
    }
    function clearHeld() {
      if (heldWarnT) { clearT(heldWarnT); heldWarnT = null; }
      if (heldFailT) { clearT(heldFailT); heldFailT = null; }
    }
    function onHelperStarted() {
      helperUp = true;
      for (const id of [...grants.keys()]) sendGrant(id);
      if (rc) rateOp();                    // every helper start of a gen runs at the current rate
      if (!held()) clearHeld();
    }
    function retire(grantId) { const g = grants.get(grantId); if (!g) return false; grants.delete(grantId); if (emergency && emergency.grantId === grantId) clearEmergency(); return true; }
    function armStall() {
      let unacked = false;
      for (const g of grants.values()) if (!g.emergency && g.seq != null && g.seq > watermark) unacked = true;
      if (!unacked) return clearStall();
      if (!stallT) stallT = unref(setT(() => { stallT = null; fallback('stalled'); }, L.STALL_MS));
    }
    function clearStall() { if (stallT) { clearT(stallT); stallT = null; } }
    function clearEmergency() { if (emergency) { clearT(emergency.t); emergency = null; } if (keyframeWaiting) { const r = keyframeWaiting; keyframeWaiting = null; requestKeyframe(r); } }
    function requestKeyframe(reason) {
      if (dead || s.mediaStopped || !stream) return;
      if (emergency) { keyframeWaiting = reason; return; }              // one slot; a second request waits
      const grantId = nextGrant++;
      grants.set(grantId, { gen, emergency: true, seq: null });
      const g0 = gen;
      emergency = { grantId, t: unref(setT(() => { if (emergency && emergency.grantId === grantId) { emergency = null; if (gen === g0) rebuild('emergency_timeout'); } }, L.EMERGENCY_MS)) };
      Promise.resolve(opOut({ op: 'keyframe', gen, grantId, emergency: true, reason })).catch(() => {});
    }

    // ---- rate controller (§5.2): steps from client Stats, ack round trips and admission drops ----
    function rateOp() { const r = rc.rate(); Promise.resolve(opOut({ op: 'rate', gen, kbps: r.kbps, fps: r.fps, w: r.w, h: r.h })).catch(() => {}); }
    // Every rate step is logged (server.log) so a blurry/stuttery report can be read back: kbps fps size reason.
    // A congested step also names the signal that fired (k220-P0): kind ack|g2g|rtt|client|server, latency median/min ms, drop fractions.
    const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? (d ? v.toFixed(d) : String(Math.round(v))) : '-');
    const sigText = (g) => (g ? ' signal=' + g.kind + ' median=' + num(g.median) + ' min=' + num(g.min) + ' cFrac=' + num(g.cFrac, 2) + ' sFrac=' + num(g.sFrac, 2) : '');
    const logRate = (r, reason) => log('screen-ws: rate ' + r.kbps + ' kbps ' + r.fps + ' fps ' + r.w + 'x' + r.h + ' reason=' + reason + ' gen=' + gen + ' oversizedIdr=' + oversizedIdr + sigText(r.signal));
    function announce(st) {
      logRate(st, st.reason);
      text({ t: 'rate', kbps: st.kbps, fps: st.fps, w: st.w, h: st.h, reason: st.reason, oversizedIdr });
      if (!st.idr || st.reason !== 'downscale') rateOp();   // a downscale opens a new gen; its start sends the rate
    }
    function rateTick() { if (dead || !rc || s.mediaStopped) return null; const st = rc.tick(); if (st) announce(st); return st; }
    function startRate() {
      stopRate();
      const loop = () => { rateT = unref(setT(() => { rateTick(); if (!dead && !s.mediaStopped) loop(); }, L.RATE_TICK_MS)); };
      loop();
    }
    function stopRate() { if (rateT) { clearT(rateT); rateT = null; } }
    // Oversize IDR (§16.1): a new gen at x0.75, then x0.56; still failing -> Fallback{bandwidth}. Counted for the overlay.
    function oversizeIdr() {
      oversizedIdr++;
      if (!rc || downscales >= L.IDR_DOWNSCALES) return fallback('bandwidth');
      downscales++;
      announce(rc.downscale());
      startGen('bandwidth');
    }

    // ---- send-queue admission (§16.1, §17.3) ----
    function admitBytes(n, idr) {
      drain.tick(ws.bufferedAmount || 0, 0);           // sample what the socket wrote since the last send
      const measured = drain.kbps();
      const ctl = o.kbps ? o.kbps(m) : rc ? rc.kbps : 4000;
      const rate = measured == null ? ctl : Math.min(ctl, measured);
      queuedBytes = ws.bufferedAmount || 0;
      // Not backed up = what is already queued fits the normal budget. Then an IDR is judged against max(controller,
      // IDR_ADMIT_KBPS): a low controller rate must not drop the one frame that resets the picture (k220-P0).
      const backedUp = (queuedBytes * 8) / Math.max(rate, 1) > L.QUEUE_MS;
      const r = idr && !backedUp ? Math.max(ctl, L.IDR_ADMIT_KBPS) : rate;
      return ((queuedBytes + n) * 8) / Math.max(r, 1) <= L.QUEUE_MS;
    }
    function sendBin(p) { const before = ws.bufferedAmount || 0; try { ws.send(p); } catch (_) { return false; } drain.tick(ws.bufferedAmount || 0, (ws.bufferedAmount || 0) - before); return true; }

    function onPacket(p, h) {
      if (dead) return;
      if (h.type === T_META) {
        let meta = null; try { meta = JSON.parse(p.subarray(HEADER_LEN).toString('utf8')); } catch (_) {}
        return onMeta(meta || {}, h);
      }
      if (h.type === T_TIME && h.gen && h.gen !== gen) return;          // time reply / heartbeat of another gen (§14.6)
      if (h.type !== T_VIDEO) { if (!s.mediaStopped) sendBin(p); return; }
      if (h.gen !== gen || s.mediaStopped) return;                      // older generation: dropped
      const g = grants.get(h.grantId);
      if (!g || g.gen !== gen) return;                                  // unknown/retired grant
      const idr = (h.flags & 1) === 1;
      if (!admitBytes(p.length, idr)) {                                 // server-side drop retires the grant
        retire(h.grantId);
        if (rc && !idr) rc.noteDrop();                                  // an IDR drop is handled by oversizeIdr, not congestion (k220-P0)
        if (idr) return oversizeIdr();
        if (g.emergency) return rebuild('bandwidth');
        requestKeyframe('drop'); replenish(); return;
      }
      if (idr) downscales = 0;                                          // an IDR fit: the downscale budget is back
      g.seq = h.seq; lastSent = Math.max(lastSent, h.seq);
      if (!(lane && lane.send(p))) sendBin(p);         // p57 RD-3: video rides the lane while it is up
      videoEver = true;
      if (!g.emergency) captureSpell = 0;              // a captured frame (charged grant): the capture runs, the spell ends
      sentAt.set(h.seq, now()); if (rc) rc.noteSent();
      if (!g.emergency) armStall();
    }
    function onMeta(meta, h) {
      if (meta.kind === 'started' || meta.kind === 'ready') {
        if (h && h.gen === gen && stream) {
          if (meta.kind === 'started') adoptFit(meta);
          onHelperStarted();
          // A restarted capture opens on an IDR anyway (the helper's new gen); the emergency keyframe re-encodes the
          // helper's last picture at once, so the app has a frame of this gen even before the display wakes. Only when
          // this viewer saw video before: with nothing retained the keyframe could never come.
          if (captureGen === gen) { captureGen = null; if (videoEver) requestKeyframe('capture_restart'); }
        }
        return;
      }
      if (meta.kind === 'error' && (meta.code === 'capture_stopped' || meta.code === 'capture_failed')) return onCaptureDown(meta, h);
      if (meta.kind === 'display_gone') return onCaptureDown({ ...meta, code: 'display_gone' }, h);
      if (meta.kind === 'skipped') { if (meta.gen === gen && retire(meta.grantId)) replenish(); return; }
      if (meta.kind === 'posted') { pendingInput = Math.max(0, pendingInput - 1); if (meta.epoch === epoch) text({ t: 'posted', connId: s.connId, gen, epoch, seq: meta.seq }); return; }
      // HMX25-04: bumpEpoch releases the retired epoch (epoch - 1), so its released answer is for that one; the client
      // is told in its current epoch (the app clears pending on connId+gen+epoch).
      if (meta.kind === 'released') { if (meta.epoch === epoch || meta.epoch === epoch - 1) text({ t: 'released', connId: s.connId, gen, epoch }); return; }
      if (meta.kind === 'failed') { if (meta.epoch === epoch) bumpEpoch('failed'); return; }
      if (meta.kind === 'locked') { if (info) { info.locked = meta.locked === true; info.secureInputOwner = meta.secureInputOwner || null; } text({ t: 'locked', connId: s.connId, locked: meta.locked === true, secureInputOwner: typeof meta.secureInputOwner === 'string' ? meta.secureInputOwner.slice(0, 64) : null }); return; }
      if (meta.kind === 'focus') { if (info) { info.focusSecure = !!meta.focusSecure; info.focusEditable = edOrNull(meta.focusEditable); } text({ t: 'focus', connId: s.connId, focusSecure: !!meta.focusSecure, focusEditable: edOrNull(meta.focusEditable) }); }
    }
    // p57 Q2: the helper's own started meta names what it captures (nativeW/H px, ptsW/H points). With fit on that is
    // the virtual display: the rate controller and Welcome follow it. The Bridge's own started (no sizes) changes
    // nothing; a fit the helper refused reports the physical display, which then is what we follow.
    // RD2-Q2: a viewer that attached to a helper already running a fit gets the Bridge's started with the cached sizes
    // and `fit: true`; it follows that display even without its own want (the controlling viewer's fit wins).
    function adoptFit(meta) {
      if (!(fit || meta.fit === true) || dead || !info) return;
      const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
      if (!ok(meta.nativeW) || !ok(meta.nativeH) || !ok(meta.ptsW) || !ok(meta.ptsH)) return;
      const cur = fitGeo || info;
      if (cur.w === meta.nativeW && cur.h === meta.nativeH && cur.ptsW === meta.ptsW && cur.ptsH === meta.ptsH) return;
      fitGeo = { w: meta.nativeW, h: meta.nativeH, displayW: meta.nativeW, displayH: meta.nativeH, ptsW: meta.ptsW, ptsH: meta.ptsH,
        originX: Number.isFinite(meta.originX) ? meta.originX : 0, originY: Number.isFinite(meta.originY) ? meta.originY : 0,
        scale: ok(meta.scale) ? meta.scale : 1 };
      log('screen-ws: fit display ' + meta.ptsW + 'x' + meta.ptsH + ' pt ' + meta.nativeW + 'x' + meta.nativeH + ' px (gen ' + gen + ')');
      if (rc) { const st = rc.native(meta.nativeW, meta.nativeH); logRate(rc.rate(), 'fit native=' + meta.nativeW + 'x' + meta.nativeH); if (st) text({ t: 'rate', kbps: st.kbps, fps: st.fps, w: st.w, h: st.h, reason: st.reason, oversizedIdr }); }
      welcome();
    }
    // HMX-216 RD-LOCKVIDEO: a locked Mac's display sleeps ~30 s after each wake; ScreenCaptureKit then stops the helper's
    // stream and nothing restarted it (frozen picture past the unlock). The helper reports capture_stopped (or
    // capture_failed on a start); a fresh gen makes the running helper start capture again, and the new gen's video
    // open wakes the display. A start on a sleeping display finds no display (display_gone): that is a down too. One
    // restart at once, then CAPTURE_RETRY_MS steps while no captured frame arrives.
    function onCaptureDown(meta, h) {
      const g = Number.isInteger(meta.gen) ? meta.gen : h ? h.gen : null;
      if (dead || s.mediaStopped || !stream || g !== gen) return;      // another gen's stop, or video already given up
      log('screen-ws: capture down code=' + meta.code + ' gen=' + gen + ' spell=' + captureSpell + (videoEver ? '' : ' video=none'));
      if (captureT) return;                                             // a restart is already due
      const steps = [].concat(L.CAPTURE_RETRY_MS);
      const step = captureSpell ? steps[Math.min(captureSpell - 1, steps.length - 1)] : 0;
      const wait = captureAt == null || !step ? 0 : Math.max(0, step - (now() - captureAt));
      const fire = () => {
        captureT = null;
        if (dead || s.mediaStopped) return;
        captureAt = now(); captureRestarts++; captureSpell++;
        captureGen = gen + 1;                                           // the gen startGen opens next
        startGen('capture_stopped');
        log('screen-ws: capture restart reason=capture_stopped gen=' + gen + ' n=' + captureRestarts);
      };
      if (!wait) return fire();
      captureT = unref(setT(fire, wait));
    }
    function bumpEpoch(reason) {
      // HMX25-04 (Remote Desktop dead after one drag): release RETIRES the epoch it names (helper InputCore
      // release(e) -> acceptedEpoch = e + 1). Releasing the new epoch retired the one this socket switches to, so every
      // later item came back failed stale, bumped again and input never worked again. Release the old one.
      const retired = epoch;
      epoch++; pendingInput = 0; batch = []; if (batchT) { clearT(batchT); batchT = null; }
      text({ t: 'epoch', connId: s.connId, gen, epoch, reason });
      Promise.resolve(opOut({ op: 'release', epoch: retired })).catch(() => {});
    }

    // ---- input ----
    function onInput(msg) {
      if (!inputAllowed) {
        const w = inputWhy || { code: 'screen_disabled' };
        if (w.code === 'PLAN_LIMIT') return text({ t: 'error', code: 'PLAN_LIMIT', seq: msg.seq, details: { limit: 'remoteDesktop', ...((w.body && w.body.details) || {}), plan: (plan && plan.code) || 'free' } });
        if (w.code === 'screen_permission') return text({ t: 'error', code: 'screen_permission', need: 'accessibility', seq: msg.seq });
        return text({ t: 'error', code: 'screen_disabled', seq: msg.seq });
      }
      if (!Number.isInteger(msg.seq) || msg.seq < 1) return text({ t: 'error', code: 'bad_input' });
      // p58 U6 (§ 13.8): while an unlock runs on this Mac, normal input is refused (one operation at a time).
      if (o.unlock && o.unlock.busy(m.id)) return text({ t: 'error', code: 'input_blocked', reason: 'unlock_running', seq: msg.seq });
      const release = msg.t === 'mouse' && msg.type === 'up';
      if (pendingInput >= L.PENDING_INPUT && !release) return text({ t: 'error', code: 'rate_limited', seq: msg.seq });
      pendingInput++;
      batch.push(msg);
      if (batch.length >= L.BATCH_MAX || release) return flush();
      if (!batchT) batchT = unref(setT(flush, L.BATCH_MS));
    }
    function flush() {
      if (batchT) { clearT(batchT); batchT = null; }
      if (!batch.length || dead) return;
      // p43 §12.10 / HMX25-04: one input POST in flight, so a drag batch can never overtake its down (the helper
      // answers not_down). Items arriving meanwhile wait in the batch and go when this answer lands.
      if (inputInFlight) return;
      const items = batch; batch = [];
      const e0 = epoch, g0 = gen;
      inputInFlight = true;
      const done = (bad) => {
        inputInFlight = false;
        if (dead) return;
        if (bad && e0 === epoch) bumpEpoch(bad);                        // a late answer of an older epoch bumps nothing
        if (batch.length) flush();
      };
      Promise.resolve(bridge.input(m, { gen: g0, epoch: e0, items })).then(
        (r) => done(r && r.status >= 400 ? ((r.body && r.body.error) || 'failed') : null), () => done('failed'));
    }

    // ---- p58 U6 unlock (identity from the authenticated connection, never the body; § 13.3) ----
    function unlockConn() {
      let deviceId = null;
      try { deviceId = typeof o.deviceOf === 'function' ? o.deviceOf(ctx) : null; } catch (_) { deviceId = null; }
      const credOk = () => { try { return !!deviceId && o.deviceOf(ctx) === deviceId; } catch (_) { return false; } };
      return { deviceId, sessionId: s.connId, machineId: m.id, credOk, control: () => !dead && inputAllowed && !!(info && info.control) };
    }
    // p64 PF5: fill into a Mac system password box (screen target). Same connection identity and control as unlock; the
    // target is always this screen (a pane fill goes over HTTP, server.js /api/cmux/pane/fill*).
    function onFill(msg) {
      const no = (result) => text({ t: 'fill_result', reqId: msg.reqId, opId: msg.opId, result });
      if (!o.paneFill) return no('bridge_too_old');
      const c = unlockConn(), m2 = { ...msg, screen: true, paneId: undefined };
      if (msg.t === 'fill_status') return text(o.paneFill.status(m2, c));
      Promise.resolve(msg.t === 'fill_begin' ? o.paneFill.begin(m2, c) : o.paneFill.run(m2, c)).then((r) => text(r), () => no('unknown'));
    }
    function onUnlock(msg) {
      if (msg.t === 'fill_begin' || msg.t === 'fill' || msg.t === 'fill_status') return onFill(msg);
      if (!o.unlock) return text({ t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, result: 'bridge_too_old' });
      const c = unlockConn();
      if (msg.t === 'unlock_begin') return void Promise.resolve(o.unlock.begin(msg, c)).then((r) => text(r),
        () => text({ t: 'unlock_result', reqId: msg.reqId, result: 'unknown' }));
      if (msg.t === 'unlock_cancel') return text(o.unlock.cancel(msg, c));
      if (msg.t === 'unlock_status') return text(o.unlock.status(msg, c));
      // p58 U7: the device removes its own enrolment on this Mac (§ 6, § 13.10). Old core without revokeOwn: too old.
      if (msg.t === 'unlock_revoke') return text(typeof o.unlock.revokeOwn === 'function' ? o.unlock.revokeOwn(msg, c) : { t: 'unlock_result', reqId: msg.reqId, result: 'bridge_too_old' });
      if (msg.t === 'setup_commit') {
        if (typeof o.unlock.commit !== 'function') return text({ t: 'unlock_result', reqId: msg.reqId, setupTxId: msg.setupTxId, result: 'bridge_too_old' });
        return void Promise.resolve(o.unlock.commit(msg, c)).then((r) => text(r),
          () => text({ t: 'unlock_result', reqId: msg.reqId, setupTxId: msg.setupTxId, result: 'unknown' }));
      }
      if (msg.t === 'setup_verify') {
        if (typeof o.unlock.setup !== 'function') return text({ t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, result: 'bridge_too_old' });
        return void Promise.resolve(o.unlock.setup({ ...msg, type: 'setup_verify' }, c)).then((r) => text(r),
          () => text({ t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, setupTxId: msg.setupTxId, result: 'unknown' }));
      }
      Promise.resolve(o.unlock.run({ ...msg, type: 'unlock' }, c)).then((r) => text(r),
        () => text({ t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, result: 'unknown' }));
    }

    // ---- client messages ----
    async function onHello(msg) {
      ws.markHello && ws.markHello();
      hello = msg;
      // RD2-f: the device's half of a fit (pref on + points in the hello), from whoever holds the device record.
      try { fit = typeof o.fitWant === 'function' ? (o.fitWant(ctx, msg) || null) : null; } catch (_) { fit = null; }
      try { info = await bridge.info(m, ctx.display); } catch (_) { info = null; }
      if (dead) return;
      if (!info) { fallback('helper_failed'); return; }
      inputAllowed = await computeInput();
      if (dead) return;
      gen = 1; readySeen = false; grants.clear();
      rc = createRateController({ now, maxFps: msg.maxFps, maxW: msg.maxW, maxH: msg.maxH, nativeW: info.w, nativeH: info.h });
      logRate(rc.rate(), 'start native=' + info.w + 'x' + info.h + ' client=' + msg.maxW + 'x' + msg.maxH);
      startRate();
      welcome();                                        // Welcome first, then reset{gen}; the client answers ready{gen}
      text({ t: 'reset', gen, reason: 'start' });
      openStream();
      offerLane();
    }
    function onMessage(data, isBinary) {
      if (dead) return;
      heardAt = now();
      if (isBinary) return ws.close(1003, 'binary');
      const raw = String(data);
      let msg, viaUnlock = false;
      if (UNLOCK_SNIFF.test(raw)) {
        const u = require('./unlock').readMessage(raw);
        if (u.error === 'too_large') return text({ t: 'unlock_result', result: 'bad_request' });
        if (u.error) return text({ t: 'error', code: 'bad_input' });
        msg = u.msg; viaUnlock = true;
      } else {
        try { msg = JSON.parse(raw); } catch (_) { return text({ t: 'error', code: 'bad_input' }); }
      }
      if (!msg || typeof msg.t !== 'string') return text({ t: 'error', code: 'bad_input' });
      if (UNLOCK_T.has(msg.t) && !viaUnlock) return text({ t: 'unlock_result', reqId: msg.reqId, opId: msg.opId, result: 'bad_request' });
      if (!hello) {
        if (msg.t !== 'hello') { if (++preHello > L.PENDING_HELLO) ws.close(1008, 'hello'); return; }
        if (!validHello(msg)) return ws.close(1008, 'hello');
        hello = msg; onHello(msg); return;
      }
      switch (msg.t) {
        case 'ready': if (msg.gen === gen && !readySeen) { readySeen = true; replenish(); } return;
        case 'ack': {
          if (msg.gen !== gen || !Number.isInteger(msg.seq)) return;
          if (msg.seq > lastSent) return ws.close(1008, 'ack');
          if (msg.seq <= watermark) return;
          watermark = msg.seq; clearStall(); noVideo.delete(m.id);   // video reached the client: the rebuild count restarts
          for (const [seq, t] of [...sentAt]) if (seq <= watermark) { if (rc) rc.noteAckRtt(now() - t); sentAt.delete(seq); }
          for (const [id, g] of [...grants]) if (g.seq != null && g.seq <= watermark) retire(id);
          armStall(); replenish(); return;
        }
        case 'keyframe': {
          if (msg.gen !== undefined && msg.gen !== gen) return;
          kfTimes = kfTimes.filter((t) => now() - t < 1000);
          if (kfTimes.length >= L.KEYFRAME_PER_S) return text({ t: 'error', code: 'rate_limited' });
          kfTimes.push(now()); requestKeyframe(String(msg.reason || 'decode_error')); return;
        }
        case 'config': {
          if (!validConfig(msg)) return ws.close(1008, 'config');
          if (!rc) return;
          const st = rc.limits(msg.maxW ?? hello.maxW, msg.maxH ?? hello.maxH, msg.maxFps ?? hello.maxFps);
          if (msg.maxW != null) hello.maxW = msg.maxW; if (msg.maxH != null) hello.maxH = msg.maxH; if (msg.maxFps != null) hello.maxFps = msg.maxFps;
          if (st) announce(st); return;
        }
        case 'stats': if (rc) rc.onStats(msg); return;
        case 'time': {
          if (!Number.isInteger(msg.id) || msg.id < 0) return text({ t: 'error', code: 'bad_input' });
          timeTimes = timeTimes.filter((t) => now() - t < 1000);
          if (timeTimes.length >= L.TIME_PER_S) return text({ t: 'error', code: 'rate_limited' });
          timeTimes.push(now());
          Promise.resolve(opOut({ op: 'time', gen, id: msg.id, clientTs: msg.clientTs })).catch(() => {}); return;
        }
        case 'ping': return text({ t: 'pong', id: msg.id, clientTs: msg.clientTs, serverTs: now() * 1000 });
        case 'udp': if (lane) lane.onApp(msg); return;
        // p58 U6: the unlock item is its own message family, never INPUT_T / videoItem / KEY_ALLOW (specs § 3).
        case 'unlock_begin': case 'unlock': case 'setup_verify': case 'setup_commit': case 'unlock_cancel': case 'unlock_status': case 'unlock_revoke': return onUnlock(msg);
        case 'fill_begin': case 'fill': case 'fill_status': return onFill(msg);
        default: if (INPUT_T.has(msg.t)) return onInput(msg);   // unknown t is ignored (forward compatible)
      }
    }

    // ---- lifecycle ----
    function cleanup(id) {
      if (id !== s.connId || dead) return false;
      dead = true;
      if (o.unlock) { try { o.unlock.endSession(s.connId); } catch (_) {} }   // p58 U6: disconnect cancels a pending unlock
      if (silentT) { clearT(silentT); silentT = null; }
      if (batchT) clearT(batchT); clearStall(); clearHeld(); stopRate(); if (emergency) clearT(emergency.t); emergency = null; keyframeWaiting = null;
      grants.clear();
      if (stream) { try { stream.close(); } catch (_) {} stream = null; }
      if (laneRetryT) { clearT(laneRetryT); laneRetryT = null; }
      if (captureT) { clearT(captureT); captureT = null; }
      if (lane) lane.close('ws_close');
      if (byMachine.get(m.id) === s) byMachine.delete(m.id);
      s.emit('close');
      return true;
    }
    s.cleanup = cleanup;
    s.destroy = () => { try { ws.close(4401, 'policy'); } catch (_) {} cleanup(s.connId); };
    // Replaced by a new open from the same device: Fallback (the old controller goes to JPEG, no reconnect), then close.
    s.replace = () => { text({ t: 'fallback', reason: 'replaced' }); try { ws.close(1000, 'replaced'); } catch (_) {} cleanup(s.connId); };
    s.state = () => ({ connId: s.connId, gen, epoch, readySeen, outstanding: charged(), emergency: emergency && emergency.grantId, watermark, lastSent,
      inputAllowed, mediaStopped: s.mediaStopped || null, grants: [...grants.keys()], helperUp, held: held(),
      rate: rc ? rc.rate() : null, rateSteps: rc ? rc.steps : 0, oversizedIdr, downscales,
      udp: lane ? { sid: lane.sid, state: lane.state(), ...lane.stats } : null, noVideo: noVideo.get(m.id) || 0, captureRestarts });
    s.rateTick = rateTick;
    ws.on('message', onMessage);
    armSilent();
    ws.on('close', () => cleanup(s.connId));
    ws.on('error', () => cleanup(s.connId));
    if (o.policy && o.policy.track) o.policy.track(ctx.req, s, ctx.policyCtx, m.id);
    return s;
  }

  return { PATH, handleUpgrade, gate, attach, session: (machineId) => byMachine.get(machineId) || null,
    cleanup: (connId) => { for (const s of byMachine.values()) if (s.connId === connId) return s.cleanup(connId); return false; } };
}

// Bridge GET /cmux/screen/info answer -> what a session needs. Bridge shape (lib/mac-screen.js info()):
// { view, control, displays: [{ index, id, x, y, w, h, scale }] (CG global points), canControl (AX trusted), focusSecure }.
// display = 1-based NSScreen index; a display not present throws (the session falls back).
// HMX-216 RD-AUTO-KEYS: focusEditable is true | false | null (unknown; an old Bridge or helper never says), never coerced to false.
function edOrNull(v) { return typeof v === 'boolean' ? v : null; }
function screenInfoFromBridge(b, display) {
  const list = b && Array.isArray(b.displays) ? b.displays : [];
  const d = list.find((x) => x && x.index === display) || list[display - 1];
  if (!d || !(d.w > 0) || !(d.h > 0)) throw new Error('display_gone');
  const scale = d.scale > 0 ? d.scale : 1;
  const nativeW = Math.round(d.w * scale), nativeH = Math.round(d.h * scale);
  return { displayId: d.id >>> 0, w: nativeW, h: nativeH, displayW: nativeW, displayH: nativeH, fps: 30,
    ptsW: d.w, ptsH: d.h, originX: d.x || 0, originY: d.y || 0, scale,
    axTrusted: b.canControl === true, control: b.control === true, focusSecure: !!b.focusSecure, focusEditable: edOrNull(b.focusEditable),
    ...(b.unlock && typeof b.unlock === 'object' ? { unlock: b.unlock } : {}) };
}

module.exports = { screenInfoFromBridge, createScreenWs, createDrain, validHello, HELLO_KEYS, validConfig, LIMITS, PATH };
