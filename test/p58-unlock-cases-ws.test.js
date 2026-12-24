'use strict';
// p58 U9 (cases.md F14 F18 F33): the wire half of the Bridge-surface failure ids, through lib/screen-ws.js with a stub
// bridge and a fake socket (pattern test/p43-screen-ws.test.js). Example values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { createScreenWs, screenInfoFromBridge } = require('../lib/screen-ws');
const S = require('../lib/screen-stream');
const { LIMITS } = require('../config/limits');

const tick = () => new Promise((r) => setImmediate(r));
const pkt = (h, payload = 'x') => S.frame(S.encodePacket(h, Buffer.from(payload)));
function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', typeof o === 'string' ? o : JSON.stringify(o), false);
  return w;
}
function rig(unlock) {
  const b = { info: { w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false } };
  b.api = {
    open: (m, q, onChunk) => { setImmediate(() => onChunk(pkt({ type: 5, gen: q.gen }, JSON.stringify({ kind: 'started', gen: q.gen })))); return { close() {} }; },
    op: async () => undefined, input: async () => ({ status: 200, body: { ok: true } }), info: async () => ({ ...b.info }),
  };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: () => null, refuse: () => {}, policy: null, bridge: b.api, kbps: () => 100000, log: () => {},
    deviceOf: () => 'example-ipad-1', ...(unlock ? { unlock } : {}) });
  return { sw };
}
async function open(sw) {
  const ws = fakeWs();
  sw.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg({ t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 });
  await tick(); await tick();
  return ws;
}
const results = (ws) => ws.sent.filter((x) => x.t === 'unlock_result');
const SHAPES = [
  { t: 'unlock_begin', reqId: 'q1' }, { t: 'unlock', reqId: 'q2', opId: 'o2', credentialVersion: 1, challengeId: 'c', envelope: 'AAAA' },
  { t: 'setup_verify', reqId: 'q3', opId: 'o3', setupTxId: 'tx', credentialVersion: 1, challengeId: 'c', envelope: 'AAAA' },
  { t: 'setup_commit', reqId: 'q4', setupTxId: 'tx', credentialVersion: 1 }, { t: 'unlock_status', reqId: 'q5', opId: 'o2' },
];

test('F14 Bridge older than the app (capability absent) → bridge_too_old for every unlock message, nothing run; /screen/info offers no unlock', async () => {
  const { sw } = rig(null);
  const ws = await open(sw);
  for (const m of SHAPES) ws.msg(m);
  await tick();
  const got = results(ws);
  assert.equal(got.length, SHAPES.length - 0, 'one answer per message');   // unlock_cancel is answered by the run object, absent here
  for (const g of got) assert.equal(g.result, 'bridge_too_old');
  assert.deepEqual(got.map((g) => g.reqId), ['q1', 'q2', 'q3', 'q4', 'q5']);
  const disp = { displays: [{ index: 1, id: 1, x: 0, y: 0, w: 100, h: 100, scale: 1 }], control: true, canControl: true };
  assert.equal(screenInfoFromBridge(disp, 1).unlock, undefined, 'old Bridge: no unlock capability in /screen/info');
  assert.deepEqual(screenInfoFromBridge({ ...disp, unlock: { v: 1, ready: true } }, 1).unlock, { v: 1, ready: true });
  // a Bridge with unlock but without commit/setup (U6c, before U6d): the missing ops answer bridge_too_old too
  const calls = [];
  const half = rig({ busy: () => false, begin: async () => { calls.push('begin'); return { t: 'unlock_challenge' }; }, endSession() {} });
  const ws2 = await open(half.sw);
  ws2.msg(SHAPES[3]); ws2.msg(SHAPES[2]); await tick();
  assert.deepEqual(results(ws2).map((g) => g.result), ['bridge_too_old', 'bridge_too_old']); assert.deepEqual(calls, []);
});

const unlockSpy = () => {
  const ran = [];
  return { ran, unlock: { busy: () => false, endSession() {}, begin: async (m) => { ran.push('begin'); return { t: 'unlock_challenge', reqId: m.reqId }; },
    run: async (m) => { ran.push('run'); return { t: 'unlock_result', reqId: m.reqId, result: 'ok' }; }, status: () => ({}), cancel: () => ({}) } };
};

test('F18 malformed JSON or a non-object unlock frame is refused (bad_input), never reaches the unlock run, socket stays usable', async () => {
  const { ran, unlock } = unlockSpy();
  const ws = await open(rig(unlock).sw);
  ws.msg('{"t":"unlock","reqId":'); ws.msg('null'); ws.msg('[1]'); await tick();
  assert.deepEqual(ran, []);
  assert.equal(ws.sent.filter((x) => x.t === 'error' && x.code === 'bad_input').length, 3);
  assert.equal(ws.closed, null);
});

test('F18 oversize unlock message refused before parse (messageMaxBytes), nothing run', async () => {
  const { ran, unlock } = unlockSpy();
  const ws = await open(rig(unlock).sw);
  const parsed = [];
  const realParse = JSON.parse;
  const big = JSON.stringify({ t: 'unlock', reqId: 'big', opId: 'o', credentialVersion: 1, challengeId: 'c', envelope: 'A'.repeat(LIMITS.unlock.messageMaxBytes + 10) });
  assert.ok(Buffer.byteLength(big) > LIMITS.unlock.messageMaxBytes);
  JSON.parse = (s, ...a) => { parsed.push(String(s).length); return realParse(s, ...a); };
  try { ws.msg(big); } finally { JSON.parse = realParse; }
  await tick();
  assert.deepEqual(ran, [], 'oversize never reaches the unlock run');
  assert.ok(!parsed.some((n) => n >= Buffer.byteLength(big)), 'the oversize frame is never JSON.parsed');
  const res = results(ws);
  assert.deepEqual(res.map((g) => g.result), ['bad_request']);
  assert.equal(res[0].reqId, undefined, 'nothing read from the frame');
  // every unlock type, t not first, whitespace around the colon: same refusal
  for (const t of ['unlock_begin', 'setup_verify', 'setup_commit', 'unlock_cancel', 'unlock_status', 'unlock_revoke']) {
    ws.msg('{"pad":"' + 'x'.repeat(LIMITS.unlock.messageMaxBytes) + '", "t" : "' + t + '"}');
  }
  await tick();
  assert.equal(results(ws).filter((g) => g.result === 'bad_request').length, 7); assert.deepEqual(ran, []);
  // an unlock type that dodges the literal (escaped `t`) is refused after parse, never run
  ws.msg('{"t":"unl\\u006fck","reqId":"esc","opId":"o"}'); await tick();
  assert.equal(results(ws).at(-1).result, 'bad_request'); assert.deepEqual(ran, []);
  // at the cap an unlock frame still runs; the socket stays usable
  const ok = { t: 'unlock', reqId: 'small', opId: 'o2', credentialVersion: 1, challengeId: 'c', envelope: 'AAAA' };
  ws.msg(ok); await tick();
  assert.deepEqual(ran, ['run']); assert.equal(ws.closed, null);
});

test('F33 unlock_status relays the run object answer (running / final) with the connection identity', async () => {
  const seen = [];
  const unlock = { busy: () => false, endSession() {}, status: (m, c) => { seen.push(c); return { t: 'unlock_result', opId: m.opId, result: 'running' }; } };
  const { sw } = rig(unlock);
  const ws = await open(sw);
  ws.msg({ t: 'unlock_status', reqId: 's', opId: 'o9' }); await tick();
  assert.deepEqual(results(ws).map((x) => x.result), ['running']);
  assert.equal(seen[0].deviceId, 'example-ipad-1', 'identity from the connection, not the body');
});
