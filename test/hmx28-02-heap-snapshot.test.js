'use strict';
// HMX28-02: SIGUSR2 heap snapshot (lib/heap-snapshot.js) and the snapshot diff script (scripts/heap-diff.mjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const hs = require('../lib/heap-snapshot');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hmx28-02-'));
const fixedNow = () => new Date('2026-01-02T03:04:05.678Z');
const fakeWrite = (body = 'x'.repeat(10)) => (p) => { fs.writeFileSync(p, body); return p; };

test('guard: HEAP_SNAPSHOT_MAX_FILES comes from LIMITS heapSnapshot.maxFiles (2)', () => {
  assert.equal(hs.HEAP_SNAPSHOT_MAX_FILES, 2);
  assert.equal(require('../config/limits').LIMITS.heapSnapshot.maxFiles, 2);
});

test('logsDir: HYPRMUX_LOGS_DIR, then CMUX_REMOTE_LOG_DIR, then ~/Library/Logs/cmux-remote; relative ignored', () => {
  assert.equal(hs.logsDir({ HYPRMUX_LOGS_DIR: '/state/logs', CMUX_REMOTE_LOG_DIR: '/other' }, '/home/u'), '/state/logs');
  assert.equal(hs.logsDir({ HYPRMUX_LOGS_DIR: 'rel/logs', CMUX_REMOTE_LOG_DIR: '/other' }, '/home/u'), '/other');
  assert.equal(hs.logsDir({}, '/home/u'), '/home/u/Library/Logs/cmux-remote');
});

test('SIGUSR2 writes one snapshot: 0600, heap-<time>.heapsnapshot, one log line with basename/bytes/ms only', async () => {
  const dir = path.join(tmpDir(), 'logs');   // missing dir is created
  const lines = []; const proc = new EventEmitter();
  let done; const finished = new Promise((r) => { done = r; });
  const snap = hs.install({ process: proc, dir, now: fixedNow, write: (p) => { const r = fakeWrite()(p); setImmediate(done); return r; }, log: (m) => lines.push(m) });
  assert.equal(snap.dir, dir);
  proc.emit('SIGUSR2');
  await finished; await new Promise((r) => setImmediate(r));
  const files = fs.readdirSync(dir);
  assert.deepEqual(files, ['heap-2026-01-02T03-04-05.678Z.heapsnapshot']);
  assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^heap-snapshot path=heap-2026-01-02T03-04-05\.678Z\.heapsnapshot bytes=10 ms=\d+$/);
  assert.ok(!lines[0].includes(dir), 'never the full path');
});

test('a second signal while one is being written is skipped (busy)', async () => {
  const dir = tmpDir(); const lines = [];
  let release; const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const snap = hs.createHeapSnapshotter({ dir, now: fixedNow, log: (m) => lines.push(m), write: async (p) => { calls++; await gate; return fakeWrite()(p); } });
  const first = snap.take();
  const second = await snap.take();
  assert.deepEqual(second, { ok: false, reason: 'busy' });
  release();
  const r1 = await first;
  assert.equal(r1.ok, true);
  assert.equal(calls, 1);
  assert.deepEqual(lines.filter((l) => l.includes('skipped')), ['heap-snapshot skipped reason=busy']);
  // Not busy any more: the next one is written.
  const third = await hs.createHeapSnapshotter({ dir, now: () => new Date('2026-01-02T03:09:00.000Z'), log: () => {}, write: fakeWrite() }).take();
  assert.equal(third.ok, true);
});

test('count guard: with 2 heap files in the dir the signal is refused and nothing is written', async () => {
  const dir = tmpDir(); const lines = [];
  fs.writeFileSync(path.join(dir, 'heap-a.heapsnapshot'), '');
  fs.writeFileSync(path.join(dir, 'heap-b.heapsnapshot'), '');
  fs.writeFileSync(path.join(dir, 'bridge.log'), '');   // other files do not count
  let calls = 0;
  const r = await hs.createHeapSnapshotter({ dir, log: (m) => lines.push(m), write: (p) => { calls++; return fakeWrite()(p); } }).take();
  assert.deepEqual(r, { ok: false, reason: 'limit' });
  assert.equal(calls, 0);
  assert.deepEqual(lines, ['heap-snapshot skipped reason=limit']);
  assert.equal(fs.readdirSync(dir).length, 3);
});

test('count guard: 1 file present -> one more is written, then the limit holds', async () => {
  const dir = tmpDir(); const lines = [];
  fs.writeFileSync(path.join(dir, 'heap-a.heapsnapshot'), '');
  let t = 0; const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++));
  const snap = hs.createHeapSnapshotter({ dir, now, log: (m) => lines.push(m), write: fakeWrite() });
  assert.equal((await snap.take()).ok, true);
  assert.deepEqual(await snap.take(), { ok: false, reason: 'limit' });
  assert.equal(hs.countHeapFiles(dir), 2);
});

test('a failed write logs a reason code only and frees the lock', async () => {
  const dir = tmpDir(); const lines = [];
  const snap = hs.createHeapSnapshotter({ dir, log: (m) => lines.push(m), write: () => { const e = new Error('disk said no /private/path'); e.code = 'ENOSPC'; throw e; } });
  assert.deepEqual(await snap.take(), { ok: false, reason: 'failed' });
  assert.deepEqual(lines, ['heap-snapshot failed reason=ENOSPC']);
});

test('real v8.writeHeapSnapshot under this runtime writes a parseable V8 snapshot', async () => {
  const dir = tmpDir(); const lines = [];
  const r = await hs.createHeapSnapshotter({ dir, log: (m) => lines.push(m) }).take();
  assert.equal(r.ok, true);
  assert.ok(r.bytes > 1000);
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  const { parseSnapshot, groupStats } = await import('../scripts/heap-diff.mjs');
  const s = groupStats(parseSnapshot(fs.readFileSync(r.file)));
  assert.ok(s.reachable > 100);
});

const FIX = path.join(__dirname, 'fixtures', 'hmx28-02');

test('heap-diff: tiny fixtures -> Foo grows by 2 instances and 248 retained bytes; weak-only Cache retains 0', async () => {
  const { parseSnapshot, groupStats, diff, report } = await import('../scripts/heap-diff.mjs');
  const a = groupStats(parseSnapshot(fs.readFileSync(path.join(FIX, 'a.heapsnapshot'))));
  const b = groupStats(parseSnapshot(fs.readFileSync(path.join(FIX, 'b.heapsnapshot'))));
  assert.deepEqual(b.groups.get('Foo'), { count: 3, self: 72, retained: 372 });
  assert.deepEqual(b.groups.get('Holder'), { count: 1, self: 32, retained: 404 });
  assert.deepEqual(b.groups.get('(string)'), { count: 3, self: 300, retained: 300 });
  assert.equal(b.groups.get('Cache').retained, 0);
  const rows = diff(a, b);
  const foo = rows.find((r) => r.group === 'Foo');
  assert.equal(foo.dCount, 2); assert.equal(foo.dRetained, 248);
  const out = report(rows, 25);
  assert.match(out, /^top 25 by retained-size growth/);
  assert.match(out, /top 25 by count growth/);
  assert.ok(!out.includes('secret-string-contents'), 'string contents never print');
  // Count table: Foo and (string) (+2 each) lead.
  const countTable = out.split('top 25 by count growth')[1].split('\n').slice(2, 4).map((l) => l.split('\t')[0]).sort();
  assert.deepEqual(countTable, ['(string)', 'Foo']);
});

test('heap-diff CLI prints both tables without string contents', () => {
  const { execFileSync } = require('child_process');
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'heap-diff.mjs'), path.join(FIX, 'a.heapsnapshot'), path.join(FIX, 'b.heapsnapshot'), '--top', '3'], { encoding: 'utf8' });
  assert.match(out, /top 3 by retained-size growth/);
  assert.ok(!out.includes('secret-string-contents'));
});
