'use strict';
// p57 RD-3: the UDP lane for Remote Desktop video on the direct path (spec 6.4.1). A lane belongs to one screen
// WebSocket that came through the door (lib/lan-door.js, scope rd). It holds no credential of its own: it lives
// inside the door session (onClose) and the screen socket (lib/screen-ws.js), and ends with either.
//
// Sealed datagram, all big endian:
//   0  u32 sid       lane id from the offer
//   4  u64 counter   per direction; bit 63 set = app -> Bridge, clear = Bridge -> app (one key, nonces never repeat)
//  12  ...           AES-256-GCM ciphertext (no AAD), then the 16-byte tag
// nonce = sid (4) || counter (8). Plaintext is either a FEC datagram (lib/screen-fec.js, byte 0 = 1) or a control
// message: 00 48 <kind> (kind 1 = hello app -> Bridge, 2 = hello answer Bridge -> app). AAD: none.
// The offer's key is base64url without padding (lead ruling, RD3 wire contract).
// Each receiver keeps a replay window of LIMITS.screenUdp.replayWindow counters.
//
// Flow: offer {t:'udp', v:1, port, sid, key} on the WS -> app sends sealed hellos -> the first valid one from the WS
// peer IP binds the lane (answered with a hello-ack) -> app sends {t:'udp', state:'up'} on the WS -> video (type 1)
// moves to the lane from the next keyframe. Cursor, heartbeat, meta, acks stay on the WS. Any end of the lane is
// one `screen-udp: down reason=` line; the key is dropped and never logged.
const dgram = require('dgram');
const crypto = require('crypto');
const { LIMITS } = require('../config/limits');
const { createFecSender } = require('./screen-fec');

const SEAL_HDR = 12, TAG = 16;
const DIR_APP = 0x80000000;                // counter high word bit 31: app -> Bridge
const TWO32 = 0x100000000;
const CTRL = 0, CTRL_TAG = 0x48, K_HELLO = 1, K_HELLO_ACK = 2;
const controlPlain = (kind) => Buffer.from([CTRL, CTRL_TAG, kind]);

function nonceOf(sid, hi, lo) {
  const n = Buffer.alloc(12);
  n.writeUInt32BE(sid >>> 0, 0); n.writeUInt32BE(hi >>> 0, 4); n.writeUInt32BE(lo >>> 0, 8);
  return n;
}
/** counter: a Number (< 2^53, direction bit not included); app: true sets bit 63. */
function seal(key, sid, counter, plain, app = false) {
  const hi = (Math.floor(counter / TWO32) | (app ? DIR_APP : 0)) >>> 0, lo = counter >>> 0;
  const n = nonceOf(sid, hi, lo);
  const c = crypto.createCipheriv('aes-256-gcm', key, n);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([n, body, c.getAuthTag()]);
}
/** -> { sid, app, counter, plain } or null when it does not open. */
function openSealed(key, d) {
  if (!d || d.length < SEAL_HDR + TAG) return null;
  const sid = d.readUInt32BE(0), hi = d.readUInt32BE(4), lo = d.readUInt32BE(8);
  try {
    const c = crypto.createDecipheriv('aes-256-gcm', key, d.subarray(0, SEAL_HDR));
    c.setAuthTag(d.subarray(d.length - TAG));
    const plain = Buffer.concat([c.update(d.subarray(SEAL_HDR, d.length - TAG)), c.final()]);
    return { sid, app: (hi & DIR_APP) !== 0, counter: (hi & 0x7fffffff) * TWO32 + lo, plain };
  } catch (_) { return null; }
}

/** Sliding replay window over counters: check(c) before opening, mark(c) after a datagram opened. */
function createReplayWindow(size = LIMITS.screenUdp.replayWindow) {
  const seen = new Uint8Array(size);
  let top = -1;
  return {
    check(c) { return c > top || (c > top - size && !seen[c % size]); },
    mark(c) {
      if (c > top) { for (let x = Math.max(top + 1, c - size + 1); x <= c; x++) seen[x % size] = 0; top = c; }
      seen[c % size] = 1;
    },
  };
}

const normIp = (a) => String(a || '').replace(/^::ffff:/i, '').toLowerCase();
const REASON = /^[a-z0-9_]{1,32}$/;

/**
 * o: { hosts() -> addresses to bind (server.js: the door's bound addresses), limits, log, now, setT, clearT,
 *      randomBytes (tests: fixed key/sid) }
 */
function createScreenUdp(o = {}) {
  const L = { ...LIMITS.screenUdp, ...(o.limits || {}) };
  const log = o.log || ((m) => console.log(m));
  const now = o.now || Date.now;
  const setT = o.setT || setTimeout, clearT = o.clearT || clearTimeout;
  const rnd = o.randomBytes || crypto.randomBytes;
  const unref = (t) => { if (t && t.unref) t.unref(); return t; };
  const socks = [];                 // { host, sock }
  let port = null, opening = null;
  const lanes = new Map();          // sid -> lane
  const stats = { bad: 0, replay: 0, datagramsOut: 0, lanes: 0 };
  let badLogAt = -Infinity;

  function bad(lane, why) {
    stats.bad++; if (why === 'replay') stats.replay++;
    if (lane) { lane.stats.bad++; if (why === 'replay') lane.stats.replay++; }
    if (now() - badLogAt >= 5000) { badLogAt = now(); log(`screen-udp: bad n=${stats.bad} reason=${why}`); }
  }

  async function ensure() {
    if (port) return true;
    if (opening) return opening;
    opening = (async () => {
      let hosts = [];
      try { hosts = (o.hosts ? o.hosts() : []) || []; } catch (_) { hosts = []; }
      let p = 0;
      for (const host of hosts) {
        const sock = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
        try {
          await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(p, host, () => { sock.removeListener('error', reject); resolve(); }); });
        } catch (_) { try { sock.close(); } catch (__) {} continue; }
        if (!p) p = sock.address().port;
        sock.on('error', () => {});
        sock.on('message', (msg, rinfo) => onDatagram(sock, msg, rinfo));
        socks.push({ host, sock });
      }
      if (!socks.length) return false;
      port = p;
      return true;
    })().finally(() => { opening = null; });
    return opening;
  }
  function closeIdle() {
    if (lanes.size || opening) return;
    for (const s of socks.splice(0)) { try { s.sock.close(); } catch (_) {} }
    port = null;
  }

  function onDatagram(sock, d, rinfo) {
    if (!d || d.length < SEAL_HDR + TAG) return bad(null, 'short');
    const lane = lanes.get(d.readUInt32BE(0));
    if (!lane) return bad(null, 'sid');
    lane.onDatagram(sock, d, rinfo);
  }

  function newSid() {
    for (;;) { const s = rnd(4).readUInt32BE(0); if (s && !lanes.has(s)) return s; }
  }

  /**
   * ds: the door session of the screen socket (lan-door sessionFor(req)); null (tunnel) -> no lane, ever.
   * hooks: { text(obj) (WS), onUp(lane), onEnd(lane, reason, { wasUp, retry }) }
   * -> lane | null
   */
  async function offer(ds, hooks = {}) {
    if (!ds || ds.scope !== 'rd' || !ds.peer || typeof ds.onClose !== 'function') return null;
    if (!(await ensure())) return null;
    const sid = newSid();
    let key = rnd(32);
    let state = 'offered', bound = null, waitKey = false, outCounter = 0, offDoor = null, ended = false;
    const replay = createReplayWindow(L.replayWindow);
    const fec = createFecSender({ limits: o.limits });
    const sent = [];                  // [time, frameNo] sent on the lane in the loss window
    const lost = [];                  // [time] app-reported lost frames in the window
    let lastLost = null, streak = 0;
    const lane = { sid, stats: { bad: 0, replay: 0, frames: 0, datagrams: 0, lost: 0 } };
    lanes.set(sid, lane); stats.lanes++;
    const helloT = unref(setT(() => { if (state !== 'up') end('hello_timeout', true); }, L.udpHelloMs));

    function out(plain) {
      if (!bound || !key) return;
      const d = seal(key, sid, outCounter++, plain, false);
      stats.datagramsOut++; lane.stats.datagrams++;
      try { bound.sock.send(d, bound.port, bound.address); } catch (_) {}
    }
    function end(reason, retry) {
      if (ended) return;
      ended = true;
      const wasUp = state === 'up';
      state = 'closed'; key = null; bound = null;           // key dropped
      clearT(helloT);
      if (offDoor) { try { offDoor(); } catch (_) {} offDoor = null; }
      lanes.delete(sid);
      log(`screen-udp: down reason=${reason}`);
      if (hooks.text) { try { hooks.text({ t: 'udp', state: 'down', sid, reason }); } catch (_) {} }
      if (hooks.onEnd) { try { hooks.onEnd(lane, reason, { wasUp, retry: !!retry }); } catch (_) {} }
      closeIdle();
    }

    lane.offerMsg = () => ({ t: 'udp', v: 1, port, sid, key: key ? key.toString('base64url') : null });
    lane.state = () => state;
    lane.isUp = () => state === 'up' && !waitKey;
    lane.onDatagram = (sock, d, rinfo) => {
      if (ended) return bad(null, 'closed');
      const hi = d.readUInt32BE(4);
      if (!(hi & DIR_APP)) return bad(lane, 'dir');
      const c = (hi & 0x7fffffff) * TWO32 + d.readUInt32BE(8);
      if (!replay.check(c)) return bad(lane, 'replay');
      const r = openSealed(key, d);
      if (!r) return bad(lane, 'open');
      replay.mark(c);
      const pl = r.plain;
      if (pl.length < 3 || pl[0] !== CTRL || pl[1] !== CTRL_TAG) return bad(lane, 'kind');
      if (pl[2] !== K_HELLO) return;                              // unknown control kind: ignored (forward compatible)
      if (!bound) {
        if (normIp(rinfo.address) !== normIp(ds.peer)) return bad(lane, 'peer');
        bound = { sock, address: rinfo.address, port: rinfo.port };
        if (state === 'offered') state = 'bound';
      } else if (bound.address !== rinfo.address || bound.port !== rinfo.port) return bad(lane, 'peer');
      out(controlPlain(K_HELLO_ACK));                             // every valid hello is answered (app retries)
    };
    /** WS {t:'udp', ...} from the app. */
    lane.onApp = (m) => {
      if (ended || !m || (m.sid !== undefined && m.sid !== sid)) return;
      if (m.state === 'up') {
        if (state !== 'bound') return end('not_bound', true);
        state = 'up'; waitKey = true; clearT(helloT);
        log('screen-udp: up reason=hello');
        if (hooks.onUp) { try { hooks.onUp(lane); } catch (_) {} }
        return;
      }
      if (m.state === 'down') return end('app_' + (REASON.test(String(m.reason || '')) ? m.reason : 'down'), true);
      if (m.state === 'lost' && state === 'up' && Number.isInteger(m.frameNo)) return noteLost(m.frameNo);
    };
    function prune(t) {
      while (sent.length && t - sent[0][0] > L.udpLossWindowMs) sent.shift();
      while (lost.length && t - lost[0] > L.udpLossWindowMs) lost.shift();
    }
    function noteLost(frameNo) {
      const t = now();
      lane.stats.lost++; lost.push(t); prune(t);
      streak = lastLost !== null && ((frameNo - lastLost) >>> 0) === 1 ? streak + 1 : 1;
      lastLost = frameNo >>> 0;
      if (streak >= L.udpLostStreak) return end('lost_streak', true);
      if (sent.length >= 20 && (lost.length * 100) / sent.length > L.udpLossDownPct) return end('loss', true);
    }
    /** Video (type 1) helper packet -> true when it went on the lane; false = the caller sends it on the WS. */
    lane.send = (p) => {
      if (ended || state !== 'up' || !bound) return false;
      if (waitKey) { if (!(p.length > 1 && (p[1] & 1) === 1)) return false; waitKey = false; }
      let ds2;
      const frameNo = fec.nextFrameNo;
      try { ds2 = fec.packetize(p); } catch (_) { return false; }
      for (const d of ds2) out(d);
      const t = now(); sent.push([t, frameNo]); prune(t); lane.stats.frames++;
      return true;
    };
    lane.close = (reason) => end(reason, false);
    lane.down = (reason) => end(reason, true);

    offDoor = ds.onClose(() => end('door_closed', false));
    if (ended) return null;
    return lane;
  }

  return { offer, port: () => port, stats: () => ({ ...stats, live: lanes.size, open: !!port }), stop: () => { for (const l of [...lanes.values()]) l.close('stop'); closeIdle(); } };
}

module.exports = { createScreenUdp, seal, openSealed, createReplayWindow, controlPlain, DIR_APP, K_HELLO, K_HELLO_ACK, SEAL_HDR, TAG };
