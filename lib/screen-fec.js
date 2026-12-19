'use strict';
// p57 RD-3: Remote Desktop video over UDP, the pure part. Splits one helper packet (42-byte header + payload,
// lib/screen-stream.js) into datagrams with Reed-Solomon parity per group, and puts it back together on the far side.
// No sockets, no crypto, no clock of its own: the UDP lane (sealing, hello, fallback) wraps this.
//
// Datagram (before sealing), all big endian:
//   0  u8  v = 1
//   1  u8  flags: bit0 keyframe (copied from the helper packet's flags bit0), bit7 parity
//   2  u8  k: data shards per group (the last group of a frame may hold fewer)
//   3  u8  m: parity shards per group
//   4  u32 frameNo: per-lane counter, one per helper packet
//   8  u32 frameLen: bytes of the helper packet
//  12  u16 index: data -> shard index in the frame; parity -> group * m + r
//  14  u16 shardBytes S: data bytes per full shard (shards = ceil(frameLen / S); the last one is shorter)
//  16  payload: a data shard, or parity of length = the longest data shard of its group
//
// FEC: systematic Reed-Solomon over GF(2^8), polynomial 0x11d. Parity r of a group with kg data shards:
//   P_r = sum_j c(r, j) * D_j,  c(r, j) = 1 / (x_r XOR y_j),  x_r = 255 - r,  y_j = j  (Cauchy; any kg of kg+m decode)
// Shorter shards are zero padded for the sum. Any m losses per group recover.
const { LIMITS } = require('../config/limits');

const V = 1;
const HDR = 16;
const F_KEY = 0x01;
const F_PARITY = 0x80;

// ---- GF(2^8) ----
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => { let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; })();
const gmul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const ginv = (a) => { if (a === 0) throw new Error('gf_inv_zero'); return EXP[255 - LOG[a]]; };
const coef = (r, j) => ginv((255 - r) ^ j);

function mulAdd(dst, src, c) {        // dst ^= c * src (src may be shorter: zero padded)
  if (c === 0) return;
  if (c === 1) { for (let i = 0; i < src.length; i++) dst[i] ^= src[i]; return; }
  const lc = LOG[c];
  for (let i = 0; i < src.length; i++) { const s = src[i]; if (s) dst[i] ^= EXP[lc + LOG[s]]; }
}

// Invert an n x n matrix (array of Uint8Array rows) over GF(2^8). Throws when singular.
function invert(a) {
  const n = a.length;
  const m = a.map((row, i) => { const r = new Uint8Array(2 * n); r.set(row); r[n + i] = 1; return r; });
  for (let c = 0; c < n; c++) {
    let p = c; while (p < n && m[p][c] === 0) p++;
    if (p === n) throw new Error('fec_singular');
    if (p !== c) { const t = m[p]; m[p] = m[c]; m[c] = t; }
    const iv = ginv(m[c][c]);
    for (let j = 0; j < 2 * n; j++) m[c][j] = gmul(m[c][j], iv);
    for (let r = 0; r < n; r++) if (r !== c && m[r][c]) { const f = m[r][c]; for (let j = 0; j < 2 * n; j++) m[r][j] ^= gmul(f, m[c][j]); }
  }
  return m.map((r) => r.slice(n));
}

const shardLen = (frameLen, S, i) => Math.min(S, frameLen - i * S);
const groupData = (shards, k, g) => Math.min(k, shards - g * k);

function header(h) {
  const b = Buffer.alloc(HDR);
  b[0] = V; b[1] = (h.keyframe ? F_KEY : 0) | (h.parity ? F_PARITY : 0); b[2] = h.k; b[3] = h.m;
  b.writeUInt32BE(h.frameNo >>> 0, 4); b.writeUInt32BE(h.frameLen >>> 0, 8);
  b.writeUInt16BE(h.index, 12); b.writeUInt16BE(h.S, 14);
  return b;
}

function parseDatagram(d) {
  if (!d || d.length < HDR || d[0] !== V) return null;
  return { keyframe: (d[1] & F_KEY) !== 0, parity: (d[1] & F_PARITY) !== 0, k: d[2], m: d[3], frameNo: d.readUInt32BE(4),
    frameLen: d.readUInt32BE(8), index: d.readUInt16BE(12), S: d.readUInt16BE(14), payload: d.subarray(HDR) };
}

/** Sender: packetize(helperPacket) -> datagrams for one frame, data of each group then its parity. */
function createFecSender(o = {}) {
  const L = { ...LIMITS.screenUdp, ...(o.limits || {}) };
  let frameNo = (o.firstFrameNo || 0) >>> 0;
  function packetize(packet, opts = {}) {
    const p = Buffer.from(packet);
    if (!p.length || p.length > L.maxFrameBytes) throw new Error('fec_frame_size');
    const keyframe = opts.keyframe !== undefined ? !!opts.keyframe : (p.length > 1 && (p[1] & 1) === 1);
    const k = L.groupData, m = keyframe ? L.groupParityKey : L.groupParity, S = L.shardBytes;
    const shards = Math.ceil(p.length / S);
    if (shards > 0xffff || Math.ceil(shards / k) * m > 0xffff) throw new Error('fec_frame_size');
    const no = frameNo; frameNo = (frameNo + 1) >>> 0;
    const out = [];
    const base = { keyframe, k, m, frameNo: no, frameLen: p.length, S };
    for (let g = 0; g * k < shards; g++) {
      const kg = groupData(shards, k, g);
      const data = [];
      for (let j = 0; j < kg; j++) {
        const i = g * k + j;
        const d = p.subarray(i * S, i * S + shardLen(p.length, S, i));
        data.push(d);
        out.push(Buffer.concat([header({ ...base, parity: false, index: i }), d]));
      }
      const plen = data[0].length;          // only the frame's last shard is short, so shard 0 of the group is longest
      for (let r = 0; r < m; r++) {
        const par = Buffer.alloc(plen);
        for (let j = 0; j < kg; j++) mulAdd(par, data[j], coef(r, j));
        out.push(Buffer.concat([header({ ...base, parity: true, index: g * m + r }), par]));
      }
    }
    return out;
  }
  return { packetize, get nextFrameNo() { return frameNo; } };
}

// u32 serial arithmetic: a - b as a signed 32-bit distance.
const dist = (a, b) => ((a - b) | 0);

/**
 * Receiver: push(datagram, nowMs) and tick(nowMs) return events in frame order:
 *   { type: 'frame', frameNo, keyframe, packet }   (packet = the helper packet, byte equal to what was sent)
 *   { type: 'lost', frameNo }                      (caller acks it as processed and asks a keyframe over the WS)
 */
function createFecReceiver(o = {}) {
  const L = { ...LIMITS.screenUdp, ...(o.limits || {}) };
  const pending = new Map();         // frameNo -> frame state
  const done = new Map();            // frameNo -> event, complete but waiting behind an earlier frame
  let next = null;                   // next frameNo to deliver
  const stats = { datagrams: 0, bad: 0, late: 0, dup: 0, recovered: 0, frames: 0, lost: 0 };

  function valid(h, len) {
    if (h.k < 1 || h.k > L.maxGroupData || h.m > L.maxGroupParity) return false;
    if (h.frameLen < 1 || h.frameLen > L.maxFrameBytes || h.S < 1) return false;
    const shards = Math.ceil(h.frameLen / h.S), groups = Math.ceil(shards / h.k);
    if (shards > 0xffff) return false;
    if (!h.parity) return h.index < shards && len === shardLen(h.frameLen, h.S, h.index);
    if (h.m === 0 || h.index >= groups * h.m) return false;
    const g = Math.floor(h.index / h.m);
    return len === shardLen(h.frameLen, h.S, g * h.k);
  }

  function frameOf(h, now) {
    let f = pending.get(h.frameNo);
    if (!f) {
      const shards = Math.ceil(h.frameLen / h.S);
      f = { frameNo: h.frameNo, keyframe: h.keyframe, k: h.k, m: h.m, S: h.S, frameLen: h.frameLen, shards,
        data: new Array(shards).fill(null), have: 0, parity: new Map(), firstAt: now };
      pending.set(h.frameNo, f);
      return f;
    }
    if (f.keyframe !== h.keyframe || f.k !== h.k || f.m !== h.m || f.S !== h.S || f.frameLen !== h.frameLen) return null;
    return f;
  }

  function tryRecover(f, g) {
    const kg = groupData(f.shards, f.k, g), base = g * f.k;
    const missing = [];
    for (let j = 0; j < kg; j++) if (!f.data[base + j]) missing.push(j);
    if (!missing.length) return;
    const par = [];
    for (let r = 0; r < f.m && par.length < missing.length; r++) { const p = f.parity.get(g * f.m + r); if (p) par.push([r, p]); }
    if (par.length < missing.length) return;
    // Rows: every present data shard (unit row) + the parity rows used; solve for all kg data shards.
    const rows = [], src = [];
    for (let j = 0; j < kg; j++) if (f.data[base + j]) { const r = new Uint8Array(kg); r[j] = 1; rows.push(r); src.push(f.data[base + j]); }
    for (const [r, p] of par) { const row = new Uint8Array(kg); for (let j = 0; j < kg; j++) row[j] = coef(r, j); rows.push(row); src.push(p); }
    const inv = invert(rows);
    const plen = shardLen(f.frameLen, f.S, base);
    for (const j of missing) {
      const out = new Uint8Array(plen);
      for (let t = 0; t < kg; t++) mulAdd(out, src[t], inv[j][t]);
      f.data[base + j] = Buffer.from(out.buffer, 0, shardLen(f.frameLen, f.S, base + j));
      f.have++; stats.recovered++;
    }
  }

  function complete(f) {
    pending.delete(f.frameNo);
    stats.frames++;
    done.set(f.frameNo, { at: f.firstAt, ev: { type: 'frame', frameNo: f.frameNo, keyframe: f.keyframe, packet: Buffer.concat(f.data, f.frameLen) } });
  }

  function lose(no, out) { pending.delete(no); done.delete(no); stats.lost++; out.push({ type: 'lost', frameNo: no }); }

  function drain(now, out) {
    for (;;) {
      if (next === null) return out;
      const d = done.get(next);
      if (d) { done.delete(next); out.push(d.ev); next = (next + 1) >>> 0; continue; }
      // `next` is incomplete or never seen. Give up on it when it timed out, when a later frame waited a full
      // timeout behind it, or when too many frames are held.
      let ahead = 0, oldest = Infinity;
      for (const m of [pending, done]) for (const [no, v] of m) if (dist(no, next) > 0) { ahead = Math.max(ahead, dist(no, next)); oldest = Math.min(oldest, v.firstAt ?? v.at); }
      const f = pending.get(next);
      const expired = (f && now - f.firstAt >= L.frameTimeoutMs) || (now - oldest >= L.frameTimeoutMs) || ahead >= L.maxFramesInFlight;
      if (!expired || (!f && !ahead)) return out;
      lose(next, out); next = (next + 1) >>> 0;
    }
  }

  function push(d, now) {
    const out = [];
    stats.datagrams++;
    const h = parseDatagram(d);
    if (!h || !valid(h, h.payload.length)) { stats.bad++; return drain(now, out); }
    if (next === null) next = h.frameNo;
    if (dist(h.frameNo, next) < 0 || done.has(h.frameNo)) { stats.late++; return drain(now, out); }
    const f = frameOf(h, now);
    if (!f) { stats.bad++; return drain(now, out); }
    const g = h.parity ? Math.floor(h.index / f.m) : Math.floor(h.index / f.k);
    if (h.parity) {
      if (f.parity.has(h.index)) stats.dup++; else f.parity.set(h.index, Buffer.from(h.payload));
    } else if (f.data[h.index]) stats.dup++;
    else { f.data[h.index] = Buffer.from(h.payload); f.have++; }
    if (f.have < f.shards) tryRecover(f, g);
    if (f.have === f.shards) complete(f);
    return drain(now, out);
  }

  return { push, tick: (now) => drain(now, []), stats, get next() { return next; }, get held() { return pending.size + done.size; } };
}

module.exports = { createFecSender, createFecReceiver, parseDatagram, HDR, _gf: { gmul, ginv, coef, invert } };
