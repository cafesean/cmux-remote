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

test('rd2g-reopen judge: the owner\'s Mac mini run on Bridge 0.6.71 (exact bridge.log lines) fails and names why', () => {
  const r = C.judge(lines('mini-0671.txt'), { helperMax: 2, v1: { welcome: { w: 6016, h: 3384 }, frames: 0 }, v2: { welcome: { w: 2388, h: 1668 }, frames: 200 } });
  assert.strictEqual(r.verdict, 'FAIL');
  assert.deepStrictEqual(r.counts, { attach: 0, refused: 1, fitStarts: 1, helperMax: 2 });
  assert.ok(r.why.includes('viewer 1 got no video (the fit owner never captured its display)'), JSON.stringify(r.why));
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
  assert.ok(run.v1.frames > 0, 'viewer 1 gets video from the fitted display');
  assert.ok(run.v2.welcome && run.v2.frames > 0, 'viewer 2 gets video');
});

// Bridge 0.6.71 as shipped (760bf0e): its helper reads NSScreen once (never sees the virtual display it made, answers
// display_gone, never 'started'), so the Bridge never learnt the fitted display's id. The stub reproduces the owner's run:
// viewer 1 welcomed on the physical display with no video, a second helper, createRefused, viewer 2 on the virtual one.
function baseCopy(sha) {
  const src = execFileSync('git', ['show', sha + ':lib/screen-stream.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  const base = path.join(__dirname, '..', 'lib', '.rd2g-base-' + sha + '-screen-stream.test.js');
  fs.writeFileSync(base, src);
  return base;
}
const BASE_0671 = '760bf0e';
test('rd2g-reopen stub: Bridge 0.6.71 (760bf0e + its helper) -> FAIL like the owner\'s Mac mini run', async (t) => {
  let base; try { base = baseCopy(BASE_0671); } catch (_) { return t.skip('no git history for ' + BASE_0671); }
  try {
    const { res, run } = await C.stubRun({ basePath: base, screens: 'once' });
    assert.strictEqual(res.verdict, 'FAIL', C.report(res, run));
    assert.strictEqual(run.helperMax, 2);
    assert.strictEqual(res.counts.refused, 1);
    assert.strictEqual(res.counts.attach, 0);
    assert.strictEqual(run.v1.frames, 0);
    assert.strictEqual(run.v1.welcome.w, 2880, 'viewer 1 stays on the physical display size');
    assert.ok(run.v2.frames > 0 && run.v2.welcome.w === 2388, 'viewer 2 sees the virtual display through the second helper');
  } finally { fs.unlinkSync(base); }
});

test('rd2g-reopen stub: the Bridge half alone (head screen-stream, 0.6.71 helper) keeps one helper, no picture -> FAIL', async () => {
  const { res, run } = await C.stubRun({ screens: 'once' });
  assert.strictEqual(res.verdict, 'FAIL', C.report(res, run));
  assert.strictEqual(run.helperMax, 1);
  assert.strictEqual(res.counts.refused, 0);
  assert.ok(res.counts.attach >= 1, 'the fit line names the fitted display: the reopen attaches to the fit owner');
  assert.ok(res.why.includes('viewer 1 got no video (the fit owner never captured its display)'), JSON.stringify(res.why));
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
