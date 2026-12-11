'use strict';
// p56 S4c: no TCC prompt from background work before its grant is known granted. Pure gate logic only:
// never runs osascript / screencapture.
const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../lib/tcc-gate');

const st = (ax, sr, src = 'truth') => ({ perms: [
  ...(ax === undefined ? [] : [{ id: 'accessibility', granted: ax, source: 'probe' }]),
  ...(sr === undefined ? [] : [{ id: 'screen-recording', granted: sr, source: src }])] });

test('screenTruth: only the window-name truth counts; preflight-only or no probe = unknown', () => {
  assert.equal(g.screenTruth(null), null);
  assert.equal(g.screenTruth(st(undefined, true, 'probe')), null);
  assert.equal(g.screenTruth(st(undefined, true)), true);
  assert.equal(g.screenTruth(st(undefined, false)), false);
});

test('background capture (start-up probe, polled OCR) only when Screen Recording is KNOWN granted', () => {
  assert.equal(g.backgroundCaptureAllowed(true), true);
  assert.equal(g.backgroundCaptureAllowed(null), false);
  assert.equal(g.backgroundCaptureAllowed(false), false);
});

test('chrome-prompt gate: Accessibility unknown -> no scan, read-only probe kicked, logged once', async () => {
  const logs = []; let refreshed = 0, chromeAsked = 0;
  const gate = g.createChromePromptGate({ axStatus: () => null, refresh: () => { refreshed++; },
    chromeOnScreen: async () => { chromeAsked++; return true; }, log: (m) => logs.push(m) });
  for (let i = 0; i < 5; i++) assert.deepEqual(await gate(), { ok: false, reason: 'grant_unknown' });
  assert.equal(chromeAsked, 0, 'no osascript of any kind while the grant is unknown');
  assert.equal(refreshed, 5);
  assert.equal(logs.length, 1, 'one log line, not one per 8 s poll');
});

test('chrome-prompt gate: Accessibility missing -> no scan; granted + no Chrome window -> no scan; both -> scan', async () => {
  let s = st(false), on = false; const logs = [];
  const gate = g.createChromePromptGate({ axStatus: () => s, chromeOnScreen: async () => on, log: (m) => logs.push(m) });
  assert.equal((await gate()).reason, 'no_accessibility');
  s = st(true);
  assert.equal((await gate()).reason, 'no_chrome');
  on = null;   // owner check failed -> unknown -> still no scan
  assert.equal((await gate()).reason, 'no_chrome');
  on = true;
  assert.deepEqual(await gate(), { ok: true });
  assert.equal(logs.length, 2);
});

test('chrome-prompt gate: a throwing status / owner check never opens the gate', async () => {
  const gate = g.createChromePromptGate({ axStatus: () => { throw new Error('x'); }, chromeOnScreen: async () => true, log: () => {} });
  assert.equal((await gate()).ok, false);
  const gate2 = g.createChromePromptGate({ axStatus: () => st(true), chromeOnScreen: async () => { throw new Error('x'); }, log: () => {} });
  assert.equal((await gate2()).ok, false);
});

test('owner-check JXA sends no Apple event (no System Events / Application())', () => {
  assert.ok(!/System Events|Application\(/.test(g.JXA_OWNER));
  assert.ok(/CGWindowListCopyWindowInfo/.test(g.JXA_OWNER));
});
