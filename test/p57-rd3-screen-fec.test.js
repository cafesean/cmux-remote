'use strict';
// p57 RD-3 first slice: lib/screen-fec.js packetizer + Reed-Solomon FEC (pure, no sockets).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createFecSender, createFecReceiver, parseDatagram, HDR, _gf } = require('../lib/screen-fec');
const { encodePacket } = require('../lib/screen-stream');
const { LIMITS } = require('../config/limits');

const U = LIMITS.screenUdp;
// A helper packet as lib/screen-stream.js frames it: type 1 video, flags bit0 = keyframe.
function videoPacket(bytes, { keyframe = false, seq = 1 } = {}) {
  return encodePacket({ type: 1, flags: keyframe ? 1 : 0, gen: 7, seq, captureTs: 1000, grantId: seq }, crypto.randomBytes(bytes));
}
const frames = (evs) => evs.filter((e) => e.type === 'frame');

test('datagrams fit the MTU budget and carry the header', () => {
  const s = createFecSender();
  const p = videoPacket(50000);
  const ds = s.packetize(p);
  for (const d of ds) assert.ok(d.length <= HDR + U.shardBytes, 'datagram ' + d.length);
  assert.ok(HDR + U.shardBytes + 28 <= 1200, 'sealed datagram must fit 1200 bytes');
  const shards = Math.ceil(p.length / U.shardBytes), groups = Math.ceil(shards / U.groupData);
  assert.strictEqual(ds.length, shards + groups * U.groupParity);
});

test('no loss: frame arrives byte equal', () => {
  const s = createFecSender(), r = createFecReceiver();
  const p = videoPacket(30000);
  const out = s.packetize(p).flatMap((d) => r.push(d, 0));
  assert.deepStrictEqual(frames(out).map((e) => e.packet.equals(p)), [true]);
  assert.strictEqual(r.stats.recovered, 0);
});

test('loss of m packets in every group recovers (data and parity mixed)', () => {
  const s = createFecSender(), r = createFecReceiver();
  const p = videoPacket(60000);
  const ds = s.packetize(p);
  // Drop exactly m datagrams per group: every datagram after shard 0 until m are gone (data or parity).
  const groupOf = (h) => Math.floor(h.index / (h.parity ? h.m : h.k));
  const dropped = new Map();
  const keep = ds.filter((d) => {
    const h = parseDatagram(d), g = groupOf(h), n = dropped.get(g) || 0;
    if (!h.parity && h.index % h.k === 0) return true;
    if (n < U.groupParity) { dropped.set(g, n + 1); return false; }
    return true;
  });
  assert.strictEqual(ds.length - keep.length, dropped.size * U.groupParity);
  const out = keep.flatMap((d) => r.push(d, 0));
  assert.strictEqual(frames(out).length, 1);
  assert.ok(frames(out)[0].packet.equals(p));
  assert.ok(r.stats.recovered > 0);
});

test('losing all k data shards of a group recovers when k <= m (any k of k+m)', () => {
  const lim = { groupData: 3, groupParity: 3, groupParityKey: 3 };
  const s = createFecSender({ limits: lim }), r = createFecReceiver({ limits: lim });
  const p = videoPacket(4000);
  const ds = s.packetize(p).filter((d) => parseDatagram(d).parity || parseDatagram(d).index >= 3);   // group 0 data gone
  const out = ds.flatMap((d) => r.push(d, 0));
  assert.ok(frames(out)[0].packet.equals(p));
});

test('the short last shard recovers to its true length', () => {
  const s = createFecSender(), r = createFecReceiver();
  const p = videoPacket(U.shardBytes * 12 + 17 - 42);
  const ds = s.packetize(p);
  const lastData = ds.filter((d) => !parseDatagram(d).parity).pop();
  const out = ds.filter((d) => d !== lastData).flatMap((d) => r.push(d, 0));
  assert.ok(frames(out)[0].packet.equals(p));
});

test('m + 1 losses in a group: frame lost after the timeout, never a wrong frame', () => {
  const s = createFecSender(), r = createFecReceiver();
  const p = videoPacket(20000);
  const ds = s.packetize(p).slice(U.groupParity + 1);   // first group: m + 1 data shards gone
  const out = ds.flatMap((d) => r.push(d, 0));
  assert.strictEqual(frames(out).length, 0);
  assert.deepStrictEqual(r.tick(U.frameTimeoutMs - 1), []);
  assert.deepStrictEqual(r.tick(U.frameTimeoutMs), [{ type: 'lost', frameNo: 0 }]);
});

test('ordering: frames delivered in frame order whatever the datagram order', () => {
  const s = createFecSender(), r = createFecReceiver();
  const ps = [videoPacket(3000, { seq: 1 }), videoPacket(9000, { seq: 2 }), videoPacket(500, { seq: 3 })];
  const ds = ps.flatMap((p) => s.packetize(p));
  // Deterministic shuffle within the burst (reverse, then swap pairs).
  const mixed = ds.slice().reverse();
  for (let i = 0; i + 1 < mixed.length; i += 2) [mixed[i], mixed[i + 1]] = [mixed[i + 1], mixed[i]];
  const r0 = createFecReceiver();
  r0.push(ds[0], 0);                                   // first datagram seen sets the start frame
  const out = mixed.flatMap((d) => r0.push(d, 0));
  assert.deepStrictEqual(frames(out).map((e) => e.frameNo), [0, 1, 2]);
  frames(out).forEach((e, i) => assert.ok(e.packet.equals(ps[i])));
  void r;
});

test('ordering: a later complete frame waits behind a lost one, then both events in order', () => {
  const s = createFecSender(), r = createFecReceiver();
  const a = s.packetize(videoPacket(20000)), b = s.packetize(videoPacket(1000));
  r.push(a[a.length - 1], 0);                          // frame 0: one parity only, never completes
  const out1 = b.flatMap((d) => r.push(d, 10));
  assert.deepStrictEqual(out1, []);                    // frame 1 complete but held
  const out2 = r.tick(10 + U.frameTimeoutMs);
  assert.deepStrictEqual(out2.map((e) => e.type + e.frameNo), ['lost0', 'frame1']);
});

test('late and duplicate datagrams are dropped, not delivered twice', () => {
  const s = createFecSender(), r = createFecReceiver();
  const ds = s.packetize(videoPacket(2000));
  const out = ds.flatMap((d) => r.push(d, 0));
  assert.strictEqual(frames(out).length, 1);
  const late = r.stats.late;                           // trailing parity after completion already counts as late
  assert.deepStrictEqual(r.push(ds[0], 1), []);
  assert.strictEqual(r.stats.late, late + 1);
  const r2 = createFecReceiver();
  r2.push(ds[0], 0); r2.push(ds[0], 0);
  assert.strictEqual(r2.stats.dup, 1);
});

test('keyframe flag: from the helper packet, on every datagram, on the frame, more parity', () => {
  const s = createFecSender(), r = createFecReceiver();
  const kp = videoPacket(30000, { keyframe: true }), dp = videoPacket(30000);
  const kd = s.packetize(kp), dd = s.packetize(dp);
  assert.ok(kd.every((d) => parseDatagram(d).keyframe));
  assert.ok(dd.every((d) => !parseDatagram(d).keyframe));
  assert.strictEqual(parseDatagram(kd[0]).m, U.groupParityKey);
  assert.strictEqual(parseDatagram(dd[0]).m, U.groupParity);
  const out = frames([...kd, ...dd].flatMap((d) => r.push(d, 0)));
  assert.deepStrictEqual(out.map((e) => e.keyframe), [true, false]);
});

test('bad datagrams are refused: version, sizes, mismatched frame fields', () => {
  const s = createFecSender(), r = createFecReceiver();
  const ds = s.packetize(videoPacket(5000));
  const bad = [Buffer.alloc(4), Buffer.concat([Buffer.from([2]), ds[0].subarray(1)]), ds[0].subarray(0, ds[0].length - 1)];
  const big = Buffer.from(ds[0]); big.writeUInt32BE(U.maxFrameBytes + 1, 8);
  const otherLen = Buffer.from(ds[1]); otherLen.writeUInt32BE(ds[1].readUInt32BE(8) + 0, 8); otherLen[2] = 9;   // k differs
  for (const d of [...bad, big]) assert.deepStrictEqual(r.push(d, 0), []);
  r.push(ds[0], 0); r.push(otherLen, 0);
  assert.strictEqual(r.stats.bad, 5);
});

test('too many frames held: oldest declared lost without waiting', () => {
  const s = createFecSender(), r = createFecReceiver();
  const first = s.packetize(videoPacket(20000));
  r.push(first[first.length - 1], 0);                  // frame 0 never completes
  let out = [];
  for (let i = 1; i <= U.maxFramesInFlight; i++) out = out.concat(s.packetize(videoPacket(800)).flatMap((d) => r.push(d, 0)));
  assert.strictEqual(out[0].type, 'lost');
  assert.strictEqual(out[0].frameNo, 0);
  assert.deepStrictEqual(frames(out).map((e) => e.frameNo), Array.from({ length: U.maxFramesInFlight }, (_, i) => i + 1));
});

test('GF(2^8): Cauchy rows invert, inverse is exact', () => {
  for (let a = 1; a < 256; a++) assert.strictEqual(_gf.gmul(a, _gf.ginv(a)), 1);
  const k = 10, rows = [];
  for (let r = 0; r < 4; r++) { const row = new Uint8Array(k); for (let j = 0; j < k; j++) row[j] = _gf.coef(r, j); rows.push(row); }
  for (let j = 4; j < k; j++) { const row = new Uint8Array(k); row[j] = 1; rows.push(row); }
  const inv = _gf.invert(rows);
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
    let s = 0; for (let t = 0; t < k; t++) s ^= _gf.gmul(rows[i][t], inv[t][j]);
    assert.strictEqual(s, i === j ? 1 : 0);
  }
});

test('random loss soak: every frame either byte equal or reported lost, in order', () => {
  let seed = 42; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const s = createFecSender(), r = createFecReceiver();
  const sent = [], got = [];
  let t = 0;
  for (let i = 0; i < 200; i++) {
    const p = videoPacket(500 + Math.floor(rnd() * 40000), { keyframe: i % 50 === 0, seq: i + 1 });
    sent.push(p);
    for (const d of s.packetize(p)) if (rnd() > 0.05) got.push(...r.push(d, t));
    t += 16;
  }
  got.push(...r.tick(t + U.frameTimeoutMs));
  assert.deepStrictEqual(got.map((e) => e.frameNo), sent.map((_, i) => i));
  for (const e of frames(got)) assert.ok(e.packet.equals(sent[e.frameNo]));
  assert.ok(frames(got).length >= 190, 'FEC should keep >= 95% of frames at 5% loss, got ' + frames(got).length);
});
