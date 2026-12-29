'use strict';
// HMX-216 RD2-g reopen (p57 § 6.3.2): scripts/rd2g-reopen-check.js, the two-viewer script the release captain runs on a
// real Mac. Here it runs against its stub (the real screen-ws, ws and screen-stream; a fake helper and a fake Mac whose
// display 1 is the virtual display while a fit runs) and against the fixture logs. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const C = require('../scripts/rd2g-reopen-check');

const FX = path.join(__dirname, 'fixtures', 'rd2g-reopen');
const lines = (f) => fs.readFileSync(path.join(FX, f), 'utf8').split('\n').filter(Boolean);
const FIX_SHA = 'e9989d6';   // "an open on the fitted display attaches to the fit owner"

test('rd2g-reopen judge: the fixed Bridge log passes (attach line, one fit, no refusal)', () => {
  const r = C.judge(lines('fixed.txt'));
  assert.strictEqual(r.verdict, 'PASS', JSON.stringify(r));
  assert.strictEqual(r.counts.attach, 1);
});

test('rd2g-reopen judge: the old behaviour log fails and names why', () => {
  const r = C.judge(lines('old.txt'));
  assert.strictEqual(r.verdict, 'FAIL');
  assert.ok(r.why.some((w) => w.includes("'rd2 fit refused'")), JSON.stringify(r.why));
  assert.ok(r.why.includes('no attach-to-fit-owner line'));
  assert.ok(r.evidence.some((l) => l.includes('rd2 fit refused reason=createRefused')));
});

test('rd2g-reopen judge: more than one helper fails even with the attach line', () => {
  const r = C.judge(lines('fixed.txt'), { helperMax: 2 });
  assert.strictEqual(r.verdict, 'FAIL');
});

test('rd2g-reopen stub: the same iPad reopening while its fit runs attaches to the fit helper -> PASS', async () => {
  const { res, run } = await C.stubRun();
  assert.strictEqual(res.verdict, 'PASS', C.report(res, run));
  assert.strictEqual(run.helperMax, 1);
  assert.strictEqual(run.v1.fallback, 'replaced');
  assert.ok(run.v2.welcome && run.v2.frames > 0, 'viewer 2 gets video');
});

test('rd2g-reopen stub: the Bridge before the fix starts a second helper -> FAIL with the createRefused line', async (t) => {
  let src;
  try { src = execFileSync('git', ['show', FIX_SHA + '^:lib/screen-stream.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'] }).toString(); }
  catch (_) { return t.skip('no git history for ' + FIX_SHA); }
  const base = path.join(__dirname, '..', 'lib', '.rd2g-base-screen-stream.test.js');
  fs.writeFileSync(base, src);
  try {
    const { res, run } = await C.stubRun({ basePath: base });
    assert.strictEqual(res.verdict, 'FAIL', C.report(res, run));
    assert.strictEqual(run.helperMax, 2);
    assert.strictEqual(res.counts.refused, 1);
  } finally { fs.unlinkSync(base); }
});

test('rd2g-reopen stub: a second, different device is refused by the server (one viewer per machine) -> INCONCLUSIVE', async () => {
  const { res, run } = await C.stubRun({ twoDevices: true });
  assert.strictEqual(res.verdict, 'INCONCLUSIVE', C.report(res, run));
  assert.strictEqual(run.v2.fallback, 'viewers');
});
