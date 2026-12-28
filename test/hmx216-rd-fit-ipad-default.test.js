'use strict';
// HMX-216 RD-FIT (Sean 2026-12-28: "the resolution of the target desktop ideally fits the iPad"). Cause: the Bridge only
// built a fit want when the device pref fitToDevice was true (default false) and no app code ever set the pref, so an
// iPad never got a fitted display. Now an iPad asks in its hello (fit: true) and the want is built unless the device
// pref is explicitly false. Phones, the Mac app and old app builds send no fit key: today's behaviour. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createScreenWs, validHello, HELLO_KEYS } = require('../lib/screen-ws');
const { encodePacket, frame } = require('../lib/screen-stream');
const F = require('../lib/fit-watchdog');
const { createPairing } = require('../lib/pairing');
const cfg = require('../config/limits');

const tick = () => new Promise((r) => setImmediate(r));
const IPAD_HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 3840, maxH: 3840, maxFps: 60, clientTs: 1, ptsW: 1194, ptsH: 834, scale: 2, fit: true };
const PHONE_HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1, ptsW: 393, ptsH: 852, scale: 3 };

test('hello: fit is an accepted optional boolean key', () => {
  assert.ok(HELLO_KEYS.includes('fit'));
  assert.strictEqual(validHello(IPAD_HELLO), true);
  assert.strictEqual(validHello(PHONE_HELLO), true);
  for (const bad of ['yes', 1, null, {}]) assert.strictEqual(validHello({ ...IPAD_HELLO, fit: bad }), false, JSON.stringify(bad));
});

test('fitWant: an iPad hello (fit: true + points) fits with NO device pref set; the pref can still turn it off', () => {
  assert.deepStrictEqual(F.fitWant({}, IPAD_HELLO, 7), { ptsW: 1194, ptsH: 834, scale: 2, serial: 7 }, 'pref absent = on for a viewer that asks');
  assert.strictEqual(F.fitWant({ fitToDevice: false }, IPAD_HELLO, 7), null, 'explicit off wins');
  assert.strictEqual(F.fitWant({}, PHONE_HELLO, 7), null, 'a phone / the Mac app / an old build sends no fit key: no fit');
  assert.strictEqual(F.fitWant({}, { ...IPAD_HELLO, ptsW: undefined }, 7), null, 'no points, no fit');
  assert.strictEqual(F.fitWant({}, IPAD_HELLO, 0), null, 'Q5: no default serial');
  assert.deepStrictEqual(F.fitWant({ fitToDevice: true }, PHONE_HELLO, 7), { ptsW: 393, ptsH: 852, scale: 3, serial: 7 }, 'a device set on by hand still fits');
});

test('pairing: fitToDevice reads on unless set false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdfit-'));
  const file = path.join(dir, 'devices.json');
  fs.writeFileSync(file, JSON.stringify({ devices: [{ id: 'a1b2c3d4e5f6', deviceName: 'ipad', keyHash: 'h'.repeat(64), createdAt: 1 }] }));
  const p = createPairing({ file, serverToken: 'example-token', log: { error() {} } });
  assert.deepStrictEqual(p.screenPrefs('a1b2c3d4e5f6'), { fitToDevice: true });
  assert.strictEqual(p.setScreenPrefs('a1b2c3d4e5f6', { fitToDevice: false }), 'ok');
  assert.deepStrictEqual(p.screenPrefs('a1b2c3d4e5f6'), { fitToDevice: false });
});

// ---- end to end: the iPad's hello -> the want on bridge.open -> the helper's fit object inside screenFit -> the fitted Welcome ----
function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(d); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = () => w.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d));
  return w;
}
const PHYS = { displayId: 5, w: 2880, h: 1800, displayW: 2880, displayH: 1800, ptsW: 1440, ptsH: 900, originX: 0, originY: 0, scale: 2,
  fps: 30, axTrusted: true, control: true, focusSecure: false };
const started = (gen, g) => frame(encodePacket({ type: 5, gen }, Buffer.from(JSON.stringify({ kind: 'started', gen, displayId: g.displayId, encW: g.nativeW,
  encH: g.nativeH, nativeW: g.nativeW, nativeH: g.nativeH, ptsW: g.ptsW, ptsH: g.ptsH, originX: 0, originY: 0, scale: g.scale, kbps: 2000, fps: 30, cursor: 'shape' }))));

test('iPad viewer, no device pref set: hello asks fit, the start op carries the iPad size inside screenFit, the Welcome follows the fitted display', async () => {
  const b = { opens: [], push: null };
  // server.js wires fitWant to the device record (a paired device, pref never set) exactly like this.
  const dev = { id: 'a1b2c3d4e5f6' };
  const s = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, fitWant: (ctx, h) => F.fitWant(dev, h, 7), kbps: () => 100000, log: () => {},
    bridge: { open: (m, q, onChunk) => { b.opens.push(q); b.push = onChunk; return { close() {} }; }, op: async () => ({ status: 200 }),
      input: async () => ({ status: 200, body: {} }), info: async () => ({ ...PHYS }) } });
  const ws = fakeWs();
  s.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg(IPAD_HELLO); for (let i = 0; i < 5; i++) await tick();
  assert.deepStrictEqual(b.opens[0].fit, { ptsW: 1194, ptsH: 834, scale: 2, serial: 7 });
  // The Bridge turns the want into the helper's fit object (journal + the LIMITS rows).
  const wd = F.createFitWatchdog({ journalPath: '/state/rd2-journal.json', mkdir: () => {}, lookup: () => ({ bin: '/x' }), execFile: (bin, a, o, cb) => cb(null, '{"fit":"available"}') });
  await wd.availability();
  const fit = wd.finish(b.opens[0].fit);
  const minShort = cfg.get('screenFit', 'fitMinShortEdgePt'), maxLong = cfg.get('screenFit', 'fitMaxLongEdgePt');
  assert.deepStrictEqual([fit.minShortEdgePt, fit.maxLongEdgePt], [768, 3072]);
  assert.ok(Math.min(fit.ptsW, fit.ptsH) >= minShort && Math.max(fit.ptsW, fit.ptsH) <= maxLong, 'the iPad size is inside screenFit as sent');
  // The helper reports the fitted display (iPad size at scale 2): the viewer's Welcome follows it.
  b.push(started(1, { displayId: 4242, ptsW: 1194, ptsH: 834, nativeW: 2388, nativeH: 1668, scale: 2 }));
  for (let i = 0; i < 5; i++) await tick();
  const wel = ws.texts().filter((m) => m.t === 'welcome').pop();
  assert.deepStrictEqual([wel.w, wel.h], [2388, 1668]);
  ws.close(1000);
});
