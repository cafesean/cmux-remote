'use strict';
// HMX-216 p61 RDC-1: your own viewers never lock each other out. The app sends its install id as ?device= on the
// screen socket URL (cmux-remote-app modules/remote-screen/ios/Core/RemoteScreenOpenArgs.swift socketURL). A new
// viewer with the same id as the control holder takes control (one screen-input line, reason=same-device-takeover);
// another device still gets Fallback{viewers}. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createScreenWs } = require('../lib/screen-ws');
const S = require('../lib/screen-stream');

const tick = () => new Promise((r) => setImmediate(r));
const pkt = (h, payload = 'x') => S.frame(S.encodePacket(h, Buffer.from(payload)));
function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = (t) => w.sent.filter((x) => x.t === t);
  return w;
}
function setup() {
  const b = { inputs: [], opens: [], closes: 0, logs: [] };
  const api = {
    open: (m, q, onChunk) => { b.opens.push(q); setImmediate(() => onChunk(pkt({ type: 5, gen: q.gen }, JSON.stringify({ kind: 'started', gen: q.gen })))); return { close: () => { b.closes++; } }; },
    op: async () => undefined,
    input: async (m, body) => { b.inputs.push(body); return { status: 200, body: { ok: true } }; },
    info: async () => ({ w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false }),
  };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: () => null, refuse: () => {}, policy: null, bridge: api, kbps: () => 100000, log: (l) => b.logs.push(l) });
  return { b, sw };
}
// The literal handshake the app sends: the socket URL RSOpenArgs.socketURL builds (machine, display, device) and the
// hello RSSession sends on open (RemoteScreenSession.swift didOpenWithProtocol).
const INSTALL_A = '0f5a7c2e-1b3d-4e6f-8a9b-0c1d2e3f4a5b';   // made-up install ids
const INSTALL_B = '9e8d7c6b-5a4f-4e3d-2c1b-0a9f8e7d6c5b';
const socketUrl = (device) => new URL('wss://mac.example.test/api/cmux/screen/ws?machine=m1&display=1' + (device ? '&device=' + encodeURIComponent(device) : ''));
const HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 };
const SERVER = { kind: 'server' };                                 // the desktop host's own Mac app (SERVER_TOKEN record)
const DEV = (id) => ({ kind: 'device', dev: { id } });
const ctxOf = (cred, device) => ({ req: { headers: { authorization: 'Bearer example-key' } }, u: socketUrl(device), m: { id: 'm1' }, display: 1, policyCtx: { cred } });
async function open(sw, cred, device, ws = fakeWs()) {
  const s = sw.attach(ws, ctxOf(cred, device));
  if (s) { ws.msg(HELLO); await tick(); await tick(); }
  return { ws, s };
}
const takeoverLines = (b) => b.logs.filter((l) => /^screen-input: .*reason=same-device-takeover/.test(l));

test('RDC-1: a second viewer on the same device (server-token Mac app, same install id) takes control', async () => {
  const { b, sw } = setup();
  const a = await open(sw, SERVER, INSTALL_A);
  assert.ok(a.s);
  const n = await open(sw, SERVER, INSTALL_A);
  assert.ok(n.s, 'admitted, not Fallback{viewers}');
  assert.deepStrictEqual(n.ws.texts('fallback'), []);
  assert.strictEqual(sw.session('m1'), n.s);
  assert.deepStrictEqual(a.ws.texts('fallback').at(-1), { t: 'fallback', reason: 'replaced' });
  assert.strictEqual(a.ws.closed, 1000);
  assert.strictEqual(b.closes, 1, 'the old stream closed: video control freed for the new viewer');
  assert.strictEqual(takeoverLines(b).length, 1, b.logs.join('\n'));
  assert.ok(takeoverLines(b)[0].includes('conn=' + a.s.connId + ' -> ' + n.s.connId), takeoverLines(b)[0]);
  assert.ok(!takeoverLines(b)[0].includes(INSTALL_A), 'the install id is never logged');
  assert.strictEqual(n.ws.texts('welcome').length, 1);
});

test('RDC-1: same install id under two device keys (re-paired record) takes control', async () => {
  const { b, sw } = setup();
  await open(sw, DEV('dev-old'), INSTALL_A);
  const n = await open(sw, DEV('dev-new'), INSTALL_A);
  assert.ok(n.s);
  assert.strictEqual(sw.session('m1'), n.s);
  assert.strictEqual(takeoverLines(b).length, 1);
});

test('RDC-1: another device still gets control_busy (Fallback{viewers}), logged as a refusal', async () => {
  const { b, sw } = setup();
  const a = await open(sw, SERVER, INSTALL_A);
  const other = await open(sw, DEV('dev-b'), INSTALL_B);
  assert.strictEqual(other.s, null);
  assert.deepStrictEqual(other.ws.texts('fallback'), [{ t: 'fallback', reason: 'viewers' }]);
  assert.strictEqual(sw.session('m1'), a.s);
  assert.strictEqual(a.ws.closed, null);
  assert.strictEqual(takeoverLines(b).length, 0);
  assert.ok(b.logs.some((l) => /^screen-input: refused .*reason=control_busy/.test(l)), b.logs.join('\n'));
  const anon = await open(sw, SERVER, null);                       // no id: never "same device"
  assert.strictEqual(anon.s, null);
  const bad = await open(sw, SERVER, INSTALL_A.slice(0, 8));       // too short to be an install id: ignored
  assert.strictEqual(bad.s, null);
  const odd = await open(sw, SERVER, INSTALL_A + ' x');            // bad characters: ignored
  assert.strictEqual(odd.s, null);
  assert.strictEqual(sw.session('m1'), a.s);
});

test('RDC-1: after the takeover the old viewer sends nothing; the new viewer posts with its own epoch', async () => {
  const { b, sw } = setup();
  const a = await open(sw, SERVER, INSTALL_A);
  const n = await open(sw, SERVER, INSTALL_A);
  a.ws.msg({ t: 'mouse', seq: 1, type: 'down', fx: 0.1, fy: 0.1 }); a.ws.msg({ t: 'mouse', seq: 2, type: 'up', fx: 0.1, fy: 0.1 });
  await tick(); await tick();
  assert.strictEqual(b.inputs.length, 0, 'the replaced viewer posts nothing');
  n.ws.msg({ t: 'mouse', seq: 1, type: 'down', fx: 0.2, fy: 0.2 }); n.ws.msg({ t: 'mouse', seq: 2, type: 'up', fx: 0.2, fy: 0.2 });
  await tick(); await tick(); await tick();
  assert.ok(b.inputs.length >= 1, 'the new viewer controls the Mac');
  const w = n.ws.texts('welcome')[0];
  for (const body of b.inputs) { assert.strictEqual(body.gen, w.gen); assert.strictEqual(body.epoch, w.epoch); }
});
