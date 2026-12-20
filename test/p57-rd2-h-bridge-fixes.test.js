'use strict';
// RD2-h (HMX-216, fixes from the Bridge 0.6.44 VM run). Fake helper and execFile stubs only: no display is touched.
// 1. Helper stderr: ONLY whole `rd2 ` / `rd2-` lines reach the Bridge log, as-is; every other stderr byte stays dropped.
// 2. Fit gate: a video open before any /screen/info call waits for the probe (bounded) and still carries the fit.
// Example values only.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const S = require('../lib/screen-stream');
const F = require('../lib/fit-watchdog');

const tick = () => new Promise((r) => setImmediate(r));
const flush = async () => { for (let i = 0; i < 6; i++) await tick(); };
const J = '/example/state/rd2-journal.json';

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
    lookup: () => ({ bin: '/example/hm-screen-stream' }), flags: { view: true, control: false }, log: (m) => r.logs.push(m),
    stopAfterMs: 50, backoffMs: [10], lockState: async () => null });
  return r;
}
const sink = () => ({ write: () => {} });

test('proof lines: only rd2 lines, as-is, line-buffered across chunks', () => {
  const out = [];
  const on = S.createProofLines((m) => out.push(m));
  on(Buffer.from('input: safety up after 5 s held\nrd2 fit st'));
  on(Buffer.from('art id=4242 1194x834 hidpi=1\ndry-input: {"t":"key","key":"a"}\n'));
  on(Buffer.from('rd2-restore-failed reason=helper_exit cause=timeout\r\nignored line\n'));
  on(Buffer.from('xrd2 fit start id=1\n rd2 restore ok\nrd2restore\nrd2 restore ok reason=stop'));
  assert.deepStrictEqual(out, ['rd2 fit start id=4242 1194x834 hidpi=1', 'rd2-restore-failed reason=helper_exit cause=timeout']);
  on(Buffer.from('\n'));   // the trailing partial line completes
  assert.deepStrictEqual(out.slice(2), ['rd2 restore ok reason=stop']);
});

test('proof lines: an over-long line is dropped whole, the next line still forwards', () => {
  const out = [];
  const on = S.createProofLines((m) => out.push(m));
  on('rd2 ' + 'x'.repeat(800)); on('y'.repeat(800)); on('z'.repeat(800) + '\nrd2 restore ok reason=eof\n');
  assert.deepStrictEqual(out, ['rd2 restore ok reason=eof']);
});

test('screen-stream: fake helper stderr -> log carries only the rd2 lines, nothing else', async () => {
  const r = rig();
  assert.ok(r.ss.attach(5, 1, sink(), { start: {} }).ok);
  await flush();
  const p = r.procs[0];
  p.stderr.write('ignored line\nrd2 fit start id=4242 1194x834 hidpi=1\n');
  p.stderr.write('dry-input: {"t":"type","text":"example"}\nrd2 fit refused reason=locked\nrd2 resto');
  p.stderr.write('re ok reason=sigterm\n');
  await flush();
  assert.deepStrictEqual(r.logs.filter((l) => l.startsWith('rd2')),
    ['rd2 fit start id=4242 1194x834 hidpi=1', 'rd2 fit refused reason=locked', 'rd2 restore ok reason=sigterm']);
  assert.ok(!r.logs.some((l) => l.includes('dry-input') || l.includes('ignored line')), 'non-rd2 stderr stays dropped');
});

function watchdog({ reply, delayMs = 0, timeoutMs = 3000 } = {}) {
  const calls = [];
  const w = F.createFitWatchdog({ journalPath: J, log: () => {}, exists: () => false, mkdir: () => {}, timeoutMs,
    lookup: () => ({ bin: '/example/hm-screen-stream' }),
    execFile: (bin, args, opts, cb) => { calls.push({ args, opts }); const v = reply(args); if (v) setTimeout(() => cb(v.err || null, v.out || ''), delayMs); } });
  return { w, calls };
}
const PREF_ON = { fitToDevice: true };
const HELLO = { ptsW: 1194, ptsH: 834, scale: 2 };

test('video open before any info call still carries fit when the pref is on (probe started at Bridge start)', async () => {
  const { w, calls } = watchdog({ reply: () => ({ out: '{"fit":"available"}' }), delayMs: 20 });
  w.availability().catch(() => {});   // bridge.js: probe once at start, non-blocking
  // server side: pref on + hello -> query; bridge side: query -> want
  const q = new URLSearchParams(F.wantToQuery(F.fitWant(PREF_ON, HELLO, 7)));
  const want = F.wantFromQuery(q);
  assert.strictEqual(w.finish(want), null, 'gate not known yet: the old sync path dropped the fit here');
  const fit = await w.finishReady(want);
  assert.deepStrictEqual(fit, { ptsW: 1194, ptsH: 834, scale: 2, serial: 7, journal: J, minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60 });
  assert.strictEqual(calls.filter((c) => c.args[0] === '--fit-probe').length, 1, 'open shares the start probe');
  // and the helper start op carries it
  const r = rig();
  assert.ok(r.ss.attach(5, 1, sink(), { start: fit ? { fit } : {} }).ok);
  await flush();
  assert.deepStrictEqual(r.lines.find((l) => l.op === 'start').fit, fit);
});

test('video open with no probe run at all: finishReady probes itself', async () => {
  const { w, calls } = watchdog({ reply: () => ({ out: '{"fit":"available"}' }) });
  const fit = await w.finishReady({ ptsW: 1194, ptsH: 834, scale: 2, serial: 7 });
  assert.strictEqual(fit.journal, J);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(await w.availability(), 'available');
  assert.strictEqual(calls.length, 1, 'cached');
});

test('pref off / no want: answers at once, no probe; unsupported: null', async () => {
  const { w, calls } = watchdog({ reply: () => ({ out: '{"fit":"unsupported"}' }) });
  assert.strictEqual(F.fitWant({ fitToDevice: false }, HELLO, 7), null);
  assert.strictEqual(await w.finishReady(null), null);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(await w.finishReady({ ptsW: 1194, ptsH: 834, scale: 2, serial: 7 }), null);
});

test('probe that never answers: the open waits at most the probe timeout, then opens without fit', async () => {
  let n = 0;
  const { w } = watchdog({ timeoutMs: 40, reply: () => { n++; return n === 1 ? null : { out: '{"fit":"available"}' }; } });
  const t0 = Date.now();
  assert.strictEqual(await w.finishReady({ ptsW: 1194, ptsH: 834, scale: 2, serial: 7 }), null);
  assert.ok(Date.now() - t0 < 1000, 'bounded');
});

test('probe timed out (helper killed): unsupported for that caller, next caller probes again', async () => {
  let n = 0;
  const { w, calls } = watchdog({ reply: () => (++n === 1 ? { err: Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' }) } : { out: '{"fit":"available"}' }) });
  assert.strictEqual(await w.availability(), 'unsupported');
  assert.strictEqual(await w.availability(), 'available');
  assert.strictEqual(calls.length, 2);
});
