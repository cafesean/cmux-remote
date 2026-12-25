'use strict';
// Video Remote Desktop: server WebSocket endpoint (lib/screen-ws.js) with a stub bridge and a fake socket.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { createScreenWs, screenInfoFromBridge } = require('../lib/screen-ws');
const S = require('../lib/screen-stream');
const wsLib = require('../lib/ws');

const tick = () => new Promise((r) => setImmediate(r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pkt = (h, payload = 'x') => S.frame(S.encodePacket(h, Buffer.from(payload)));
const meta = (o) => pkt({ type: 5, gen: 0 }, JSON.stringify(o));

function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.hello = false; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => { w.hello = true; };
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = (t) => w.sent.filter((x) => x.t === t);
  return w;
}
function stubBridge(over = {}) {
  const b = { ops: [], inputs: [], opens: [], closes: 0, info: { w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false } };
  b.api = {
    open: (m, q, onChunk) => { b.opens.push(q); b.push = onChunk; if (!over.noStart) setImmediate(() => onChunk(pkt({ type: 5, gen: q.gen }, JSON.stringify({ kind: 'started', gen: q.gen })))); return { close: () => { b.closes++; } }; },
    op: async (m, op) => { b.ops.push(op); return over.op ? over.op(op) : undefined; },
    input: async (m, body) => { b.inputs.push(body); return over.inputStatus ? { status: over.inputStatus, body: {} } : { status: 200, body: { ok: true } }; },
    info: async () => ({ ...b.info }),
  };
  return b;
}
function policy(state) {   // state.plan: 'free' | 'pro'; state.refuseOpen
  return {
    authorize: async (req, u, ctx) => {
      if (ctx.method === 'GET' && state.refuseOpen) return { status: 402, body: { error: 'PLAN_LIMIT', details: { limit: 'devices' } } };
      if (ctx.method === 'POST' && state.plan === 'free') return { status: 402, body: { error: 'PLAN_LIMIT', details: { limit: 'remoteDesktop', plan: 'free' } } };
      state.seen = ctx; return null;
    },
    ctx: () => ({ cred: { kind: 'device' }, local: false, machineIds: ['m1'], keys: [] }),
    track: (req, s) => { state.sessions = (state.sessions || []); state.sessions.push(s); },
  };
}
function setup(o = {}) {
  const b = stubBridge(o);
  const pol = o.policy === null ? null : (o.policy || policy(o.state || { plan: 'pro' }));
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: () => null, refuse: () => {}, policy: pol, bridge: b.api, kbps: () => (typeof o.kbps === 'function' ? o.kbps() : o.kbps || 100000), limits: o.limits, log: o.log || (() => {}),
    ...(o.clock ? { now: o.clock.now, setT: o.clock.setT, clearT: o.clock.clearT } : {}), ...(o.deviceOf ? { deviceOf: o.deviceOf } : {}) });
  return { b, sw };
}
const HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 };
async function open(sw, ws = fakeWs(), extra = {}) {
  const s = sw.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } }, ...extra });
  ws.msg(HELLO); await tick(); await tick();
  return { ws, s };
}
const video = (gen, seq, grantId, flags = 0, payload = 'frame' + seq) => pkt({ type: 1, flags, gen, seq, grantId }, payload);

// Node-only path: under Bun, node:http's 'upgrade' socket drops the bytes of socket.end(refusal), so a bare
// http.createServer harness never sees the status. Production under Bun never uses it: lib/front-door.js routes the
// screen socket to Bun.serve (lib/bun-ws.js); that gate is covered by p43-front-door and p57-rd3-door-bun-boot.
(typeof Bun !== 'undefined' ? test.skip : test)('gates: not_secured 503, bad key 401, unknown upgrade path 404, unknown machine 404; full policy context', async () => {
  let token = '', ok = false; const st = { plan: 'pro' };
  const pol = policy(st);
  const sw = createScreenWs({ serverToken: () => token, authed: () => ok, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: wsLib.accept, refuse: wsLib.refuse, policy: pol, bridge: stubBridge().api });
  const srv = http.createServer((q, r) => r.end()); srv.on('upgrade', (q, s, h) => sw.handleUpgrade(q, s, h));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const up = (path) => new Promise((res) => {
    const c = net.connect(port, '127.0.0.1', () => c.write('GET ' + path + ' HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + Buffer.alloc(16).toString('base64') + '\r\n\r\n'));
    let d = ''; c.on('data', (x) => { d += x; if (/\r\n\r\n/.test(d)) { c.destroy(); res(Number(d.split(' ')[1])); } }); c.on('error', () => res(0));
  });
  try {
    assert.strictEqual(await up('/api/cmux/screen/ws?machine=m1'), 503);
    token = 'tok';
    assert.strictEqual(await up('/api/cmux/screen/ws?machine=m1'), 401);
    ok = true;
    assert.strictEqual(await up('/api/other/ws'), 404);
    assert.strictEqual(await up('/api/cmux/screen/ws?machine=nope'), 404);
    st.refuseOpen = true;
    assert.strictEqual(await up('/api/cmux/screen/ws?machine=m1'), 402);
    st.refuseOpen = false;
    assert.strictEqual(await up('/api/cmux/screen/ws?machine=m1&display=1'), 101);
    for (const k of ['cred', 'local', 'method', 'path', 'machineId', 'machineIds', 'keys']) assert.ok(k in st.seen, 'policy ctx has ' + k);
    assert.strictEqual(st.seen.machineId, 'm1');
  } finally { srv.close(); }
});

test('Welcome {connId, gen, geometry, inputAllowed, focusSecure} then reset; valid hello ends the hello deadline', async () => {
  const { sw } = setup();
  const { ws, s } = await open(sw);
  const w = ws.texts('welcome')[0];
  assert.ok(ws.hello);
  assert.strictEqual(w.connId, s.connId); assert.strictEqual(w.gen, 1);
  assert.deepStrictEqual([w.w, w.h, w.displayW, w.displayH, w.inputAllowed, w.focusSecure], [1280, 800, 2560, 1600, true, false]);
  assert.deepStrictEqual(ws.texts('reset')[0].gen, 1);
  assert.ok(ws.sent.indexOf(w) < ws.sent.indexOf(ws.texts('reset')[0]));
});

test('Free: every input type -> PLAN_LIMIT remoteDesktop, nothing reaches the bridge; Pro: relayed', async () => {
  const st = { plan: 'free' };
  const { b, sw } = setup({ state: st });
  const { ws } = await open(sw);
  assert.strictEqual(ws.texts('welcome')[0].inputAllowed, false);
  const items = [{ t: 'mouse', seq: 1, type: 'move', fx: 0.1, fy: 0.1 }, { t: 'tap', seq: 2, fx: 0.5, fy: 0.5 }, { t: 'scroll', seq: 3, dy: 5 }, { t: 'type', seq: 4, text: 'a' }, { t: 'key', seq: 5, key: 'enter' }];
  for (const it of items) ws.msg(it);
  await wait(20);
  assert.strictEqual(b.inputs.length, 0);
  const errs = ws.texts('error');
  assert.strictEqual(errs.length, 5);
  for (const e of errs) { assert.strictEqual(e.code, 'PLAN_LIMIT'); assert.strictEqual(e.details.limit, 'remoteDesktop'); }
  const pro = setup({ state: { plan: 'pro' } });
  const p = await open(pro.sw);
  for (const it of items) p.ws.msg(it);
  await wait(20);
  assert.deepStrictEqual(pro.b.inputs.flatMap((x) => x.items.map((i) => i.t)), ['mouse', 'tap', 'scroll', 'type', 'key']);
});

test('policy change on an open socket: Free->Pro and Pro->Free re-send Welcome, stream not cut; AX lost keeps input off', async () => {
  const st = { plan: 'free' };
  const { b, sw } = setup({ state: st });
  const { ws, s } = await open(sw);
  st.plan = 'pro'; await s.onChange();
  assert.strictEqual(ws.texts('welcome').at(-1).inputAllowed, true);
  b.info.axTrusted = false; await s.onChange();
  assert.strictEqual(ws.texts('welcome').at(-1).inputAllowed, false);
  assert.ok(ws.texts('epoch').length >= 1, 'losing input bumps the epoch');
  b.info.axTrusted = true; await s.onChange();
  assert.strictEqual(ws.texts('welcome').at(-1).inputAllowed, true);
  b.info.control = false; await s.onChange();
  assert.strictEqual(ws.texts('welcome').at(-1).inputAllowed, false);
  b.info.control = true; st.plan = 'free'; b.info.axTrusted = false; await s.onChange();
  st.plan = 'pro'; await s.onChange();   // Free->Pro with AX missing stays false
  assert.strictEqual(ws.texts('welcome').at(-1).inputAllowed, false);
  assert.strictEqual(b.closes, 0); assert.strictEqual(ws.closed, null);
  s.destroy();   // revoke / key replace / device paused / machine dropped -> policy close
  assert.strictEqual(ws.closed, 4401);
});

test('second open on the same machine -> Fallback{viewers}; first stream unaffected', async () => {
  const { b, sw } = setup();
  const a = await open(sw);
  const ws2 = fakeWs();
  const s2 = sw.attach(ws2, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 2 });
  assert.strictEqual(s2, null);
  assert.deepStrictEqual(ws2.texts('fallback')[0], { t: 'fallback', reason: 'viewers' });
  assert.ok(ws2.closed);
  assert.strictEqual(a.ws.closed, null); assert.strictEqual(b.closes, 0);
  assert.strictEqual(sw.session('m1'), a.s);
});

test('cleanup(connId) idempotent, retires every gen, never another connId', async () => {
  const { b, sw } = setup();
  const { ws, s } = await open(sw);
  let closes = 0; s.on('close', () => closes++);
  assert.strictEqual(sw.cleanup('other'), false);
  assert.strictEqual(sw.session('m1'), s);
  ws.emit('close', 1000); ws.emit('error', new Error('x'));
  assert.strictEqual(s.cleanup(s.connId), false);
  s.destroy();
  assert.strictEqual(closes, 1); assert.strictEqual(b.closes, 1);
  assert.strictEqual(sw.session('m1'), null);
  assert.deepStrictEqual(s.state().grants, []);
  const n = await open(sw);   // a replacement is untouched by a late cleanup of the old one
  s.cleanup(s.connId);
  assert.strictEqual(sw.session('m1'), n.s);
});

test('grant ledger: ready once sets 2; ack watermark retires; duplicate/older/other-gen acks ignored; ack above sent closes 1008', async () => {
  const { b, sw } = setup();
  const { ws, s } = await open(sw);
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 0, 'nothing granted before ready');
  ws.msg({ t: 'ready', gen: 1 }); ws.msg({ t: 'ready', gen: 1 });
  let grants = b.ops.filter((o) => o.op === 'grant');
  assert.strictEqual(grants.length, 2);
  b.push(video(1, 1, grants[0].grantId, 1)); b.push(video(1, 2, grants[1].grantId));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 2);
  assert.strictEqual(s.state().outstanding, 2);
  ws.msg({ t: 'ack', gen: 2, seq: 2 }); ws.msg({ t: 'ack', gen: 1, seq: 1 });
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 3, 'replenish 2 - outstanding');
  ws.msg({ t: 'ack', gen: 1, seq: 1 }); ws.msg({ t: 'ack', gen: 1, seq: 0 });
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 3);
  b.push(meta({ kind: 'skipped', gen: 1, grantId: b.ops.at(-1).grantId })); b.push(meta({ kind: 'skipped', gen: 1, grantId: b.ops.at(-1).grantId }));
  assert.ok(s.state().outstanding <= 2);
  ws.msg({ t: 'ack', gen: 1, seq: 99 });
  assert.strictEqual(ws.closed, 1008);
});

test('stall counts only sent, unprocessed video: idle grants never fall back; unacked sent video -> Fallback{stalled}', async () => {
  const { b, sw } = setup({ limits: { STALL_MS: 40 } });
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  await wait(80);
  assert.strictEqual(ws.texts('fallback').length, 0, 'static screen: grants idle, no fallback');
  b.push(video(1, 1, b.ops.find((o) => o.op === 'grant').grantId, 1));
  await wait(80);
  assert.deepStrictEqual(ws.texts('fallback')[0], { t: 'fallback', reason: 'stalled' });
});

test('emergency keyframe: one slot outside the window, carries its grant; unacked -> gen reset; keyframe <= 2/s', async () => {
  const { b, sw } = setup({ limits: { EMERGENCY_MS: 40, STALL_MS: 10000 } });
  const { ws, s } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.msg({ t: 'keyframe', reason: 'decode_error', gen: 1 });
  ws.msg({ t: 'keyframe', reason: 'decode_error', gen: 1 });   // waits for the slot
  ws.msg({ t: 'keyframe', reason: 'decode_error', gen: 1 });   // over 2/s
  const kf = b.ops.filter((o) => o.op === 'keyframe');
  assert.strictEqual(kf.length, 1); assert.strictEqual(kf[0].emergency, true); assert.ok(kf[0].grantId);
  assert.strictEqual(s.state().outstanding, 2, 'emergency is not charged');
  assert.strictEqual(ws.texts('error').filter((e) => e.code === 'rate_limited').length, 1);
  b.push(video(1, 1, kf[0].grantId, 1));
  await wait(80);
  assert.strictEqual(ws.texts('reset').at(-1).gen, 2, 'unacked emergency resets the gen');
  assert.strictEqual(b.opens.at(-1).gen, 2);
  assert.strictEqual(s.state().noVideo, 1, 'one rebuild with no acked video');
});

test('a helper that fails fast: > RECOVERY_MAX rebuilds with no acked video -> Fallback{no_video}, stream closed', async () => {
  const logs = [];
  const { b, sw } = setup({ log: (m) => logs.push(m) });
  const { ws } = await open(sw);
  for (let i = 0; i < 4; i++) b.push(Buffer.from([0, 0, 0, 1]));   // bad frame length -> stream error -> rebuild
  await tick();
  assert.deepStrictEqual(ws.texts('reset').filter((r) => r.reason === 'stream_error').map((r) => r.gen), [2, 3, 4]);
  assert.deepStrictEqual(ws.texts('fallback').at(-1), { t: 'fallback', reason: 'no_video' });
  assert.strictEqual(b.closes, 4, 'every gen stream closed, the last by the fallback');
  assert.ok(logs.some((l) => /^screen-ws: no video after 4 rebuilds \(last stream_error, gen 4\), fallback conn=[0-9a-f]{16}$/.test(l)), logs.join('\n'));
});

// ---- HMX-216 RD-CTRL: a rebuild loop slower than 3 per 10 s, and the same device locked out by its own socket ----
// A manual clock: setT queues, advance() fires what is due in time order (real setImmediate still runs the stub bridge).
function manualClock() {
  const c = { t: 1000000, q: [] };
  c.now = () => c.t;
  c.setT = (fn, ms) => { const h = { fn, at: c.t + Math.max(0, ms || 0) }; c.q.push(h); return h; };
  c.clearT = (h) => { const i = c.q.indexOf(h); if (i >= 0) c.q.splice(i, 1); };
  c.advance = (ms) => {
    const end = c.t + ms;
    for (;;) {
      c.q.sort((a, b) => a.at - b.at);
      const h = c.q[0];
      if (!h || h.at > end) break;
      c.q.shift(); c.t = h.at; h.fn();
    }
    c.t = end;
  };
  return c;
}
// One gen of the outage: the client readies, the helper starts, and either every frame is dropped (the link at the rate
// floor) so the emergency keyframe times out, or a frame gets through and is acked first. 3.7 s from reset to rebuild.
const link = { kbps: 1 };
async function stuckGen(c, b, ws, { ack = false } = {}) {
  const gen = ws.texts('reset').at(-1).gen;
  ws.msg({ t: 'ready', gen }); await tick(); await tick();
  c.advance(700); ws.msg({ t: 'ping', id: gen });
  const grants = b.ops.filter((o) => o.op === 'grant' && o.gen === gen);
  if (ack) {
    link.kbps = 100000; b.push(video(gen, 1, grants[0].grantId)); link.kbps = 1;
    ws.msg({ t: 'ack', gen, seq: 1 });
    ws.msg({ t: 'keyframe', gen, reason: 'decode_error' });      // then the picture is lost again
  } else {
    b.push(video(gen, 1, grants[0].grantId, 0, 'x'.repeat(4000)));   // P-frame over the byte budget: dropped -> emergency
  }
  for (let i = 0; i < 3; i++) { c.advance(1000); ws.msg({ t: 'ping', id: gen * 10 + i }); }   // app pings every 1 s
  await tick(); await tick();
}

test('RD-CTRL: rebuilds every 3.7 s with no ack -> Fallback{no_video} after RECOVERY_MAX + 1 rebuilds (no time window)', async () => {
  const c = manualClock(), logs = [];
  const { b, sw } = setup({ clock: c, kbps: () => link.kbps, log: (m) => logs.push(m) });
  const { ws, s } = await open(sw);
  const t0 = c.now();
  for (let i = 0; i < 3; i++) await stuckGen(c, b, ws);
  assert.deepStrictEqual(ws.texts('reset').filter((r) => r.reason === 'emergency_timeout').map((r) => r.gen), [2, 3, 4]);
  assert.strictEqual(ws.texts('fallback').length, 0, 'three rebuilds: still trying');
  assert.strictEqual(s.state().noVideo, 3);
  await stuckGen(c, b, ws);
  assert.ok(c.now() - t0 > 14000, 'the 4th rebuild lands past any 10 s window');
  assert.deepStrictEqual(ws.texts('fallback'), [{ t: 'fallback', reason: 'no_video' }]);
  assert.strictEqual(ws.texts('reset').at(-1).gen, 4, 'no 5th gen');
  assert.strictEqual(s.state().mediaStopped, 'no_video');
  assert.strictEqual(b.closes, 4, 'the last gen stream is closed: the bridge viewer detaches and video control frees');
  assert.ok(logs.some((l) => l.startsWith('screen-ws: no video after 4 rebuilds (last emergency_timeout, gen 4)')), logs.join('\n'));
  assert.strictEqual(ws.closed, null, 'the socket stays open for the app to go to JPEG');
});

test('RD-CTRL: an acked frame between rebuilds resets the count (no fallback); the count still trips afterwards', async () => {
  const c = manualClock();
  const { b, sw } = setup({ clock: c, kbps: () => link.kbps });
  const { ws, s } = await open(sw);
  // An acked gen zeroes the count; its own rebuild is the first of the next run (count = rebuilds since the last ack).
  for (const ack of [false, false, false, true, false, false, true, false, false]) await stuckGen(c, b, ws, { ack });
  assert.strictEqual(ws.texts('fallback').length, 0, '9 rebuilds, never more than 3 without acked video between them');
  assert.strictEqual(ws.texts('reset').at(-1).gen, 10);
  assert.strictEqual(s.state().noVideo, 3);
  await stuckGen(c, b, ws);
  assert.deepStrictEqual(ws.texts('fallback'), [{ t: 'fallback', reason: 'no_video' }], 'the 4th rebuild with no ack between trips');
});

const DEV = (id) => ({ policyCtx: { cred: { kind: 'device', dev: { id } } } });
test('RD-CTRL: the same device opening again replaces its own viewer; another device still gets Fallback{viewers}', async () => {
  const logs = [];
  const { b, sw } = setup({ log: (m) => logs.push(m) });
  const a = await open(sw, fakeWs(), DEV('dev-a'));
  let closes = 0; a.s.on('close', () => closes++);
  const bOther = fakeWs();
  assert.strictEqual(sw.attach(bOther, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 1, ...DEV('dev-b') }), null);
  assert.deepStrictEqual(bOther.texts('fallback'), [{ t: 'fallback', reason: 'viewers' }]);
  assert.ok(bOther.closed);
  assert.strictEqual(a.ws.closed, null); assert.strictEqual(sw.session('m1'), a.s); assert.strictEqual(closes, 0);
  const n = await open(sw, fakeWs(), DEV('dev-a'));
  assert.ok(n.s, 'admitted');
  assert.strictEqual(sw.session('m1'), n.s);
  assert.deepStrictEqual(a.ws.texts('fallback').at(-1), { t: 'fallback', reason: 'replaced' });
  assert.strictEqual(a.ws.closed, 1000);
  assert.strictEqual(closes, 1, 'the old session cleaned up once (slot freed, policy untracked)');
  assert.strictEqual(b.closes, 1, 'the old gen stream closed: the bridge detaches it and frees video control');
  assert.deepStrictEqual(b.opens.map((q) => q.gen), [1, 1], 'the new viewer opens its own stream');
  assert.ok(logs.includes('screen-input: control conn=' + a.s.connId + ' -> ' + n.s.connId + ' reason=same-device-takeover'), logs.join('\n'));
  assert.strictEqual(n.ws.texts('welcome').length, 1);
});

test('RD-CTRL: deviceOf hook (no plan policy) decides "same device"; no device never replaces', async () => {
  const { sw } = setup({ policy: null, deviceOf: (ctx) => ctx.req.dev || null });
  const a = await open(sw, fakeWs(), { req: { dev: 'k1' } });
  const anon = fakeWs();
  assert.strictEqual(sw.attach(anon, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 1 }), null);
  assert.deepStrictEqual(anon.texts('fallback'), [{ t: 'fallback', reason: 'viewers' }]);
  const n = await open(sw, fakeWs(), { req: { dev: 'k1' } });
  assert.strictEqual(sw.session('m1'), n.s);
  assert.strictEqual(a.ws.closed, 1000);
  const anon2 = fakeWs();   // a credential-less open never replaces a credential-less holder either
  const { sw: sw2 } = setup({ policy: null });
  await open(sw2, fakeWs(), { policyCtx: null });
  assert.strictEqual(sw2.attach(anon2, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 1, policyCtx: null }), null);
  assert.deepStrictEqual(anon2.texts('fallback'), [{ t: 'fallback', reason: 'viewers' }]);
});

test('epoch: posted/released carry connId+gen+epoch; older-epoch answers ignored; failed bumps the epoch', async () => {
  const { b, sw } = setup();
  const { ws, s } = await open(sw);
  ws.msg({ t: 'mouse', seq: 1, type: 'down', fx: 0.1, fy: 0.1 }); ws.msg({ t: 'mouse', seq: 2, type: 'up', fx: 0.1, fy: 0.1 });
  await tick();
  b.push(meta({ kind: 'posted', epoch: 0, seq: 2 }));
  assert.deepStrictEqual(ws.texts('posted')[0], { t: 'posted', connId: s.connId, gen: 1, epoch: 0, seq: 2 });
  b.push(meta({ kind: 'failed', epoch: 0, seq: 3, why: 'x' }));
  assert.deepStrictEqual(ws.texts('epoch')[0], { t: 'epoch', connId: s.connId, gen: 1, epoch: 1, reason: 'failed' });
  // HMX25-04: the release names the RETIRED epoch (helper release(e) -> acceptedEpoch = e + 1), never the new one.
  assert.deepStrictEqual(b.ops.filter((o) => o.op === 'release').map((o) => o.epoch), [0]);
  b.push(meta({ kind: 'posted', epoch: 0, seq: 4 }));
  assert.strictEqual(ws.texts('posted').length, 1, 'older-epoch posted ignored');
  b.push(meta({ kind: 'released', epoch: 0 }));   // the answer to that release: told in the current epoch
  assert.deepStrictEqual(ws.texts('released')[0], { t: 'released', connId: s.connId, gen: 1, epoch: 1 });
  b.push(meta({ kind: 'failed', epoch: 1, seq: 5, why: 'x' }));   // epoch 2, release 1
  b.push(meta({ kind: 'released', epoch: 0 }));
  assert.strictEqual(ws.texts('released').length, 1, 'a release two epochs back is ignored');
});

test('revoke during a delayed POST: late answer of the older epoch is ignored', async () => {
  const b = stubBridge(); let resolveIn;
  b.api.input = (m, body) => { b.inputs.push(body); return new Promise((r) => { resolveIn = r; }); };
  const st = { plan: 'pro' };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {}, policy: policy(st), bridge: b.api, kbps: () => 1e5 });
  const { ws, s } = await open(sw);
  ws.msg({ t: 'mouse', seq: 1, type: 'up', fx: 0.1, fy: 0.1 });
  st.plan = 'free'; await s.onChange();
  const epochs = ws.texts('epoch').length;
  resolveIn({ status: 409, body: { error: 'stale' } }); await tick();
  assert.strictEqual(ws.texts('epoch').length, epochs, 'older-epoch answer does not bump again');
  ws.msg({ t: 'mouse', seq: 2, type: 'down', fx: 0.1, fy: 0.1 }); await wait(20);
  assert.strictEqual(b.inputs.length, 1, 'nothing posted after release');
});

test('limits: pending-Hello 4, Hello validation, Config validation, pending input 64 with up always passing', async () => {
  const { sw } = setup();
  const ws = fakeWs();
  sw.attach(ws, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 1 });
  for (let i = 0; i < 4; i++) ws.msg({ t: 'ping', id: i });
  assert.strictEqual(ws.closed, null);
  ws.msg({ t: 'ping', id: 5 });
  assert.strictEqual(ws.closed, 1008);
  const s2 = setup(); const w2 = fakeWs(); s2.sw.attach(w2, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 1 });
  w2.msg({ ...HELLO, maxFps: 24 });
  assert.strictEqual(w2.closed, 1008);
  const s3 = setup(); const o3 = await open(s3.sw);
  o3.ws.msg({ t: 'config', maxW: -1 });
  assert.strictEqual(o3.ws.closed, 1008);
  const s4 = setup(); const o4 = await open(s4.sw);
  for (let i = 1; i <= 70; i++) o4.ws.msg({ t: 'mouse', seq: i, type: 'move', fx: 0.1, fy: 0.1 });
  o4.ws.msg({ t: 'mouse', seq: 71, type: 'up', fx: 0.1, fy: 0.1 });
  await wait(20);
  assert.strictEqual(o4.ws.texts('error').filter((e) => e.code === 'rate_limited').length, 6);
  assert.ok(s4.b.inputs.flatMap((x) => x.items).some((i) => i.seq === 71), 'up always goes');
});

test('send-queue admission: a P-frame over the byte budget is dropped, its grant retired, an IDR requested', async () => {
  const { b, sw } = setup({ kbps: 8 });   // 8 kbps x 400 ms = 400 bytes
  const { ws, s } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.bufferedAmount = 10000;
  const g = b.ops.find((o) => o.op === 'grant');
  b.push(video(1, 1, g.grantId));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 0);
  assert.ok(!s.state().grants.includes(g.grantId));
  assert.ok(b.ops.some((o) => o.op === 'keyframe'));
});

test('screenInfoFromBridge: real bridge info answer -> displayId, native px, points, AX from canControl', () => {
  const b = { ok: true, view: true, control: true, canControl: true, focusSecure: false,
    displays: [{ index: 1, id: 69733378, x: 0, y: 0, w: 1512, h: 982, scale: 2 }, { index: 2, id: 4128836, x: 1512, y: 0, w: 1920, h: 1080, scale: 1 }] };
  const i = screenInfoFromBridge(b, 2);
  assert.deepStrictEqual([i.displayId, i.w, i.h, i.displayW, i.displayH, i.ptsW, i.originX, i.axTrusted, i.control], [4128836, 1920, 1080, 1920, 1080, 1920, 1512, true, true]);
  assert.deepStrictEqual([screenInfoFromBridge(b, 1).w, screenInfoFromBridge(b, 1).h], [3024, 1964]);
  assert.strictEqual(screenInfoFromBridge({ ...b, canControl: false, control: false }, 1).axTrusted, false);
  assert.throws(() => screenInfoFromBridge(b, 3), /display_gone/);
});

test('Welcome plan code comes from the policy decision; PLAN_LIMIT details carry it', async () => {
  const mk = (plan, refuse) => ({ authorize: async (q, u, c) => (refuse && c.method === 'POST' ? { status: 402, body: { error: 'PLAN_LIMIT', code: 'PLAN_LIMIT', details: { limit: 'remoteDesktop' } } } : null),
    ctx: () => ({}), plan: () => plan });
  for (const [plan, refuse, want] of [['pro', false, { code: 'pro', remoteDesktop: 'full' }], ['free', true, { code: 'free', remoteDesktop: 'view' }], [null, false, null]]) {
    const { sw } = setup({ policy: mk(plan, refuse) });
    const { ws } = await open(sw);
    assert.deepStrictEqual(ws.texts('welcome')[0].plan, want);
    if (refuse) { ws.msg({ t: 'tap', seq: 1, fx: 0.5, fy: 0.5 }); await wait(20); assert.strictEqual(ws.texts('error')[0].details.plan, 'free'); }
  }
});

test('grants held until the bridge reports the helper started for this gen; 409 no_stream re-queues, re-sent on the next start', async () => {
  let answer = null;
  const { b, sw } = setup({ noStart: true, op: (op) => (op.op === 'grant' && answer ? answer(op) : undefined) });
  const { ws, s } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 }); await tick();
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 0, 'no grant op before the helper start');
  assert.strictEqual(s.state().outstanding, 2); assert.strictEqual(s.state().held, 2);
  b.push(meta({ kind: 'started', gen: 0 })); await tick();                 // other gen: ignored
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 0);
  answer = () => ({ status: 409, body: { error: 'no_stream' } });           // helper gone between start and grant
  b.push(pkt({ type: 5, gen: 1 }, JSON.stringify({ kind: 'started', gen: 1 }))); await tick(); await tick();
  assert.deepStrictEqual(b.ops.filter((o) => o.op === 'grant').map((o) => o.grantId), [1, 2]);
  assert.strictEqual(s.state().held, 2, 'answered 409 no_stream: back in the held queue, not dropped');
  assert.strictEqual(s.state().helperUp, false);
  answer = null;
  b.push(pkt({ type: 5, gen: 1 }, JSON.stringify({ kind: 'started', gen: 1 }))); await tick(); await tick();
  assert.deepStrictEqual(b.ops.filter((o) => o.op === 'grant').map((o) => o.grantId), [1, 2, 1, 2], 're-sent on the next start');
  assert.strictEqual(s.state().held, 0); assert.strictEqual(s.state().outstanding, 2);
  b.push(video(1, 1, 1)); b.push(video(1, 2, 2));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 2);
  assert.strictEqual(ws.closed, null);
});

test('a grant held past GRANT_WARN_MS logs a warning; past GRANT_FAIL_MS -> error helper_start_timeout + close 1011', async () => {
  const logs = [];
  const b = stubBridge({ noStart: true });
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, bridge: b.api, kbps: () => 100000, log: (m) => { if (!/^screen-ws: rate /.test(m)) logs.push(m); }, limits: { GRANT_WARN_MS: 20, GRANT_FAIL_MS: 60 } });
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  await wait(35);
  assert.strictEqual(logs.length, 1); assert.match(logs[0], /2 grant\(s\) held/);
  assert.strictEqual(ws.closed, null);
  await wait(50);
  assert.strictEqual(ws.texts('error').at(-1).code, 'helper_start_timeout');
  assert.strictEqual(ws.closed, 1011);
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 0);
  assert.strictEqual(sw.session('m1'), null);
});

test('helper start in time clears the held-grant timers (no warning, no close)', async () => {
  const logs = [];
  const b = stubBridge({ noStart: true });
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, bridge: b.api, kbps: () => 100000, log: (m) => { if (!/^screen-ws: rate /.test(m)) logs.push(m); }, limits: { GRANT_WARN_MS: 20, GRANT_FAIL_MS: 40 } });
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 }); await tick();
  b.push(pkt({ type: 5, gen: 1 }, JSON.stringify({ kind: 'ready' }))); await tick();
  await wait(60);
  assert.deepStrictEqual(logs, []); assert.strictEqual(ws.closed, null);
  assert.strictEqual(b.ops.filter((o) => o.op === 'grant').length, 2);
});

// ---- HMXV-010: rate control, admission, clock relay, overlay contract ----
test('ping -> pong echoes id + clientTs and adds serverTs', async () => {
  const { sw } = setup();
  const { ws } = await open(sw);
  ws.msg({ t: 'ping', id: 7, clientTs: 123456 });
  const p = ws.texts('pong')[0];
  assert.strictEqual(p.id, 7); assert.strictEqual(p.clientTs, 123456); assert.ok(p.serverTs > 0);
});

test('controller: client Stats with drops > 10 % -> one step down: Rate text + helper rate op at the new rate', async () => {
  const { b, sw } = setup();
  const { ws, s } = await open(sw);
  assert.deepStrictEqual(s.state().rate, { kbps: 4000, fps: 30, w: 1280, h: 800 }, 'start 4 Mbps 30 fps, client size capped at native');
  ws.msg({ t: 'stats', fps: 10, decodeMsP50: 3, decodeMsP95: 5, dropped: 10, rxKbps: 900, g2gMsP50: 80 });
  s.rateTick();
  assert.deepStrictEqual(ws.texts('rate')[0], { t: 'rate', kbps: 2800, fps: 30, w: 1280, h: 800, reason: 'congested', oversizedIdr: 0 });
  assert.deepStrictEqual(b.ops.filter((o) => o.op === 'rate').at(-1), { op: 'rate', gen: 1, kbps: 2800, fps: 30, w: 1280, h: 800 });
  s.rateTick();
  assert.strictEqual(ws.texts('rate').length, 1, 'no Rate without a step');
});

test('every rate step is logged (kbps fps size reason) for server.log', async () => {
  const logs = [];
  const { sw } = setup({ log: (m) => logs.push(m) });
  const { ws, s } = await open(sw);
  assert.match(logs.find((l) => /rate .*reason=start/.test(l)) || '', /screen-ws: rate 4000 kbps 30 fps 1280x800 reason=start native=1280x800 client=1920x1080/);
  ws.msg({ t: 'stats', fps: 10, dropped: 10, decodeMsP50: 3, decodeMsP95: 5, rxKbps: 900, g2gMsP50: 80 });
  s.rateTick();
  assert.match(logs.at(-1), /^screen-ws: rate 2800 kbps 30 fps 1280x800 reason=congested gen=1 oversizedIdr=0 signal=client median=- min=- cFrac=0\.50 sFrac=0\.00$/);
});

test('controller: client g2gMsP50 above 1.5x its 10 s minimum is congestion', async () => {
  const { sw } = setup();
  const { ws, s } = await open(sw);
  ws.msg({ t: 'stats', fps: 30, dropped: 0, decodeMsP50: 3, decodeMsP95: 5, rxKbps: 900, g2gMsP50: 60 }); s.rateTick();
  ws.msg({ t: 'stats', fps: 30, dropped: 0, decodeMsP50: 3, decodeMsP95: 5, rxKbps: 900, g2gMsP50: 200 }); s.rateTick();
  assert.strictEqual(ws.texts('rate')[0].kbps, 2800);
});

test('controller: admission uses the controller kbps (no fixed rate)', async () => {
  const b = stubBridge();
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {}, policy: null, bridge: b.api });
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.bufferedAmount = 150000;                 // 150 KB x 8 / 4000 kbps = 300 ms: fits under 400 ms with a small frame
  b.push(video(1, 1, b.ops.find((o) => o.op === 'grant').grantId));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 1);
  ws.bufferedAmount = 250000;                 // 500 ms: over
  b.push(video(1, 2, b.ops.filter((o) => o.op === 'grant')[1].grantId));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 1);
});

test('oversized P-frame dropped (grant retired, IDR asked); oversize IDR: two downscales (new gen x0.75, x0.56) then Fallback{bandwidth}', async () => {
  const { b, sw } = setup({ kbps: 8 });
  const { ws, s } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.bufferedAmount = 10000;
  const g = b.ops.find((o) => o.op === 'grant');
  b.push(video(1, 1, g.grantId, 0));
  assert.ok(!s.state().grants.includes(g.grantId)); assert.ok(b.ops.some((o) => o.op === 'keyframe'));
  const idrOnce = async (gen) => {
    const gr = b.ops.filter((o) => o.op === 'grant' && o.gen === gen).at(-1) || b.ops.filter((o) => o.op === 'keyframe').at(-1);
    b.push(video(gen, 1, gr.grantId, 1)); await tick(); await tick();
  };
  await idrOnce(1);
  assert.strictEqual(ws.texts('reset').at(-1).gen, 2);
  assert.deepStrictEqual(ws.texts('rate').at(-1), { t: 'rate', kbps: 4000, fps: 30, w: 960, h: 600, reason: 'downscale', oversizedIdr: 1 });
  assert.deepStrictEqual(b.ops.filter((o) => o.op === 'rate' && o.gen === 2).at(-1), { op: 'rate', gen: 2, kbps: 4000, fps: 30, w: 960, h: 600 }, 'new gen starts at the downscaled size');
  ws.msg({ t: 'ready', gen: 2 }); await idrOnce(2);
  assert.strictEqual(ws.texts('rate').at(-1).w, 720);
  ws.msg({ t: 'ready', gen: 3 }); await idrOnce(3);
  assert.deepStrictEqual(ws.texts('fallback').at(-1), { t: 'fallback', reason: 'bandwidth' });
  assert.strictEqual(s.state().oversizedIdr, 3);
});

test('admission under a falling drain rate: rate = min(controller, measured drain)', async () => {
  let t = 0;
  const b = stubBridge();
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {}, policy: null, bridge: b.api, now: () => t });
  const ws = fakeWs();
  ws.send = (d) => { ws.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); if (typeof d !== 'string') ws.bufferedAmount += d.length; return true; };
  await open(sw, ws);
  ws.msg({ t: 'ready', gen: 1 });
  ws.bufferedAmount = 1000;
  const gr = () => b.ops.filter((o) => o.op === 'grant').at(-1).grantId;
  b.push(video(1, 1, gr())); t += 1000; ws.bufferedAmount -= 40;      // drained 40 B in 1 s: 0.32 kbps
  ws.msg({ t: 'ack', gen: 1, seq: 1 });
  b.push(video(1, 2, gr()));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 1, 'a frame the 4 Mbps controller would take is refused at the measured drain');
});

test('ack round trip feeds the controller: later acks 1.5x slower -> step down', async () => {
  let t = 0;
  const { b } = { b: stubBridge() };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {}, policy: null, bridge: b.api, now: () => t, kbps: () => 1e6 });
  const { ws, s } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  const gr = () => b.ops.filter((o) => o.op === 'grant').at(-1).grantId;
  b.push(video(1, 1, gr())); t += 20; ws.msg({ t: 'ack', gen: 1, seq: 1 }); t += 500; s.rateTick();
  b.push(video(1, 2, gr())); t += 100; ws.msg({ t: 'ack', gen: 1, seq: 2 }); t += 500; s.rateTick();
  assert.strictEqual(ws.texts('rate')[0].kbps, 2800);
});

test('clock: {t:"time", id, clientTs} -> helper time op scoped to gen; a time reply of another gen is not forwarded; <= 5/s', async () => {
  const { b, sw } = setup();
  const { ws } = await open(sw);
  ws.msg({ t: 'time', id: 5, clientTs: 99 }); await tick();
  assert.deepStrictEqual(b.ops.filter((o) => o.op === 'time')[0], { op: 'time', gen: 1, id: 5, clientTs: 99 });
  const bins = () => ws.sent.filter((x) => x.bin).length;
  b.push(pkt({ type: 4, gen: 2 }, 'old')); assert.strictEqual(bins(), 0, 'other gen ignored');
  b.push(pkt({ type: 4, gen: 1 }, 'now')); assert.strictEqual(bins(), 1);
  for (let i = 0; i < 6; i++) ws.msg({ t: 'time', id: 10 + i, clientTs: 1 });
  assert.strictEqual(ws.texts('error').filter((e) => e.code === 'rate_limited').length, 2);
});

test('stall: emergency IDR and idle grants never stall; only sent, unprocessed charged video does', async () => {
  const { b, sw } = setup({ limits: { STALL_MS: 40, EMERGENCY_MS: 10000 } });
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.msg({ t: 'keyframe', gen: 1, reason: 'decode_error' });
  const kf = b.ops.find((o) => o.op === 'keyframe');
  b.push(video(1, 1, kf.grantId, 1));
  await wait(80);
  assert.strictEqual(ws.texts('fallback').length, 0, 'sent emergency IDR unacked: not a stall');
  const g = b.ops.find((o) => o.op === 'grant');
  b.push(video(1, 2, g.grantId)); ws.msg({ t: 'ack', gen: 1, seq: 2 });
  await wait(80);
  assert.strictEqual(ws.texts('fallback').length, 0, 'acked: no stall');
});

test('p43 drain: a fast link that empties between frames gives no drain sample, so a big frame is admitted (0.3.3 blur/black spiral)', async () => {
  const { createDrain } = require('../lib/screen-ws');
  let t = 0; const d = createDrain(() => t);
  for (let i = 0; i < 30; i++) { d.tick(0, 0); d.tick(2048, 2048); t += 66; }   // 2 KB frames at 15 fps, socket empty again before each frame
  d.tick(0, 0);
  assert.strictEqual(d.kbps(), null, 'the gap between frames is idle time, not drain time');

  const b = stubBridge();
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {}, policy: null, bridge: b.api, now: () => t });
  const ws = fakeWs();
  ws.send = (x) => { ws.sent.push(typeof x === 'string' ? JSON.parse(x) : { bin: x }); if (typeof x !== 'string') ws.bufferedAmount += x.length; return true; };
  const { s } = await open(sw, ws);
  ws.msg({ t: 'ready', gen: 1 });
  const gr = () => b.ops.filter((o) => o.op === 'grant').at(-1).grantId;
  for (let seq = 1; seq <= 20; seq++) {
    b.push(pkt({ type: 1, flags: 0, gen: 1, seq, grantId: gr() }, 'x'.repeat(2048)));
    t += 66; ws.bufferedAmount = 0;                                  // fast link: written out long before the next frame
    ws.msg({ t: 'ack', gen: 1, seq });
  }
  b.push(pkt({ type: 1, flags: 0, gen: 1, seq: 21, grantId: gr() }, 'x'.repeat(60000)));                   // motion burst after a static screen
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 21, 'the 60 KB frame goes out; no server drop');
  assert.ok(!b.ops.some((o) => o.op === 'keyframe'), 'no drop-triggered keyframe');
});

// k220-P0: IDR admission is decoupled from a low controller rate; IDR admission drops are not congestion.
const big = (gen, seq, grantId, flags, n) => pkt({ type: 1, flags, gen, seq, grantId }, 'x'.repeat(n));
test('k220-P0: an IDR above the 300 kbps byte budget is admitted while the socket is not backed up; a P-frame is not', async () => {
  const { b, sw } = setup({ kbps: 300 });   // 300 kbps x 400 ms = 15 KB; max(300, 4000) x 400 ms = 200 KB
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  const grants = b.ops.filter((o) => o.op === 'grant');
  b.push(big(1, 1, grants[0].grantId, 1, 40000));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 1, '40 KB IDR admitted');
  assert.strictEqual(ws.texts('rate').filter((r) => r.reason === 'downscale').length, 0, 'no oversize downscale');
  b.push(big(1, 2, grants[1].grantId, 0, 40000));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 1, '40 KB P-frame keeps the controller cap');
});

test('k220-P0: with the socket backed up an IDR keeps the controller cap (oversize path unchanged)', async () => {
  const { b, sw } = setup({ kbps: 300 });
  const { ws } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.bufferedAmount = 20000;                 // 20 KB x 8 / 300 kbps = 533 ms > 400 ms: backed up
  b.push(big(1, 1, b.ops.find((o) => o.op === 'grant').grantId, 1, 1000));
  assert.strictEqual(ws.sent.filter((x) => x.bin).length, 0);
  assert.strictEqual(ws.texts('rate').at(-1).reason, 'downscale');
});

test('k220-P0: IDR admission drops do not trip congested', async () => {
  const { b, sw } = setup({ kbps: 8 });
  const { ws, s } = await open(sw);
  ws.msg({ t: 'ready', gen: 1 });
  ws.bufferedAmount = 10000;
  b.push(video(1, 1, b.ops.find((o) => o.op === 'grant').grantId, 1)); await tick(); await tick();
  assert.strictEqual(ws.texts('rate').at(-1).reason, 'downscale', 'the IDR was dropped');
  s.rateTick();
  assert.strictEqual(ws.texts('rate').filter((r) => r.reason === 'congested').length, 0, 'no congested step from an IDR drop');
});

// HMX k215: a viewer that stopped sending (app gone, socket half-open) held the Mac forever: the second viewer got
// Fallback{viewers} and its JPEG input 409 control_busy. The app pings every 1 s, so silence past SILENT_MS
// retires the session: socket closed 4408, stream closed (the bridge releases video control), slot free.
test('k215: a viewer silent past SILENT_MS is retired (close 4408, stream closed, slot free); pings keep it', async () => {
  const { b, sw } = setup({ limits: { SILENT_MS: 60 } });
  const a = await open(sw);
  for (let i = 0; i < 4; i++) { await wait(30); a.ws.msg({ t: 'ping', id: i, clientTs: 1 }); }
  assert.strictEqual(a.ws.closed, null, 'pinging viewer kept');
  assert.strictEqual(sw.session('m1'), a.s);
  await wait(120);
  assert.strictEqual(a.ws.closed, 4408);
  assert.strictEqual(b.closes, 1);
  assert.strictEqual(sw.session('m1'), null);
  const n = await open(sw);   // the next viewer gets video, not Fallback{viewers}
  assert.strictEqual(n.ws.texts('fallback').length, 0);
  assert.strictEqual(sw.session('m1'), n.s);
  n.s.destroy();
});

test('k215: SILENT_MS default is 6 s (3 s stall < 6 s < the app 10 s control_busy wait)', () => {
  const { LIMITS } = require('../lib/screen-ws');
  assert.strictEqual(LIMITS.SILENT_MS, 6000);
  assert.ok(LIMITS.SILENT_MS > LIMITS.STALL_MS && LIMITS.SILENT_MS < 10000);
});

// Size flip-flop (Bridge 0.6.27 field log): at the bitrate floor the size flipped about every 3.9 s (clean up,
// congested down) and input sent during a flip was refused (control=pending). After a congested size step the
// smaller size is held for screenRate.congestedResHoldMs (config/limits.js): no size IDR, input stays on one gen.
test('size hold: clean/congested alternation during the hold sends no size up-step; input keeps one gen', async () => {
  const HOLD_MS = require('../config/limits').LIMITS.screenRate.congestedResHoldMs;
  const { RATE } = require('../lib/screen-rate');
  let t = 0;
  const b = stubBridge();
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {}, policy: null, bridge: b.api, now: () => t, kbps: () => 1e6 });
  const { ws, s } = await open(sw);
  const bad = () => { t += RATE.TICK_MS; ws.msg({ t: 'stats', fps: 10, dropped: 10, decodeMsP50: 3, decodeMsP95: 5, rxKbps: 300, g2gMsP50: 80 }); return s.rateTick(); };
  const good = () => { t += RATE.TICK_MS; ws.msg({ t: 'stats', fps: 30, dropped: 0, decodeMsP50: 3, decodeMsP95: 5, rxKbps: 300, g2gMsP50: 80 }); return s.rateTick(); };
  for (let i = 0; i < 200 && s.state().rate.w === 1280; i++) bad();
  const small = s.state().rate.w;
  assert.ok(small < 1280, 'one congested size step down');
  const resets0 = ws.texts('reset').length, t0 = t, rates0 = ws.texts('rate').length;
  let seq = 0;
  while (t - t0 < HOLD_MS - RATE.CLEAN_MS - RATE.TICK_MS) {
    for (let i = 0; i < RATE.CLEAN_MS / RATE.TICK_MS; i++) good();
    ws.msg({ t: 'mouse', seq: ++seq, type: 'move', fx: 0.5, fy: 0.5 });
    bad();
  }
  await wait(20);
  const ups = ws.texts('rate').slice(rates0).filter((r) => r.w > small);
  assert.deepStrictEqual(ups, [], 'no size up-step inside the hold');
  assert.strictEqual(ws.texts('reset').length, resets0, 'no new gen');
  assert.ok(b.ops.filter((o) => o.op === 'rate').every((o) => o.gen === 1), 'every rate op on gen 1');
  assert.ok(b.inputs.length > 0, 'input forwarded during the hold');
  assert.ok(b.inputs.every((x) => x.gen === 1), 'every input posted on gen 1');
  assert.strictEqual(s.state().rate.w, small);
  s.cleanup && s.cleanup();
  ws.close(1000);
});
