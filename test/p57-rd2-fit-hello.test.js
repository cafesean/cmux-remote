'use strict';
// RD2-f (hello -> fit link) + RD2-d1 (device pref route) + Q3 limits + Q5 serial, HMX-216 p57 § 6.3.1.
// The hello's ptsW/ptsH/scale reach the helper start op as `fit` only for a device with fitToDevice on;
// an old hello (no points) yields the same start op as before, byte for byte. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createScreenWs, validHello, HELLO_KEYS } = require('../lib/screen-ws');
const S = require('../lib/screen-stream');
const F = require('../lib/fit-watchdog');
const { createPairing, serialFor } = require('../lib/pairing');
const cfg = require('../config/limits');
const { bootServer, call } = require('./helpers/server-boot');

const tick = () => new Promise((r) => setImmediate(r));
const OLD_HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60 };
// The literal object the app sends with the RD surface size (cmux-remote-app RD hello, RD2-f).
const APP_HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1, ptsW: 1194, ptsH: 834, scale: 2 };

test('validHello: old hello still valid; ptsW/ptsH/scale optional, validated; HELLO_KEYS lists every key read', () => {
  assert.strictEqual(validHello(OLD_HELLO), true);
  assert.strictEqual(validHello(APP_HELLO), true);
  assert.strictEqual(validHello({ ...APP_HELLO, scale: undefined }), true);
  for (const bad of [{ ptsW: 0 }, { ptsW: -3 }, { ptsH: '834' }, { ptsH: NaN }, { ptsW: Infinity }, { ptsW: 9000 }, { scale: 0 }, { scale: 9 }, { scale: '2' }]) {
    assert.strictEqual(validHello({ ...APP_HELLO, ...bad }), false, JSON.stringify(bad));
  }
  assert.deepStrictEqual([...HELLO_KEYS], ['t', 'v', 'codecs', 'maxW', 'maxH', 'maxFps', 'clientTs', 'ptsW', 'ptsH', 'scale', 'fit']);   // fit: HMX-216 RD-FIT
  for (const k of Object.keys(APP_HELLO)) assert.ok(HELLO_KEYS.includes(k), k);
});

test('fitWant: device pref on + points + serial only; query round trip; no want = no query keys', () => {
  const on = { fitToDevice: true };
  assert.strictEqual(F.fitWant({}, APP_HELLO, 7), null, 'pref absent = off');
  assert.strictEqual(F.fitWant({ fitToDevice: false }, APP_HELLO, 7), null);
  assert.strictEqual(F.fitWant(on, OLD_HELLO, 7), null, 'old hello: no points, no fit');
  assert.strictEqual(F.fitWant(on, APP_HELLO, 0), null, 'Q5: no default serial');
  const want = F.fitWant(on, APP_HELLO, 7);
  assert.deepStrictEqual(want, { ptsW: 1194, ptsH: 834, scale: 2, serial: 7 });
  assert.deepStrictEqual(F.fitWant(on, { ptsW: 393, ptsH: 852 }, 7).scale, 1);
  assert.deepStrictEqual(F.wantToQuery(null), {});
  const sp = new URLSearchParams({ displayId: '1', gen: '1', epoch: '0', ...F.wantToQuery(want) });
  assert.deepStrictEqual(F.wantFromQuery(sp), want);
  assert.strictEqual(F.wantFromQuery(new URLSearchParams({ displayId: '1' })), null);
  assert.strictEqual(F.wantFromQuery(new URLSearchParams({ fitW: '1194', fitH: 'x', fitScale: '2', fitSerial: '7' })), null);
});

test('Q3: the Bridge fit object carries the LIMITS rows, from config/limits.js only', async () => {
  const w = F.createFitWatchdog({ journalPath: '/state/rd2-journal.json', mkdir: () => {}, lookup: () => ({ bin: '/x' }),
    execFile: (b, a, o, cb) => cb(null, '{"fit":"available"}') });
  const want = { ptsW: 1194, ptsH: 834, scale: 2, serial: 7 };
  assert.strictEqual(w.finish(want), null, 'gate not probed');
  await w.availability();
  assert.deepStrictEqual(w.finish(want), { ...want, journal: '/state/rd2-journal.json',
    minShortEdgePt: cfg.get('screenFit', 'fitMinShortEdgePt'), maxLongEdgePt: cfg.get('screenFit', 'fitMaxLongEdgePt'), refreshHz: cfg.get('screenFit', 'fitRefreshHz') });
  assert.strictEqual(w.finish(null), null);
});

// ---- screen-ws: the want reaches bridge.open only when the server gives one ----
function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(d); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  return w;
}
function sw(fitWant) {
  const opens = [];
  const s = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, fitWant, kbps: () => 100000, log: () => {},
    bridge: { open: (m, q) => { opens.push(q); return { close() {} }; }, op: async () => {}, input: async () => ({ status: 200, body: {} }),
      info: async () => ({ displayId: 5, w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false }) } });
  return { s, opens };
}
async function hello(s, msg) {
  const ws = fakeWs();
  s.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg(msg); for (let i = 0; i < 5; i++) await tick();
  return ws;
}

test('screen-ws: old hello (or no want) opens with the same args as before; a want rides bridge.open', async () => {
  const none = sw(undefined);
  const w0 = await hello(none.s, OLD_HELLO);
  assert.deepStrictEqual(none.opens, [{ display: 1, displayId: 5, gen: 1, epoch: 0 }], 'no fitWant wired: args unchanged');
  w0.close(1000);
  const seen = [];
  const pref = sw((ctx, h) => { seen.push(h); return F.fitWant({ fitToDevice: true }, h, 7); });
  const w1 = await hello(pref.s, OLD_HELLO);
  assert.deepStrictEqual(pref.opens[0], { display: 1, displayId: 5, gen: 1, epoch: 0 }, 'old hello: no fit key at all');
  w1.close(1000);
  const w2 = await hello(pref.s, APP_HELLO);
  assert.deepStrictEqual(pref.opens[1], { display: 1, displayId: 5, gen: 1, epoch: 0, fit: { ptsW: 1194, ptsH: 834, scale: 2, serial: 7 } });
  assert.strictEqual(seen[1].ptsW, 1194);
  w2.close(1000);
  const thrower = sw(() => { throw new Error('x'); });
  const w3 = await hello(thrower.s, APP_HELLO);
  assert.deepStrictEqual(thrower.opens[0], { display: 1, displayId: 5, gen: 1, epoch: 0 }, 'a failing want = no fit');
  w3.close(1000);
});

// ---- screen-stream: the start op the helper reads ----
function fakeSpawn(lines) {
  return () => {
    const p = new EventEmitter();
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
    p.stdin.on('data', (d) => { for (const l of String(d).split('\n')) if (l) lines.push(l); });
    p.kill = () => {}; p.pid = 4242;
    return p;
  };
}
const ss = (lines) => S.createScreenStream({ spawn: fakeSpawn(lines), lookup: () => ({ bin: '/fake/hm-screen-stream' }),
  flags: { view: true, control: false }, log: () => {}, stopAfterMs: 10, backoffMs: [10] });

test('screen-stream: start op without fit is byte-identical to today; with fit it carries the object', () => {
  const today = []; const a = ss(today);
  assert.ok(a.attach(5, 1, { write() {} }).ok);
  const empty = []; const b = ss(empty);
  assert.ok(b.attach(5, 1, { write() {} }, { start: {} }).ok, 'the Bridge route passes {} for no fit');
  const start = (ls) => ls.find((l) => JSON.parse(l).op === 'start');
  assert.strictEqual(start(today), '{"op":"start","gen":1,"displayId":5}');
  assert.strictEqual(start(empty), start(today));
  const fit = { ptsW: 1194, ptsH: 834, scale: 2, serial: 7, journal: '/state/rd2-journal.json', minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60 };
  const withFit = []; const c = ss(withFit);
  const fa = c.attach(5, 1, { write() {} }, { start: { fit } });
  assert.ok(fa.ok);
  assert.deepStrictEqual(JSON.parse(start(withFit)), { op: 'start', gen: 1, displayId: 5, fit });
  // RD2-g: a later viewer without fit on a new gen keeps the fit while the fit viewer is attached ...
  assert.ok(c.attach(5, 2, { write() {} }, { start: {} }).ok);
  assert.deepStrictEqual(JSON.parse(withFit.filter((l) => JSON.parse(l).op === 'start').pop()), { op: 'start', gen: 2, displayId: 5, fit });
  // ... and once the fit viewer left, the next start is byte-identical to today (no fit)
  fa.detach();
  assert.ok(c.attach(5, 3, { write() {} }, { start: {} }).ok);
  assert.strictEqual(withFit.filter((l) => JSON.parse(l).op === 'start').pop(), '{"op":"start","gen":3,"displayId":5}');
  a.stopAll(); b.stopAll(); c.stopAll();
});

// ---- pairing: prefs + serial on the device record ----
test('pairing: fitToDevice default on (RD-FIT; only false is off), set per device, persisted; fitSerial stable u32 stored at first fit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd2p-'));
  const file = path.join(dir, 'devices.json');
  fs.writeFileSync(file, JSON.stringify({ devices: [{ id: 'a1b2c3d4e5f6', deviceName: 'phone', keyHash: 'h'.repeat(64), createdAt: 1 }] }));
  const p = createPairing({ file, serverToken: 'example-token', log: { error() {} } });
  assert.deepStrictEqual(p.screenPrefs('a1b2c3d4e5f6'), { fitToDevice: true });
  assert.strictEqual(p.screenPrefs('nope'), null);
  assert.strictEqual(p.setScreenPrefs('nope', { fitToDevice: true }), 'not_found');
  assert.strictEqual(p.setScreenPrefs('a1b2c3d4e5f6', { fitToDevice: true }), 'ok');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0].fitToDevice, true);
  const s = p.fitSerial('a1b2c3d4e5f6');
  assert.ok(Number.isInteger(s) && s >= 1 && s <= 0xffffffff);
  assert.strictEqual(s, serialFor('a1b2c3d4e5f6'));
  assert.strictEqual(s, require('crypto').createHash('sha256').update('a1b2c3d4e5f6').digest().readUInt32BE(0));
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0].fitSerial, s, 'stored at first fit');
  assert.notStrictEqual(serialFor('a1b2c3d4e5f7'), s);
  const again = createPairing({ file, serverToken: 'example-token', log: { error() {} } });
  assert.strictEqual(again.fitSerial('a1b2c3d4e5f6'), s);
  assert.deepStrictEqual(again.screenPrefs('a1b2c3d4e5f6'), { fitToDevice: true });
});

// ---- the real server: POST /api/screen/prefs over the device's own credential ----
const TOKEN = 'srv-token-for-tests';
async function pairOne(base, name) {
  const { json } = await call(base, 'POST', '/api/pair/start', { token: TOKEN });
  const r = await call(base, 'POST', '/api/pair/claim', { body: { code: json.code, deviceName: name || 'phone' } });
  assert.strictEqual(r.status, 200);
  return r.json.deviceKey;
}
test('POST /api/screen/prefs: own device credential only; default on (RD-FIT); revoked refused; stored on the record', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd2s-'));
  const devices = path.join(dir, 'devices.json');
  const s = await bootServer({ env: { SERVER_TOKEN: TOKEN, DEVICES_FILE: devices, PUBLIC_URL: 'https://mux.example.test' } });
  try {
    const key = await pairOne(s.base);
    const other = await pairOne(s.base, 'tablet');
    assert.deepStrictEqual((await call(s.base, 'GET', '/api/screen/prefs', { token: key })).json, { fitToDevice: true }, 'on for a new pairing (RD-FIT)');
    assert.strictEqual((await call(s.base, 'POST', '/api/screen/prefs', { body: { fitToDevice: true } })).status, 401);
    assert.strictEqual((await call(s.base, 'POST', '/api/screen/prefs', { token: TOKEN, body: { fitToDevice: true } })).status, 403, 'server token is not a device');
    assert.strictEqual((await call(s.base, 'POST', '/api/screen/prefs', { token: key, body: { fitToDevice: 'yes' } })).status, 400);
    assert.strictEqual((await call(s.base, 'POST', '/api/screen/prefs', { token: key, body: { fitToDevice: true, id: 'x' } })).status, 400);
    const ok = await call(s.base, 'POST', '/api/screen/prefs', { token: key, body: { fitToDevice: false } });
    assert.strictEqual(ok.status, 200); assert.deepStrictEqual(ok.json, { fitToDevice: false });
    const recs = JSON.parse(fs.readFileSync(devices, 'utf8')).devices;
    assert.deepStrictEqual(recs.map((d) => d.fitToDevice === false), [true, false], 'only the presenting device');
    assert.deepStrictEqual((await call(s.base, 'GET', '/api/screen/prefs', { token: other })).json, { fitToDevice: true });
    const id = recs[0].id;
    assert.strictEqual((await call(s.base, 'DELETE', `/api/pair/devices/${id}`, { token: TOKEN })).status, 200);
    assert.strictEqual((await call(s.base, 'POST', '/api/screen/prefs', { token: key, body: { fitToDevice: false } })).status, 401, 'revoked');
  } finally { await s.stop(); }
});
