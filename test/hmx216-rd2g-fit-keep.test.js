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
