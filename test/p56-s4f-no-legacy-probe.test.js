'use strict';
// p56 S4f — no legacy capture as a grant check. macOS 15+ raises "bypass the system private window picker"
// for screencapture-style capture right after Screen Recording is granted, over the setup checklist.
// The grant is read without capturing; dialog OCR (a screencapture) runs only while a viewer is watching.
// FAKE osascript / screencapture only: never reads the real screen.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMacScreen } = require('../lib/mac-screen');
const { createRdSetup, runHelperPreflight } = require('../lib/rd-setup');

const ROOT = path.join(__dirname, '..');

test('bridge.js runs no start-up capture probe and no capture-based info probe', () => {
  const src = fs.readFileSync(path.join(ROOT, 'bridge.js'), 'utf8');
  assert.ok(!/macScreen\.probeCapture\(\)/.test(src), 'start-up probeCapture call is gone');
  assert.ok(/probeCapture: false/.test(src), 'info() never probes with a capture');
  assert.ok(/setViewerActive\(\(\) => screenStream\.viewerCount\(\) > 0\)/.test(src), 'OCR gate follows stream viewers');
});

function fakes() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p56-s4f-'));
  const log = path.join(dir, 'cap.log');
  fs.writeFileSync(path.join(dir, 'screencapture'), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'osascript'), '#!/bin/sh\ncat >/dev/null\necho \'{"displays":[{"n":1}],"canControl":true,"secureInput":false,"locked":false}\'\n', { mode: 0o755 });
  const caps = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean); } catch (_) { return []; } };
  return { dir, caps };
}

test('info() before any shot answers the grant truth and never captures (also with refreshGrant)', async (t) => {
  const { dir, caps } = fakes();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let truth = null, refreshed = 0;
  const env = { SCREEN_VIEW: '1', SCREEN_OSASCRIPT_BIN: path.join(dir, 'osascript'), SCREEN_SCREENCAPTURE_BIN: path.join(dir, 'screencapture') };
  const ms = createMacScreen({ env, host: '127.0.0.1', log: () => {}, probeCapture: false, captureGranted: () => truth,
    refreshGrant: async () => { refreshed++; }, childEnv: () => ({ PATH: '/usr/bin:/bin' }) });
  let r = await ms.info();
  assert.equal(r.status, 200);
  assert.equal(r.body.canCapture, 'unknown');
  truth = true;
  r = await ms.info();
  assert.equal(r.body.canCapture, true, 'grant read without capture ticks the checklist row');
  truth = false;
  r = await ms.info();
  assert.equal(r.body.canCapture, false);
  assert.equal(refreshed, 3, 'each info re-reads the grant (checklist ticks while open)');
  assert.equal(caps().length, 0, 'no screencapture ran');
});

test('dialog OCR is viewer-only: granted alone does not capture; a streaming viewer allows it (D253 kept)', () => {
  let viewer = false, truth = true;
  const ms = createMacScreen({ env: { SCREEN_VIEW: '1' }, host: '127.0.0.1', log: () => {}, captureGranted: () => truth });
  ms.setViewerActive(() => viewer);
  assert.equal(ms.ocrAllowed(), false, 'background dialog poll with a known grant: no OCR capture');
  viewer = true;
  assert.equal(ms.ocrAllowed(), true, 'a viewer streaming: OCR allowed');
  truth = null;
  assert.equal(ms.ocrAllowed(), false, 'unknown grant: never');
  truth = false;
  assert.equal(ms.ocrAllowed(), false, 'known missing: never');
});

test('rd-setup: helper preflight fills Screen Recording truth when the window-name check cannot tell', async () => {
  const mk = (helper) => createRdSetup({ platform: 'darwin', flags: () => ({ view: true, control: true }),
    runProbe: async () => ({ 'screen-recording': false, accessibility: true, truth: null, windows: 0, named: 0 }), helperPreflight: helper });
  let s = await mk(async () => ({ screenRecording: true, accessibility: true })).status();
  let row = s.perms.find((x) => x.id === 'screen-recording');
  assert.equal(row.source, 'truth'); assert.equal(row.granted, true);
  s = await mk(async () => ({ screenRecording: false, accessibility: true })).status();
  row = s.perms.find((x) => x.id === 'screen-recording');
  assert.equal(row.source, 'truth'); assert.equal(row.granted, false, 'known missing -> D253 never captures');
  s = await mk(async () => null).status();
  row = s.perms.find((x) => x.id === 'screen-recording');
  assert.notEqual(row.source, 'truth', 'no helper answer -> still unknown');
});

test('runHelperPreflight parses the helper line and tolerates a missing binary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p56-s4f-h-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'hm-screen-stream');
  fs.writeFileSync(bin, '#!/bin/sh\n[ "$1" = "--preflight" ] || exit 2\necho \'{"accessibility":false,"screenRecording":true}\'\n', { mode: 0o755 });
  assert.deepEqual(await runHelperPreflight(bin), { screenRecording: true, accessibility: false });
  assert.equal(await runHelperPreflight(path.join(dir, 'nope')), null);
  assert.equal(await runHelperPreflight(null), null);
});
