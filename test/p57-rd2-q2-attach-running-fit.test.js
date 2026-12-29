'use strict';
// RD2-Q2 (lead ruling, HMX-216 p57 § 6.3.1): a viewer that attaches to a helper already running a fit gets the
// virtual display size. lib/screen-stream.js keeps the helper's last own `started` sizes ONLY while the helper runs
// a fit and puts them (+ fit: true) in the Bridge's started for that viewer; fit off, the Bridge's started is
// today's bytes. lib/screen-ws.js follows those sizes for Welcome and the rate op. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const S = require('../lib/screen-stream');
const { createScreenWs } = require('../lib/screen-ws');
const F = require('../lib/fit-watchdog');

const tick = () => new Promise((r) => setImmediate(r));
const flush = async () => { for (let i = 0; i < 6; i++) await tick(); };
const FIT = { ptsW: 1194, ptsH: 834, scale: 2, serial: 7, journal: '/state/rd2-journal.json', minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60 };
const VIRT = { displayId: 4242, ptsW: 1194, ptsH: 834, nativeW: 2388, nativeH: 1668, originX: 0, originY: 0, scale: 2 };
const PHYS = { displayId: 5, w: 2880, h: 1800, displayW: 2880, displayH: 1800, ptsW: 1440, ptsH: 900, originX: 0, originY: 0, scale: 2,
  fps: 30, axTrusted: true, control: true, focusSecure: false };
const meta = (gen, o) => S.frame(S.encodePacket({ type: 5, gen }, Buffer.from(JSON.stringify(o))));
// The helper's own started meta (main.swift start(): every field it sends).
const helperStarted = (gen, g) => ({ kind: 'started', gen, displayId: g.displayId, encW: g.nativeW, encH: g.nativeH, nativeW: g.nativeW,
  nativeH: g.nativeH, ptsW: g.ptsW, ptsH: g.ptsH, originX: g.originX, originY: g.originY, scale: g.scale, kbps: 2000, fps: 30, cursor: 'shape' });

function rig() {
  const r = { procs: [], lines: [] };
  r.ss = S.createScreenStream({
    spawn: () => {
      const p = new EventEmitter();
      p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
      p.stdin.on('data', (d) => { for (const l of String(d).split('\n')) if (l) r.lines.push(JSON.parse(l)); });
      p.kill = () => {}; p.pid = 4242;
      r.procs.push(p); return p;
    },
    lookup: () => ({ bin: '/fake/hm-screen-stream' }), flags: { view: true, control: false }, log: () => {},
    stopAfterMs: 50, backoffMs: [10], lockState: async () => null });
  r.helperSays = (o) => r.procs[r.procs.length - 1].stdout.write(meta(o.gen, o));
  return r;
}
function sink() {
  const s = { metas: [] };
  const df = S.createDeframer({ onPacket: (p, h) => { if (h.type === 5) s.metas.push(p.subarray(S.LIMITS.HEADER).toString('utf8')); }, onError: () => {} });
  s.write = (b) => df.push(b);
  s.started = () => s.metas.filter((m) => JSON.parse(m).kind === 'started');
  return s;
}

test('screen-stream: fit running -> a viewer attaching to the running helper gets the virtual sizes + fit:true', async () => {
  const r = rig();
  const a = sink(); assert.ok(r.ss.attach(5, 1, a, { start: { fit: FIT } }).ok);
  await flush();
  r.helperSays(helperStarted(1, VIRT)); await flush();
  const b = sink(); assert.ok(r.ss.attach(5, 1, b, { start: { fit: FIT } }).ok);
  await flush();
  assert.strictEqual(r.lines.filter((l) => l.op === 'start').length, 1, 'no new start op: helper already runs this gen');
  const st = b.started().map((m) => JSON.parse(m));
  assert.strictEqual(st.length, 1);
  assert.deepStrictEqual(st[0], { kind: 'started', displayId: 5, gen: 1, nativeW: 2388, nativeH: 1668, ptsW: 1194, ptsH: 834,
    originX: 0, originY: 0, scale: 2, fit: true });
  // a viewer without its own fit on the same gen sees the display the helper runs (controlling viewer's fit wins)
  const c = sink(); assert.ok(r.ss.attach(5, 1, c, { start: {} }).ok);
  await flush();
  assert.strictEqual(JSON.parse(c.started()[0]).fit, true);
  r.ss.stopAll();
});

test('screen-stream: fit off -> the Bridge started for an attaching viewer is byte-identical to today', async () => {
  const r = rig();
  const a = sink(); assert.ok(r.ss.attach(5, 1, a, { start: {} }).ok);
  await flush();
  r.helperSays(helperStarted(1, { ...VIRT, displayId: 5, nativeW: 2880, nativeH: 1800, ptsW: 1440, ptsH: 900 })); await flush();
  const b = sink(); assert.ok(r.ss.attach(5, 1, b).ok);
  await flush();
  assert.deepStrictEqual(b.started(), ['{"kind":"started","displayId":5,"gen":1}']);
  r.ss.stopAll();
});

test('screen-stream: cache ends when a start without fit runs (new gen) or the helper exits', async () => {
  const r = rig();
  const fa = r.ss.attach(5, 1, sink(), { start: { fit: FIT } }); assert.ok(fa.ok);
  await flush();
  r.helperSays(helperStarted(1, VIRT)); await flush();
  // RD2-g: the fit viewer left, so no attached viewer wants a fit; the new gen starts with no fit -> nothing cached
  // even if its started still had sizes
  const keep = r.ss.attach(5, 1, sink(), { start: {} }); assert.ok(keep.ok);
  fa.detach();
  assert.ok(r.ss.attach(5, 2, sink(), { start: {} }).ok);
  await flush();
  r.helperSays(helperStarted(2, { ...VIRT, displayId: 5, nativeW: 2880, nativeH: 1800, ptsW: 1440, ptsH: 900 })); await flush();
  const b = sink(); assert.ok(r.ss.attach(5, 2, b, { start: {} }).ok);
  await flush();
  assert.deepStrictEqual(b.started(), ['{"kind":"started","displayId":5,"gen":2}']);
  r.ss.stopAll();

  const r2 = rig();
  assert.ok(r2.ss.attach(5, 1, sink(), { start: { fit: FIT } }).ok);
  await flush();
  r2.helperSays(helperStarted(1, VIRT)); await flush();
  r2.procs[0].emit('exit', 0);                       // helper gone: the OS reverts the fit, cache dropped
  await new Promise((res) => setTimeout(res, 40));   // backoff restart (fit start op again, nothing cached yet)
  assert.strictEqual(r2.procs.length, 2);
  const c = sink(); assert.ok(r2.ss.attach(5, 2, c, { start: { fit: FIT } }).ok);
  await flush();
  const got = c.started().map((m) => JSON.parse(m));
  assert.ok(got.every((m) => m.fit === undefined && m.nativeW === undefined), JSON.stringify(got));
  r2.ss.stopAll();
});

// ---- screen-ws: the attaching viewer follows the cached sizes ----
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
  const b = { ops: [], push: null };
  const s = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, fitWant, kbps: () => 100000, log: () => {},
    bridge: { open: (m, q, onChunk) => { b.push = onChunk; return { close() {} }; }, op: async (m, o) => { b.ops.push(o); return { status: 200 }; },
      input: async () => ({ status: 200, body: {} }), info: async () => ({ ...PHYS }) } });
  return { s, b };
}
async function open(w, hello) {
  const ws = fakeWs();
  w.s.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg(hello); await flush();
  return ws;
}
const HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 3840, maxH: 3840, maxFps: 60, clientTs: 1, ptsW: 1194, ptsH: 834, scale: 2 };
const welcomes = (ws) => ws.texts().filter((m) => m.t === 'welcome');
const cached = (gen) => ({ kind: 'started', displayId: 5, gen, nativeW: 2388, nativeH: 1668, ptsW: 1194, ptsH: 834, originX: 0, originY: 0, scale: 2, fit: true });

for (const [label, want] of [['own fit want', (ctx, h) => F.fitWant({ fitToDevice: true }, h, 7)], ['no want (another viewer\'s fit)', undefined]]) {
  test(`screen-ws (${label}): the Bridge started with cached fit sizes -> Welcome + rate follow the virtual display`, async () => {
    const w = world(want);
    const ws = await open(w, HELLO);
    assert.strictEqual(welcomes(ws).length, 1);
    w.b.push(meta(1, cached(1))); await flush();
    const wl = welcomes(ws);
    assert.strictEqual(wl.length, 2);
    assert.deepStrictEqual([wl[1].w, wl[1].h, wl[1].displayW, wl[1].displayH], [2388, 1668, 2388, 1668]);
    const rate = w.b.ops.filter((o) => o.op === 'rate').pop();
    assert.deepStrictEqual([rate.w, rate.h], [2388, 1668]);
    ws.close(1000);
  });
}

test('screen-ws, no want: helper sizes WITHOUT the fit marker change nothing (fit-off bytes as before)', async () => {
  const w = world(undefined);
  const ws = await open(w, HELLO);
  w.b.push(meta(1, helperStarted(1, VIRT))); await flush();
  assert.strictEqual(welcomes(ws).length, 1);
  assert.deepStrictEqual([welcomes(ws)[0].w, welcomes(ws)[0].h], [2880, 1800]);
  ws.close(1000);
});
