'use strict';
// RD2-c / RD2-e: Bridge fit watchdog + SPI gate. Fake helper (execFile stub): no display is touched.
const test = require('node:test');
const assert = require('node:assert');
const { createFitWatchdog } = require('../lib/fit-watchdog');
const { LIMITS } = require('../config/limits');

const J = '/example/state/rd2-journal.json';
function make({ exists = true, reply, lookupErr = false } = {}) {
  const calls = [], logs = [];
  const w = createFitWatchdog({ journalPath: J, log: (m) => logs.push(m), exists: () => exists, mkdir: () => {},
    lookup: () => (lookupErr ? { error: 'helper_missing' } : { bin: '/example/hm-screen-stream' }),
    execFile: (bin, args, opts, cb) => { calls.push({ bin, args, opts }); const r = reply(args); setImmediate(() => cb(r.err || null, r.out || '')); } });
  return { w, calls, logs };
}

test('LIMITS rows from the spec table', () => {
  assert.deepStrictEqual({ ...LIMITS.screenFit }, { fitMinShortEdgePt: 768, fitMaxLongEdgePt: 3072, fitRefreshHz: 60, fitRestoreTimeoutMs: 3000 });
});

test('no journal on disk: no helper run', async () => {
  const { w, calls } = make({ exists: false, reply: () => ({}) });
  assert.strictEqual(await w.check('bridge_start'), 'none');
  assert.strictEqual(calls.length, 0);
});

test('journal on disk: --fit-restore with the limits timeout, restored on exit 0', async () => {
  const { w, calls, logs } = make({ reply: () => ({ out: '{"outcome":"restored"}\n' }) });
  assert.strictEqual(await w.check('helper_exit'), 'restored');
  assert.deepStrictEqual(calls[0].args, ['--fit-restore', J]);
  assert.strictEqual(calls[0].opts.timeout, 3000);
  assert.strictEqual(calls[0].opts.killSignal, 'SIGKILL');
  assert.match(logs[0], /rd2 watchdog helper_exit outcome=restored/);
});

test('owner alive: exit 3 = wait, nothing logged as failed', async () => {
  const { w, logs } = make({ reply: () => ({ err: Object.assign(new Error('x'), { code: 3 }), out: '{"outcome":"wait"}' }) });
  assert.strictEqual(await w.check('bridge_start'), 'wait');
  assert.ok(!logs.some((l) => l.includes('rd2-restore-failed')));
});

test('timeout or failed restore logs rd2-restore-failed', async () => {
  const t = make({ reply: () => ({ err: Object.assign(new Error('t'), { killed: true, signal: 'SIGKILL' }) }) });
  assert.strictEqual(await t.w.check('helper_exit'), 'failed');
  assert.match(t.logs[0], /^rd2-restore-failed reason=helper_exit cause=timeout/);
  const f = make({ reply: () => ({ err: Object.assign(new Error('f'), { code: 4 }) }) });
  assert.strictEqual(await f.w.check('bridge_start'), 'failed');
  assert.match(f.logs[0], /cause=exit_4/);
});

test('concurrent checks share one helper run', async () => {
  const { w, calls } = make({ reply: () => ({ out: '{"outcome":"none"}' }) });
  await Promise.all([w.check('helper_exit'), w.check('bridge_start')]);
  assert.strictEqual(calls.length, 1);
});

test('availability probed once: available | unsupported', async () => {
  const a = make({ reply: () => ({ out: '{"fit":"available"}\n' }) });
  assert.strictEqual(await a.w.availability(), 'available');
  assert.strictEqual(await a.w.availability(), 'available');
  assert.strictEqual(a.calls.length, 1);
  assert.deepStrictEqual(a.calls[0].args, ['--fit-probe']);
  assert.strictEqual(await make({ reply: () => ({ out: '{"fit":"unsupported"}' }) }).w.availability(), 'unsupported');
  assert.strictEqual(await make({ lookupErr: true, reply: () => ({}) }).w.availability(), 'unsupported');
});

test('request only when the device pref is on (default off) and fit is available', async () => {
  const { w } = make({ reply: () => ({ out: '{"fit":"available"}' }) });
  const view = { ptsW: 1194, ptsH: 834, scale: 2 };
  assert.strictEqual(w.request({ fitToDevice: true }, view, 7), null, 'gate not probed yet');
  await w.availability();
  assert.strictEqual(w.request({}, view, 7), null, 'pref absent = off');
  assert.strictEqual(w.request({ fitToDevice: false }, view, 7), null);
  assert.deepStrictEqual(w.request({ fitToDevice: true }, view, 7), { ptsW: 1194, ptsH: 834, scale: 2, serial: 7, journal: J,
    minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60 });
  assert.strictEqual(w.request({ fitToDevice: true }, view, undefined), null, 'Q5: serial required, no default 1');
  assert.strictEqual(w.request({ fitToDevice: true }, { ptsW: 0, ptsH: 834 }, 7), null);
});

// RD2-J: the journal's parent folder is made by the Bridge (clean install has no ~/.config/cmux-remote).
test('journal parent folder missing: created 0700 at creation, request returns a fit object', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rd2j-'));
  try {
    const journal = path.join(home, '.config', 'cmux-remote', 'rd2-journal.json');
    const logs = [];
    const w = createFitWatchdog({ journalPath: journal, log: (m) => logs.push(m),
      lookup: () => ({ bin: '/example/hm-screen-stream' }),
      execFile: (bin, args, opts, cb) => setImmediate(() => cb(null, '{"fit":"available"}')) });
    const dir = path.dirname(journal);
    assert.ok(fs.statSync(dir).isDirectory());
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    assert.deepStrictEqual(logs, []);
    await w.availability();
    const r = w.request({ fitToDevice: true }, { ptsW: 1194, ptsH: 834, scale: 2 }, 7);
    assert.strictEqual(r.journal, journal);
    assert.strictEqual(r.serial, 7);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('journal parent folder cannot be created: one log line, request null', async () => {
  const logs = [];
  const w = createFitWatchdog({ journalPath: J, log: (m) => logs.push(m),
    mkdir: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    lookup: () => ({ bin: '/example/hm-screen-stream' }),
    execFile: (bin, args, opts, cb) => setImmediate(() => cb(null, '{"fit":"available"}')) });
  await w.availability();
  assert.strictEqual(w.request({ fitToDevice: true }, { ptsW: 1194, ptsH: 834, scale: 2 }, 7), null);
  assert.strictEqual(w.request({ fitToDevice: true }, { ptsW: 1194, ptsH: 834, scale: 2 }, 7), null);
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0], /^rd2 fit journal dir unavailable dir=\/example\/state cause=EACCES/);
});
