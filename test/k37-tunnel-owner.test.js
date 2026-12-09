'use strict';
// k37 (2026-12-09): a slow lsof or a short listener blip made the tunnel agent SIGTERM itself and drop the tunnel.
// A failed or timed-out read is unknown, never "not ours"; only OWNER_MISS_LIMIT consecutive foreign reads stop it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const owner = require('../lib/tunnel-owner');
const reason = require('../lib/tunnel-reason');

const RUNTIME = '/Applications/Example.app/Contents/MacOS/hyprmux-runtime';
const realpath = (p) => p;

function fakeRun(listen, txt) {
  return (bin, args) => (args.includes('-sTCP:LISTEN') ? listen : txt);
}
const cls = (listen, txt) => owner.classify(4100, { run: fakeRun(listen, txt), realpath, runtime: RUNTIME, uid: 501 });

test('classify: timeouts and errors are unknown, only positive reads are foreign', () => {
  assert.strictEqual(cls({ status: 'timeout', out: '' }), 'lsof_timeout');
  assert.strictEqual(cls({ status: 'error', out: '' }), 'lsof_error');
  assert.strictEqual(cls({ status: 'nomatch', out: '' }), 'no_listener');
  assert.strictEqual(cls({ status: 'ok', out: 'p42\n' }, { status: 'timeout', out: '' }), 'lsof_timeout');
  assert.strictEqual(cls({ status: 'ok', out: 'p42\n' }, { status: 'ok', out: 'p42\nn/usr/local/bin/other\n' }), 'listener_not_runtime');
  assert.strictEqual(cls({ status: 'ok', out: 'p42\n' }, { status: 'ok', out: `p42\nn${RUNTIME}\n` }), 'ok');
  assert.strictEqual(owner.classify(4100, { run: fakeRun({ status: 'ok', out: 'p42\n' }), realpath: () => { throw new Error('gone'); }, runtime: RUNTIME, uid: 501 }), 'runtime_missing');
  for (const u of ['lsof_timeout', 'lsof_error', 'runtime_missing']) assert.ok(!owner.FOREIGN.has(u), u);
});

function harness(reads, limit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k37-owner-'));
  const stops = [];
  let i = 0;
  const tick = owner.ownerCheck({
    check: () => reads[i++],
    log: (event, fields) => reason.append(dir, event, fields),
    stop: (why, misses) => stops.push([why, misses]),
    limit,
  });
  for (let n = 0; n < reads.length; n++) tick();
  const core = () => { try { return fs.readFileSync(path.join(dir, 'core.log'), 'utf8'); } catch (_) { return ''; } };
  return { stops, core: core() };
}

test('lsof timeouts never stop the tunnel, however many in a row', () => {
  const { stops, core } = harness(Array(20).fill('lsof_timeout'), owner.OWNER_MISS_LIMIT);
  assert.deepStrictEqual(stops, []);
  assert.match(core, /tunnel-owner-unknown detail=lsof_timeout count=0 limit=3/);
});

test('one foreign read does not stop the tunnel; an ok read resets the count', () => {
  const { stops, core } = harness(['no_listener', 'ok', 'no_listener', 'lsof_timeout', 'ok', 'listener_not_runtime'], 3);
  assert.deepStrictEqual(stops, []);
  assert.match(core, /tunnel-owner-miss detail=no_listener count=1 limit=3/);
  assert.match(core, /tunnel-owner-ok after_misses=1/);
  assert.doesNotMatch(core, /count=2/);
});

test('N consecutive foreign reads stop the tunnel once, with a core.log line per miss', () => {
  const N = owner.OWNER_MISS_LIMIT;
  // An unknown read in the run neither counts nor resets.
  const reads = ['listener_not_runtime', 'lsof_timeout'].concat(Array(N - 1).fill('no_listener'), ['no_listener', 'no_listener']);
  const { stops, core } = harness(reads, N);
  assert.deepStrictEqual(stops, [['no_listener', N]]);
  for (let c = 1; c <= N; c++) assert.match(core, new RegExp(`tunnel-owner-miss detail=\\w+ count=${c} limit=${N}`));
  assert.strictEqual(core.split('\n').filter((l) => l.includes('tunnel-owner-miss')).length, N, 'no ticks after the stop');
});

test('the limit is a named constant above 1', () => {
  assert.ok(Number.isInteger(owner.OWNER_MISS_LIMIT) && owner.OWNER_MISS_LIMIT > 1);
});
