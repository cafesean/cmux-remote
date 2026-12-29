'use strict';
// HMX-216 RD2-g (p57 § 6.3.1 / 6.3.2): one fitted viewer at a time, the controlling viewer's want wins, other viewers
// see that display. lib/screen-stream.js keeps the fit per attached viewer: a viewer without a want never ends a
// running fit; the fit ends only when no attached viewer wants one. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const S = require('../lib/screen-stream');

const tick = () => new Promise((r) => setImmediate(r));
const flush = async () => { for (let i = 0; i < 6; i++) await tick(); };
const FIT = { ptsW: 1194, ptsH: 834, scale: 2, serial: 7, journal: '/state/rd2-journal.json', minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60 };
const FIT2 = { ...FIT, ptsW: 1024, ptsH: 768, serial: 8 };

function rig() {
  const r = { procs: [], lines: [], logs: [] };
  r.ss = S.createScreenStream({
    spawn: () => {
      const p = new EventEmitter();
      p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
      p.stdin.on('data', (d) => { for (const l of String(d).split('\n')) if (l) r.lines.push(JSON.parse(l)); });
      p.kill = () => {}; p.pid = 4242;
      r.procs.push(p); return p;
    },
    lookup: () => ({ bin: '/fake/hm-screen-stream' }), flags: { view: true, control: false }, log: (l) => r.logs.push(l),
    stopAfterMs: 50, backoffMs: [10], lockState: async () => null });
  r.lastStart = () => r.lines.filter((l) => l.op === 'start').pop();
  return r;
}
const sink = () => ({ write: () => {} });

test('RD2-g: a viewer without a want on a new gen keeps the running fit (start op still carries it) + log line', async () => {
  const r = rig();
  const a = r.ss.attach(5, 1, sink(), { start: { fit: FIT } }); assert.ok(a.ok);
  await flush();
  assert.deepStrictEqual(r.lastStart().fit, FIT);
  const b = r.ss.attach(5, 2, sink(), { start: {} }); assert.ok(b.ok);
  await flush();
  const st = r.lastStart();
  assert.strictEqual(st.gen, 2);
  assert.deepStrictEqual(st.fit, FIT, 'the fit viewer is still attached: its fit stays');
  assert.ok(r.logs.includes('screen-stream: open without fit kept running fit gen=2'), JSON.stringify(r.logs));
  r.ss.stopAll();
});

test('RD2-g: the fit viewer detaches while another stays -> the next start has no fit', async () => {
  const r = rig();
  const a = r.ss.attach(5, 1, sink(), { start: { fit: FIT } });
  r.ss.attach(5, 1, sink(), { start: {} });
  await flush();
  a.detach();
  r.ss.attach(5, 2, sink(), { start: {} });
  await flush();
  const st = r.lastStart();
  assert.strictEqual(st.gen, 2);
  assert.strictEqual(st.fit, undefined, 'no attached viewer wants a fit: the fit ends');
  r.ss.stopAll();
});

test('RD2-g: helper restart keeps the fit of the still-attached fit viewer, drops it once that viewer left', async () => {
  const r = rig();
  const a = r.ss.attach(5, 1, sink(), { start: { fit: FIT } });
  r.ss.attach(5, 1, sink(), { start: {} });
  await flush();
  r.procs[0].emit('exit', 0);
  await new Promise((res) => setTimeout(res, 40));
  assert.strictEqual(r.procs.length, 2);
  assert.deepStrictEqual(r.lastStart().fit, FIT);
  a.detach();
  r.procs[1].emit('exit', 0);
  await new Promise((res) => setTimeout(res, 40));
  assert.strictEqual(r.procs.length, 3);
  assert.strictEqual(r.lastStart().fit, undefined);
  r.ss.stopAll();
});

test('RD2-g: the newest still-attached viewer with a want wins; when it leaves the older want comes back', async () => {
  const r = rig();
  r.ss.attach(5, 1, sink(), { start: { fit: FIT } });
  const c = r.ss.attach(5, 2, sink(), { start: { fit: FIT2 } });
  await flush();
  assert.deepStrictEqual(r.lastStart().fit, FIT2);
  c.detach();
  r.ss.attach(5, 3, sink(), { start: {} });
  await flush();
  assert.deepStrictEqual(r.lastStart().fit, FIT);
  r.ss.stopAll();
});

// RD2-g criterion 4: screen-ws's rebuild / startGen opens the new gen with the same want (fixed at hello).
const { EventEmitter: EE } = require('events');
const { createScreenWs } = require('../lib/screen-ws');
const Fw = require('../lib/fit-watchdog');
test('RD2-g: a screen-ws rebuild (new gen) opens with the same fit want', async () => {
  const b = { opens: [], push: null };
  const PHYS = { displayId: 5, w: 2880, h: 1800, displayW: 2880, displayH: 1800, ptsW: 1440, ptsH: 900, originX: 0, originY: 0, scale: 2,
    fps: 30, axTrusted: true, control: true, focusSecure: false };
  const s = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, fitWant: (ctx, h) => Fw.fitWant({}, h, 7), kbps: () => 100000, log: () => {},
    bridge: { open: (m, q, onChunk) => { b.opens.push(q); b.push = onChunk; return { close() {} }; }, op: async () => ({ status: 200 }),
      input: async () => ({ status: 200, body: {} }), info: async () => ({ ...PHYS }) } });
  const ws = new EE();
  ws.sent = []; ws.bufferedAmount = 0; ws.send = (d) => { ws.sent.push(d); return true; };
  ws.close = (code) => { if (ws.closed) return; ws.closed = code; ws.emit('close', code); }; ws.markHello = () => {};
  s.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.emit('message', JSON.stringify({ t: 'hello', v: 1, codecs: ['h264'], maxW: 3840, maxH: 3840, maxFps: 60, clientTs: 1, ptsW: 1194, ptsH: 834, scale: 2, fit: true }), false);
  await flush();
  assert.strictEqual(b.opens.length, 1);
  const bad = Buffer.alloc(4); bad.writeUInt32BE(1, 0);   // outer length below the header: deframer error -> rebuild
  b.push(bad); await flush();
  assert.strictEqual(b.opens.length, 2);
  assert.strictEqual(b.opens[1].gen, b.opens[0].gen + 1);
  assert.deepStrictEqual(b.opens[1].fit, b.opens[0].fit);
  assert.deepStrictEqual(b.opens[1].fit, { ptsW: 1194, ptsH: 834, scale: 2, serial: 7 });
  ws.close(1000);
});


// RD2-g reopen (owner's Mac mini log 2026-12-29: 'rd2 fit start id=66' then 19 s later 'rd2 fit refused
// reason=createRefused'): while a fit runs the virtual display is main, so a reopen that resolves display 1 names the
// virtual display's id. It must attach to the helper that owns the fit, never start a second helper on that id.
function startedMeta(r, i, m) {
  r.procs[i].stdout.write(S.frame(S.encodePacket({ type: 5, gen: m.gen }, Buffer.from(JSON.stringify(m)))));
}
test('RD2-g: an open on the fitted display id attaches to the fit helper (no second helper, fit kept)', async () => {
  const r = rig();
  r.ss.attach(5, 1, sink(), { start: { fit: FIT } });
  await flush();
  startedMeta(r, 0, { kind: 'started', gen: 1, displayId: 66, nativeW: 2388, nativeH: 1668, ptsW: 1194, ptsH: 834, scale: 2 });
  await flush();
  const b = r.ss.attach(66, 2, sink(), { start: { fit: FIT } }); assert.ok(b.ok);
  await flush();
  assert.strictEqual(r.procs.length, 1, 'no second helper for the virtual display');
  const st = r.lastStart();
  assert.strictEqual(st.gen, 2);
  assert.strictEqual(st.displayId, 5, 'the start goes to the helper of the physical display');
  assert.deepStrictEqual(st.fit, FIT);
  assert.ok(r.logs.some((l) => l.includes('display 66 is the fitted display of helper 5')), JSON.stringify(r.logs));
  r.ss.stopAll();
});
test('RD2-g: without a running fit an open on another display id still gets its own helper', async () => {
  const r = rig();
  r.ss.attach(5, 1, sink(), { start: {} });
  await flush();
  startedMeta(r, 0, { kind: 'started', gen: 1, displayId: 5, nativeW: 2880, nativeH: 1800, ptsW: 1440, ptsH: 900, scale: 2 });
  await flush();
  r.ss.attach(66, 1, sink(), { start: {} });
  await flush();
  assert.strictEqual(r.procs.length, 2);
  r.ss.stopAll();
});
