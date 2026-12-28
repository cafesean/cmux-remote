'use strict';
// p57 Q2 (HMX-216 RD2-g): with fit on, screen-ws follows the display the helper says it captures (its `started`
// meta: nativeW/H px, ptsW/H points) for the Welcome sizes and the rate controller, not the physical display's
// size from /screen/info. Fit off: one Welcome, today's bytes. Q1: portrait and landscape. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createScreenWs } = require('../lib/screen-ws');
const { createRateController } = require('../lib/screen-rate');
const { encodePacket, frame } = require('../lib/screen-stream');
const F = require('../lib/fit-watchdog');

const tick = () => new Promise((r) => setImmediate(r));
const HELLO = (ptsW, ptsH) => ({ t: 'hello', v: 1, codecs: ['h264'], maxW: 3840, maxH: 3840, maxFps: 60, clientTs: 1, ptsW, ptsH, scale: 2 });
const OLD_HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 3840, maxH: 3840, maxFps: 60 };
// The physical display /screen/info names (example: a 1440x900 pt Retina panel).
const PHYS = { displayId: 5, w: 2880, h: 1800, displayW: 2880, displayH: 1800, ptsW: 1440, ptsH: 900, originX: 0, originY: 0, scale: 2,
  fps: 30, axTrusted: true, control: true, focusSecure: false };
const meta = (gen, o) => frame(encodePacket({ type: 5, gen }, Buffer.from(JSON.stringify(o))));
// The helper's own started meta (main.swift start(): every field it sends).
const helperStarted = (gen, g) => meta(gen, { kind: 'started', gen, displayId: g.displayId, encW: g.nativeW, encH: g.nativeH, nativeW: g.nativeW,
  nativeH: g.nativeH, ptsW: g.ptsW, ptsH: g.ptsH, originX: 0, originY: 0, scale: g.scale, kbps: 2000, fps: 30, cursor: 'shape' });

function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(d); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = () => w.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d));
  return w;
}
function world(fitWant) {
  const b = { ops: [], push: null, logs: [] };
  const s = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, fitWant, kbps: () => 100000, log: (m) => b.logs.push(m),
    bridge: { open: (m, q, onChunk) => { b.push = onChunk; return { close() {} }; }, op: async (m, o) => { b.ops.push(o); return { status: 200 }; },
      input: async () => ({ status: 200, body: {} }), info: async () => ({ ...PHYS }) } });
  return { s, b };
}
async function open(w, hello) {
  const ws = fakeWs();
  w.s.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg(hello); for (let i = 0; i < 5; i++) await tick();
  return ws;
}
const flush = async () => { for (let i = 0; i < 5; i++) await tick(); };
const welcomes = (ws) => ws.texts().filter((m) => m.t === 'welcome');
const fitOn = () => world((ctx, h) => F.fitWant({ fitToDevice: true }, h, 7));

// Virtual display sizes as FitSize gives them (min short edge 768, HiDPI at scale 2): orientation follows the hello.
const LAND = { displayId: 4242, ptsW: 1194, ptsH: 834, nativeW: 2388, nativeH: 1668, scale: 2 };
const PORT = { displayId: 4242, ptsW: 834, ptsH: 1194, nativeW: 1668, nativeH: 2388, scale: 2 };

for (const [name, v] of [['landscape', LAND], ['portrait', PORT]]) {
  test(`fit on (${name}): the helper's started size reaches Welcome and the rate controller; the Bridge's sizeless started changes nothing`, async () => {
    const w = fitOn();
    const ws = await open(w, HELLO(v.ptsW, v.ptsH));
    assert.strictEqual(welcomes(ws).length, 1);
    w.b.push(meta(1, { kind: 'started', displayId: 5, gen: 1 })); await flush();      // lib/screen-stream.js synthetic started
    assert.strictEqual(welcomes(ws).length, 1, 'no sizes = nothing to follow');
    w.b.push(helperStarted(1, v)); await flush();
    const ws2 = welcomes(ws);
    assert.strictEqual(ws2.length, 2, 'a second Welcome carries the virtual display');
    const last = ws2[1];
    assert.deepStrictEqual([last.w, last.h, last.displayW, last.displayH], [v.nativeW, v.nativeH, v.nativeW, v.nativeH]);
    assert.deepStrictEqual([last.connId, last.gen, last.epoch], [ws2[0].connId, 1, 0], 'same socket, gen, epoch: the app keeps its ids');
    // The rate op after the helper start is sized against the virtual display (aspect of v, never the physical 16:10).
    const rate = w.b.ops.filter((o) => o.op === 'rate').pop();
    assert.ok(rate, 'rate op sent on helper start');
    assert.deepStrictEqual([rate.w, rate.h], [v.nativeW, v.nativeH]);
    assert.ok(w.b.logs.some((l) => l.includes(`fit display ${v.ptsW}x${v.ptsH} pt ${v.nativeW}x${v.nativeH} px`)), w.b.logs.join('\n'));
    // A second started of the same size (rate-driven restart in a new gen keeps the fit) sends no further Welcome.
    w.b.push(helperStarted(1, v)); await flush();
    assert.strictEqual(welcomes(ws).length, 2);
    ws.close(1000);
  });
}

test('fit on, helper refused the fit (started names the physical display): no second Welcome, sizes as /screen/info', async () => {
  const w = fitOn();
  const ws = await open(w, HELLO(1194, 834));
  w.b.push(helperStarted(1, { displayId: 5, ptsW: 1440, ptsH: 900, nativeW: 2880, nativeH: 1800, scale: 2 })); await flush();
  const ws2 = welcomes(ws);
  assert.strictEqual(ws2.length, 1);
  assert.deepStrictEqual([ws2[0].w, ws2[0].h], [2880, 1800]);
  ws.close(1000);
});

test('fit on: a started meta of another gen is ignored', async () => {
  const w = fitOn();
  const ws = await open(w, HELLO(1194, 834));
  w.b.push(helperStarted(9, LAND)); await flush();
  assert.strictEqual(welcomes(ws).length, 1);
  ws.close(1000);
});

test('fit off: one Welcome, byte-identical whether or not the helper reports another size', async () => {
  for (const [label, mk, hello] of [['no fitWant wired', () => world(undefined), HELLO(1194, 834)],
    ['pref off', () => world((ctx, h) => F.fitWant({ fitToDevice: false }, h, 7)), HELLO(1194, 834)],
    ['old hello', fitOn, OLD_HELLO]]) {
    const a = mk(); const wa = await open(a, hello);
    const b = mk(); const wb = await open(b, hello);
    b.b.push(helperStarted(1, LAND)); await flush();
    const ra = a.b.ops.filter((o) => o.op === 'rate'), rb = b.b.ops.filter((o) => o.op === 'rate');
    assert.strictEqual(welcomes(wb).length, 1, label);
    const strip = (m) => ({ ...m, connId: 'x', serverTs: 0 });
    assert.deepStrictEqual(strip(welcomes(wb)[0]), strip(welcomes(wa)[0]), label);
    assert.deepStrictEqual(strip(welcomes(wb)[0]), { t: 'welcome', v: 1, connId: 'x', gen: 1, epoch: 0, codec: 'h264', display: 1, w: 2880, h: 1800,
      displayW: 2880, displayH: 1800, fps: 30, inputAllowed: true, focusSecure: false, focusEditable: null, plan: null, serverTs: 0 }, label);   // focusEditable: HMX-216 RD-AUTO-KEYS (null = unknown)
    assert.deepStrictEqual(rb.map((o) => [o.w, o.h]), rb.map(() => [2880, 1800]), label + ': rate stays on the physical size');
    assert.ok(!b.b.logs.some((l) => l.includes('fit display')), label);
    void ra; wa.close(1000); wb.close(1000);
  }
});

test('rate controller native(): same client limits re-applied to the new native size; no change = null', () => {
  const rc = createRateController({ now: () => 0, maxFps: 60, maxW: 1920, maxH: 1920, nativeW: 2880, nativeH: 1800, congestedResHoldMs: 0 });
  assert.deepStrictEqual([rc.rate().w, rc.rate().h], [1920, 1200]);
  assert.strictEqual(rc.native(2880, 1800), null);
  const st = rc.native(1668, 2388);                     // portrait virtual display, capped by maxH 1920
  assert.ok(st); assert.strictEqual(st.reason, 'native');
  assert.deepStrictEqual([rc.rate().w, rc.rate().h], [1342, 1920]);
  assert.strictEqual(rc.native(0, 10), null, 'bad size ignored');
});
