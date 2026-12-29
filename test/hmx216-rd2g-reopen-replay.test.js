'use strict';
// HMX-216 RD2-g reopen, replay of the owner's Mac mini run on Bridge 0.6.71 (2026-12-29, scripts/rd2g-reopen-check.js:
// FAIL attach=0 fitStart=2 fitRefused=1 helpersMax=2). The fake helper answers with the real helper's wire
// (native/hyprmux-bridge/Sources/HMScreenStream/main.swift start(): the stderr proof line of FitDriver.begin, then
// `display_gone` because the helper's display list never showed the virtual display it had just made), through the real
// exported createScreenStream. Example values only (physical display id 2, virtual display id 75).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const S = require('../lib/screen-stream');

const tick = () => new Promise((r) => setImmediate(r));
const flush = async () => { for (let i = 0; i < 8; i++) await tick(); };
const FIT = { ptsW: 1194, ptsH: 834, scale: 2, serial: 7, journal: '/state/rd2-journal.json', minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60 };
const PHYS = 2, VIRT = 75;
const T_META = 5;

// One virtual display per Mac (macOS refuses a second: FitSession createRefused). Real helper 0.6.71 behaviour:
// - start with a fit, none on the Mac: stderr 'rd2 fit start id=<n> <w>x<h> hidpi=1', then display_gone (its NSScreen list
//   is the one read before the fit; the virtual display never shows in it), never 'started'
// - start with a fit while another helper's virtual display exists: stderr 'rd2 fit refused reason=createRefused', then
//   'started' on the display id it was asked for (it captures that display)
function rig() {
  const r = { procs: [], ops: [], logs: [], world: { virtual: null } };
  r.ss = S.createScreenStream({
    spawn: () => {
      const p = new EventEmitter();
      p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
      p.kill = () => {}; p.pid = 4300 + r.procs.length;
      const meta = (m) => p.stdout.write(S.frame(S.encodePacket({ type: T_META, gen: m.gen }, Buffer.from(JSON.stringify(m)))));
      let mine = null;
      p.stdin.on('data', (d) => {
        for (const l of String(d).split('\n')) {
          if (!l) continue;
          const op = JSON.parse(l); r.ops.push({ proc: p, ...op });
          if (op.op !== 'start') continue;
          if (op.fit && !mine && !r.world.virtual) {
            mine = r.world.virtual = { id: VIRT, owner: p };
            p.stderr.write('rd2 fit start id=' + VIRT + ' ' + op.fit.ptsW + 'x');   // a line split over two chunks
            p.stderr.write(op.fit.ptsH + ' hidpi=1\n');
          } else if (op.fit && !mine) p.stderr.write('rd2 fit refused reason=createRefused\n');
          if (mine) meta({ gen: op.gen, kind: 'display_gone' });
          else meta({ cursor: 'shape', displayId: op.displayId, encH: 1668, encW: 2388, fps: 30, gen: op.gen, kbps: 4000, kind: 'started',
            nativeH: 1668, nativeW: 2388, originX: 0, originY: 0, ptsH: 834, ptsW: 1194, scale: 2 });
        }
      });
      r.procs.push(p); return p;
    },
    lookup: () => ({ bin: '/fake/hm-screen-stream' }), flags: { view: true, control: false }, log: (l) => r.logs.push(l),
    stopAfterMs: 10000, backoffMs: [10], lockState: async () => null });
  r.starts = (p) => r.ops.filter((o) => o.op === 'start' && (!p || o.proc === p));
  return r;
}
const sink = () => ({ write: () => {} });

test('RD2-g reopen replay (0.6.71 log): the same device reopening names the virtual display -> attaches to the fit owner, one helper', async () => {
  const r = rig();
  // viewer 1 opens display 1 = the physical display (id 2) with the iPad's fit
  let v1 = r.ss.attach(PHYS, 1, sink(), { start: { fit: FIT } }); assert.ok(v1.ok);
  await flush();
  // screen-ws heard display_gone each gen: a capture restart = a new stream on a new gen (the 10 s 'helper gen -> N' lines)
  for (let gen = 2; gen <= 7; gen++) {
    v1.detach();                                         // screen-ws openStream closes the old stream first
    v1 = r.ss.attach(PHYS, gen, sink(), { start: { fit: FIT } });
    await flush();
  }
  assert.ok(r.logs.includes('screen-stream: helper gen -> 7 (new viewer gen)'), JSON.stringify(r.logs));
  // viewer 2 (same device) replaces viewer 1; its /screen/info said display 1 = the virtual display (id 75)
  v1.detach();
  const v2 = r.ss.attach(VIRT, 1, sink(), { start: { fit: FIT } }); assert.ok(v2.ok);
  await flush();
  assert.strictEqual(r.procs.length, 1, 'no second helper (the 0.6.71 run: helpersMax=2, rd2 fit refused reason=createRefused)');
  assert.ok(!r.logs.some((l) => l.includes('createRefused')), JSON.stringify(r.logs));
  assert.ok(r.logs.includes('screen-stream: display ' + VIRT + ' is the fitted display of helper ' + PHYS + ', attaching there'), JSON.stringify(r.logs));
  const st = r.starts().pop();
  assert.strictEqual(st.displayId, PHYS, 'the start goes to the fit owner, keyed on the physical display');
  assert.strictEqual(st.gen, 1);
  assert.deepStrictEqual(st.fit, FIT, 'the fit is kept: same size and serial, the helper keeps its virtual display');
  r.ss.stopAll();
});

test('RD2-g reopen replay: once the fit owner restored the layout, the virtual display id is no alias any more', async () => {
  const r = rig();
  const v1 = r.ss.attach(PHYS, 1, sink(), { start: { fit: FIT } });
  await flush();
  r.procs[0].stderr.write('rd2 restore ok reason=no_fit\n');
  await flush();
  r.ss.attach(VIRT, 1, sink(), { start: {} });
  await flush();
  assert.strictEqual(r.procs.length, 2, 'a restored fit leaves no virtual display to attach to');
  v1.detach();
  r.ss.stopAll();
});

test('RD2-g reopen replay: a helper whose fit was refused is never a fit owner', async () => {
  const r = rig();
  r.world.virtual = { id: 99, owner: null };            // another process holds the Mac's one virtual display
  r.ss.attach(PHYS, 1, sink(), { start: { fit: FIT } });
  await flush();
  assert.ok(r.logs.includes('rd2 fit refused reason=createRefused'));
  r.ss.attach(99, 1, sink(), { start: {} });
  await flush();
  assert.strictEqual(r.procs.length, 2);
  r.ss.stopAll();
});
