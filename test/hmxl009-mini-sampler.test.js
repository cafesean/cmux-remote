'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseLog, analyze, gate, main, sumCounts } = require('../scripts/mini-sampler');
const { LIMITS } = require('../config/limits');

// Literal lines in the shape lib/mem-attribution.js and the list builder write (timestamp from lib/log-ts.js).
function fixture({ spawnsPerMem, buildEverySec }) {
  const lines = ['not a timestamped line'];
  const t0 = Date.parse('2026-12-09T10:00:00.000Z');
  for (let m = 0; m <= 10; m++) {
    const ts = new Date(t0 + m * 60000).toISOString();
    lines.push(`${ts} mem rss=80.1 heapUsed=20.0 external=1.0 arrayBuffers=0.1 streams=${m % 3} streamBuffered=0 inflight=1 inflightOld=GET /cmux/sessions:2:40 spawns=cmux:${spawnsPerMem - 1},tmux:1 spawnsBy=cmux@routes.js:90:${spawnsPerMem - 1},tmux@t.js:5:1 routes=GET /cmux/sessions:5 outbound=0`);
  }
  for (let s = 0; s < 600; s += buildEverySec) {
    lines.push(`${new Date(t0 + s * 1000).toISOString()} list-build ms=${100 + s % 50} steps=tree:1,private:1,unread:1,describe:1 sessions=3 treeReads=${s / buildEverySec} ok`);
  }
  return lines.join('\n') + '\n';
}

test('sumCounts', () => { assert.equal(sumCounts('cmux:3,tmux:4'), 7); assert.equal(sumCounts('-'), 0); });

test('quiet window passes the gate', () => {
  const r = analyze(parseLog(fixture({ spawnsPerMem: 5, buildEverySec: 30 })), { minutes: 10, warmupMin: 2 });
  assert.equal(r.spawnsPerMin, 5 * 8 / 8);   // 8 mem lines after the 2 min warm-up, 8 min span
  assert.equal(r.listBuildsPerMin, 2);
  assert.equal(r.treeReadsDelta, 15);
  assert.equal(r.streamsMax, 2);
  assert.equal(r.inflightOldMax, 1);
  assert.match(r.spawnsByTop, /^cmux@routes\.js:90:32/);
  assert.deepEqual(gate(r), []);
});

test('busy window fails both gates', () => {
  const r = analyze(parseLog(fixture({ spawnsPerMem: 450, buildEverySec: 2 })), { minutes: 10, warmupMin: 2 });
  const f = gate(r);
  assert.equal(f.length, 2);
  assert.ok(r.spawnsPerMin > LIMITS.releaseGate.spawnsPerMin);
});

test('main exit codes and compare table', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-sampler-'));
  const bad = path.join(dir, 'before.log'); const ok = path.join(dir, 'after.log');
  fs.writeFileSync(bad, fixture({ spawnsPerMem: 450, buildEverySec: 2 }));
  fs.writeFileSync(ok, fixture({ spawnsPerMem: 5, buildEverySec: 30 }));
  const out = [];
  assert.equal(await main(['--log', bad, '--minutes', '10', '--label', 'before', '--save', dir], (s) => out.push(s)), 1);
  assert.ok(fs.existsSync(path.join(dir, 'before.json')));
  out.length = 0;
  assert.equal(await main(['--log', ok, '--minutes', '10', '--compare', path.join(dir, 'before.json')], (s) => out.push(s)), 0);
  assert.match(out.join('\n'), /spawns\/min \| 450 \| 5/);
  assert.match(out.join('\n'), /GATE PASS/);
  assert.equal(await main(['--minutes', '10'], () => {}), 2);
  assert.equal(await main(['--log', path.join(dir, 'missing'), '--minutes', '10'], () => {}), 2);
});
