'use strict';
// Video Remote Desktop: the server-owned rate controller for the one viewer (§5.2, §12.3). Pure: no timers, no I/O.
// Every tick (500 ms) it reads what arrived since the last tick:
//   - drops: client Stats {fps, dropped} (per second) and the server's own admission drops vs frames sent;
//   - latency: server ack round trip (send -> cumulative ack), client g2gMsP50 and client rttMs (ping/pong), each
//     compared with its own minimum over the last 10 s.
// Congested (drops > 10 %, or any latency > 1.5 x its 10 s minimum and > minimum + 60 ms): at most once per 1 s, bitrate x 0.7; at the floor for that fps,
// fps 60 -> 30 -> 15; then resolution x 0.75 (IDR). Clean for 3 s: bitrate x 1.1 up to the cap; then fps up; then
// resolution up (IDR). Sharpness first: the clean step-up restores resolution first (IDR), then
// bitrate, then fps, so a stream that lost resolution to a burst gets it back on the first clean window. Ranges: start 4 Mbps at 30 fps at the client's pixel size (capped at native); floor 300 kbps
// at 15 fps; cap 20 Mbps at 60 fps (floor and cap scale with fps).
// Size hysteresis: a congested resolution step down holds the smaller size for screenRate.congestedResHoldMs
// (config/limits.js) before a clean window may restore it, so a link at the floor does not flip sizes every clean window.
const cfg = require('../config/limits');
const RATE = Object.freeze({
  START_KBPS: 4000, START_FPS: 30, FLOOR_KBPS_15: 300, CAP_KBPS_60: 20000,
  DOWN: 0.7, UP: 1.1, RES: 0.75, MIN_W: 640,   // below 640 px wide a Mac screen is unreadable (black at 140 px)
  TICK_MS: 500, CLEAN_MS: 3000, MIN_WINDOW_MS: 10000, DROP_FRAC: 0.10, LAT_X: 1.5,
  LAT_SLACK_MS: 60,          // latency must also exceed its minimum by this much: jitter on a fast link or a tunnel is not
                             // congestion (k220-P0: 20 ms tripped on tunnel ack jitter within 1-3 s of every session start)
  DOWN_MIN_MS: 1000,         // at most one congested step down per this long (k220-P0: x0.7 every 500 ms collapsed 4 Mbps in ~6 s)
  RES_HOLD_MAX_MS: 30000,    // repeated oversize downscales back off the resolution restore up to this hold
  OVERSIZE_RESET_MS: 60000,  // an oversize downscale this long after the last one starts the backoff again
});
const FPS_LADDER = [15, 30, 60];
const floorKbps = (fps) => (RATE.FLOOR_KBPS_15 * fps) / 15;
const capKbps = (fps) => (RATE.CAP_KBPS_60 * fps) / 60;
const even = (x) => Math.max(2, Math.round(x / 2) * 2);
const fin = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function createRateController(o = {}) {
  const now = o.now || Date.now;
  let ladder = [], base = { w: 0, h: 0 }, kbps = RATE.START_KBPS, fps = RATE.START_FPS, ri = 0;
  let cleanSince = now(), steps = 0, resHoldUntil = 0, oversizes = 0, lastOversize = -Infinity;
  let stFps = 0, stDropped = 0, sent = 0, drops = 0, lastDown = -Infinity;
  const resHoldMs = o.congestedResHoldMs != null ? o.congestedResHoldMs : cfg.get('screenRate', 'congestedResHoldMs');
  const lat = { ack: [], g2g: [], rtt: [] };    // [{t, v}] over the last 10 s
  const fresh = { ack: [], g2g: [], rtt: [] };  // values since the last tick

  let lastLim = [o.maxW, o.maxH, o.maxFps];
  function limits(maxW, maxH, maxFps) {
    lastLim = [maxW, maxH, maxFps];
    const nw = o.nativeW, nh = o.nativeH;
    const k = Math.min(1, (maxW || nw) / nw, (maxH || nh) / nh);
    base = { w: even(nw * k), h: even(nh * k) };
    ladder = FPS_LADDER.filter((f) => f <= (maxFps || 60));
    if (!ladder.includes(fps)) fps = ladder[ladder.length - 1];
    kbps = Math.min(capKbps(fps), Math.max(floorKbps(fps), kbps));
  }
  limits(o.maxW, o.maxH, o.maxFps);
  fps = Math.min(RATE.START_FPS, ladder[ladder.length - 1]);
  kbps = Math.min(capKbps(fps), RATE.START_KBPS);

  const canShrink = () => base.w * Math.pow(RATE.RES, ri + 1) >= RATE.MIN_W;
  const size = (i) => {
    let k = Math.pow(RATE.RES, i);
    if (base.w * k < RATE.MIN_W) k = Math.min(1, RATE.MIN_W / Math.max(1, base.w));   // never below the floor (a smaller client keeps its own size)
    return { w: even(base.w * k), h: even(base.h * k) };
  };
  const rate = () => ({ kbps: Math.round(kbps), fps, ...size(ri) });
  const step = (reason, idr, signal) => { steps++; const st = { ...rate(), reason, idr: !!idr }; if (signal) st.signal = signal; return st; };

  function note(kind, v) { if (!fin(v)) return; lat[kind].push({ t: now(), v }); fresh[kind].push(v); }
  function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; }
  /** null when clean, else which signal fired: {kind: 'ack'|'g2g'|'rtt'|'client'|'server' joined by '+', median, min
   *  (ms, of the first late latency signal, else null), cFrac, sFrac} -- numbers only, for the rate log line */
  function congested() {
    const t = now();
    const kinds = []; let lm = null, lmin = null;
    for (const k of Object.keys(lat)) {
      while (lat[k].length && t - lat[k][0].t > RATE.MIN_WINDOW_MS) lat[k].shift();
      if (!fresh[k].length || !lat[k].length) continue;
      const min = Math.min(...lat[k].map((x) => x.v));
      const v = median(fresh[k]);
      if (min > 0 && v > RATE.LAT_X * min && v - min > RATE.LAT_SLACK_MS) { kinds.push(k); if (lm == null) { lm = v; lmin = min; } }
      fresh[k] = [];
    }
    const cFrac = stFps + stDropped > 0 ? stDropped / (stFps + stDropped) : 0;
    const sFrac = sent + drops > 0 ? drops / (sent + drops) : 0;
    stFps = stDropped = sent = drops = 0;
    if (cFrac > RATE.DROP_FRAC) kinds.push('client');
    if (sFrac > RATE.DROP_FRAC) kinds.push('server');
    return kinds.length ? { kind: kinds.join('+'), median: lm, min: lmin, cFrac, sFrac } : null;
  }
  function down(sig) {
    const floor = floorKbps(fps);
    if (kbps > floor) { kbps = Math.max(floor, kbps * RATE.DOWN); return step('congested', false, sig); }
    const i = ladder.indexOf(fps);
    if (i > 0) { fps = ladder[i - 1]; kbps = Math.min(capKbps(fps), Math.max(floorKbps(fps), kbps)); return step('congested', false, sig); }
    if (canShrink()) { ri++; resHoldUntil = Math.max(resHoldUntil, now() + resHoldMs); return step('congested', true, sig); }
    return null;                                   // at the floor already
  }
  function up(t) {
    if (ri > 0 && t >= resHoldUntil) { ri--; return step('clean', true); }   // resolution first: it is what looks sharp
    const cap = capKbps(fps);
    if (kbps < cap) { kbps = Math.min(cap, kbps * RATE.UP); return step('clean'); }
    const i = ladder.indexOf(fps);
    if (i < ladder.length - 1) { fps = ladder[i + 1]; return step('clean'); }
    return null;                                   // at the cap (or holding resolution after an oversize IDR)
  }
  return {
    rate,
    /** resolution steps below the client size (0 = full size) */
    get resSteps() { return ri; },
    get kbps() { return Math.round(kbps); },
    get steps() { return steps; },
    /** client {t:"stats"} body */
    onStats(m) {
      if (!m) return;
      if (fin(m.fps) && fin(m.dropped)) { stFps += m.fps; stDropped += m.dropped; }
      note('g2g', m.g2gMsP50); note('rtt', m.rttMs);
    },
    noteAckRtt(ms) { note('ack', ms); },
    noteSent() { sent++; },
    noteDrop() { drops++; },
    /** client Config: new size / fps limits; returns a step when the rate changed */
    limits(maxW, maxH, maxFps) { const b = JSON.stringify(rate()); limits(maxW, maxH, maxFps); return JSON.stringify(rate()) === b ? null : step('config', true); },
    /** p57 Q2: the captured display's native px changed (fit: the helper's virtual display). Same client limits;
     *  returns a step when the rate changed, else null. */
    native(w, h) {
      if (!(w > 0) || !(h > 0) || (w === o.nativeW && h === o.nativeH)) return null;
      const b = JSON.stringify(rate()); o.nativeW = w; o.nativeH = h; limits(...lastLim);
      return JSON.stringify(rate()) === b ? null : step('native', true);
    },
    /** oversize IDR (§16.1): resolution x 0.75 now, regardless of the clean/congested timers */
    downscale() {
      const t = now();
      oversizes = t - lastOversize > RATE.OVERSIZE_RESET_MS ? 1 : oversizes + 1;
      lastOversize = t;
      resHoldUntil = t + Math.min(RATE.RES_HOLD_MAX_MS, RATE.CLEAN_MS * Math.pow(2, oversizes - 1));
      if (canShrink()) ri++;
      cleanSince = t; return step('downscale', true);
    },
    /** every TICK_MS; returns the step taken or null */
    tick() {
      const t = now();
      const sig = congested();
      if (sig) {
        cleanSince = t;
        if (t - lastDown < RATE.DOWN_MIN_MS) return null;   // still congested: the clean timer restarts, no second step yet
        lastDown = t; return down(sig);
      }
      if (t - cleanSince >= RATE.CLEAN_MS) { cleanSince = t; return up(t); }
      return null;
    },
  };
}

module.exports = { createRateController, RATE, floorKbps, capKbps };
