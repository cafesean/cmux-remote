'use strict';
// HMX-216 RD-AUTO-KEYS (Bridge half): after a tap the phone opens its keyboard by itself when the Mac's focused
// element is an editable text element. The Bridge reports focusEditable next to focusSecure: AX helper 'focused'
// answers {secure, editable}; mac-screen info carries focusEditable; the focus meta (type 5), the Welcome and the
// 'focus' text frame carry it; a tap re-probes soon after, even when nothing changed (focus already sat in a field).
// FAKE AX helper / FAKE osascript / fake socket: nothing real is read or posted.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createMacScreen } = require('../lib/mac-screen');
const S = require('../lib/screen-stream');
const { createScreenWs, screenInfoFromBridge } = require('../lib/screen-ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216ak-'));
const osa = path.join(dir, 'osa');
fs.writeFileSync(osa, '#!/bin/sh\nIN=$(cat)\ncase "$IN" in *canCapture*) echo \'{"displays":[{"index":1,"x":0,"y":0,"w":10,"h":10,"scale":1}],"canCapture":true,"canControl":true,"secureInput":false}\';; *) echo ok;; esac\n', { mode: 0o755 });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await tick(10); } };

function mk({ control = true, answer } = {}) {
  const reqs = [];
  const ms = createMacScreen({ env: { SCREEN_VIEW: '1', ...(control ? { SCREEN_CONTROL: '1' } : {}), SCREEN_OSASCRIPT_BIN: osa },
    host: '127.0.0.1', now: () => 1000, log: () => {},
    axHelper: { run: async (r) => { reqs.push(r); return typeof answer === 'function' ? answer() : answer; } } });
  return { ms, reqs };
}

test('Bridge reports editable for a text field and not for a button (info.focusEditable)', async () => {
  const field = mk({ answer: { secure: false, editable: true } });
  const r = await field.ms.info();
  assert.equal(r.body.focusEditable, true);
  assert.equal(r.body.focusSecure, false);
  assert.deepEqual(field.reqs, [{ op: 'focused' }], 'one role-only helper run answers both');
  const button = mk({ answer: { secure: false, editable: false } });
  assert.equal((await button.ms.info()).body.focusEditable, false);
  const pw = mk({ answer: { secure: true, editable: true } });
  const p = (await pw.ms.info()).body;
  assert.deepEqual([p.focusSecure, p.focusEditable], [true, true], 'a secure field is editable');
});

test('focusEditable is null (unknown) when control is off, the helper errors, or an old helper answers without it', async () => {
  const off = mk({ control: false, answer: { secure: false, editable: true } });
  assert.equal((await off.ms.info()).body.focusEditable, null);
  assert.equal(off.reqs.length, 0);
  assert.equal((await mk({ answer: { error: 'not_trusted' } }).ms.info()).body.focusEditable, null);
  const old = mk({ answer: { secure: false } });
  const o = (await old.ms.info()).body;
  assert.equal(o.focusEditable, null);
  assert.equal(o.focusSecure, false, 'focusSecure unchanged for an old helper answer');
});

test('Swift AX helper: focused op also answers editable for the text roles (and AXEditable / settable text value)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'native', 'ax-dialogs.swift'), 'utf8');
  const i = src.indexOf('case "focused"');
  assert.ok(i > 0);
  const body = src.slice(i, src.indexOf('case "windows"', i));
  assert.match(body, /"editable"/);
  for (const role of ['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField', 'AXSecureTextField', 'AXEditable']) assert.ok(src.includes(role), role);
  assert.match(body, /AXValue|kAXValueAttribute/, 'a settable text value counts');
  assert.doesNotMatch(body, /answer\(\[[^\]]*kAXValueAttribute\)\s*\)/, 'the value itself is never answered');
});

const fakeHelper = (d, behaviour) => {
  const p = path.join(d, 'hm-screen-stream');
  const fx = path.join(__dirname, 'fixtures', 'p43-fake-helper.js');
  fs.writeFileSync(p, '#!/bin/sh\nFAKE_HELPER_MODE=' + behaviour + ' exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(fx) + '\n', { mode: 0o755 });
  return p;
};
const sink = () => { const s = { got: [], write: (b) => s.got.push(b) }; return s; };
const metas = (s) => s.got.flatMap((b) => { const d = []; S.createDeframer({ onPacket: (p, h) => { if (h.type === 5) d.push(JSON.parse(p.subarray(42))); }, onError: () => {} }).push(b); return d; });
const focusMetas = (s) => metas(s).filter((m) => m.kind === 'focus');
function mkSs(over) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216ss-'));
  return S.createScreenStream({ lookup: () => S.helperLookup({ env: { SCREEN_STREAM_BIN: fakeHelper(d, 'ok') } }),
    flags: { view: true, control: true }, log: () => {}, releaseRetryMs: 30, focusPollMs: 20, stopAfterMs: 50, backoffMs: [20], jxaRelease: async () => 'ok', ...over });
}

test('focus meta carries focusEditable; a change in editable alone emits', async (t) => {
  const sec = false; let ed = false;
  const ss = mkSs({ focusSecure: async () => sec, focusEditable: async () => ed });
  t.after(() => ss.stopAll());
  const s = sink(); ss.attach(2, 1, s);
  await ss.openControl(2, 1, 1);
  await until(() => focusMetas(s).length >= 1);
  assert.equal(focusMetas(s)[0].focusEditable, false);
  ed = true;
  await until(() => focusMetas(s).some((m) => m.focusEditable === true));
  const m = focusMetas(s).find((x) => x.focusEditable === true);
  assert.deepEqual([m.focusSecure, m.focusEditable], [false, true]);
});

test('a tap re-probes after TAP_FOCUS_REPROBE_MS and says the focus again even when nothing changed; no tap, no repeat', async (t) => {
  assert.ok(S.LIMITS.TAP_FOCUS_REPROBE_MS > 0 && S.LIMITS.TAP_FOCUS_REPROBE_MS <= 500);
  const ss = mkSs({ focusSecure: async () => false, focusEditable: async () => true });
  t.after(() => ss.stopAll());
  const s = sink(); ss.attach(3, 1, s);
  await ss.openControl(3, 1, 1);
  await until(() => focusMetas(s).length >= 1);
  await tick(S.LIMITS.TAP_FOCUS_REPROBE_MS + 150);
  const before = focusMetas(s).length;
  assert.equal((await ss.input({ gen: 1, epoch: 1, items: [{ seq: 1, t: 'tap', fx: 0.5, fy: 0.5 }] })).status, 200);
  await until(() => focusMetas(s).length >= before + 1);
  await tick(S.LIMITS.TAP_FOCUS_REPROBE_MS + 150);
  const afterTap = focusMetas(s).length;
  assert.ok(afterTap >= before + 1, 'the tap produced a focus meta');
  assert.ok(focusMetas(s).slice(-1)[0].focusEditable === true);
  await tick(S.LIMITS.TAP_FOCUS_REPROBE_MS + 150);
  assert.equal(focusMetas(s).length, afterTap, 'nothing repeats without a tap');
});

function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.hello = false; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => { w.hello = true; };
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = (k) => w.sent.filter((x) => x.t === k);
  return w;
}
const metaPkt = (o) => S.frame(S.encodePacket({ type: 5, gen: 0 }, Buffer.from(JSON.stringify(o))));

test('screen-ws: Welcome and the focus text frame carry focusEditable; screenInfoFromBridge too', async () => {
  const b = { info: { w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false, focusEditable: true } };
  b.api = {
    open: (m, q, onChunk) => { b.push = onChunk; setImmediate(() => onChunk(metaPkt({ kind: 'started', gen: q.gen }))); return { close: () => {} }; },
    op: async () => undefined, input: async () => ({ status: 200, body: { ok: true } }), info: async () => ({ ...b.info }),
  };
  const pol = { authorize: async () => null, ctx: () => ({ cred: { kind: 'device' }, local: false, machineIds: ['m1'], keys: [] }), track: () => {} };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: () => null, refuse: () => {}, policy: pol, bridge: b.api, kbps: () => 100000, log: () => {} });
  const ws = fakeWs();
  const s = sw.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg({ t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 });
  await tick(); await tick();
  assert.equal(ws.texts('welcome')[0].focusEditable, true);
  b.push(metaPkt({ kind: 'focus', focusSecure: false, focusEditable: false }));
  await tick();
  const f = ws.texts('focus').slice(-1)[0];
  assert.equal(f.focusEditable, false);
  assert.equal(f.focusSecure, false);
  b.push(metaPkt({ kind: 'focus', focusSecure: false }));   // an old stream helper: no field -> null, not false
  await tick();
  assert.equal(ws.texts('focus').slice(-1)[0].focusEditable, null);
  const si = screenInfoFromBridge({ displays: [{ index: 1, id: 1, x: 0, y: 0, w: 10, h: 10, scale: 1 }], canControl: true, control: true, focusSecure: false, focusEditable: true }, 1);
  assert.equal(si.focusEditable, true);
  assert.ok(s);
});
