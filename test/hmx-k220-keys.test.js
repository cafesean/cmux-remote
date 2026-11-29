'use strict';
// HMX k220-K2: full keyboard for the Remote Desktop viewer that holds control. Fakes only: nothing posts a real key.
// Proves: (1) the app's literal InputMsg -> Bridge videoItem hop (fixture shared with the Swift helper test, the third
// hop); (2) ONE key table, same names + codes in lib/mac-screen.js and ScreenStreamCore/InputCore.swift; (3) the JPEG
// /key route keeps KEY_ALLOW (cmd+q -> bad_key, review R3); (4) a viewer without control is refused with the real codes
// (review R4); (5) no log line carries a key name.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { videoItem, parseKey, parseKeyAny, KEYCODES, KEY_ALLOW, createMacScreen } = require('../lib/mac-screen');
const { createScreenWs } = require('../lib/screen-ws');
const S = require('../lib/screen-stream');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'k220-three-hop.json'), 'utf8'));
const SWIFT = path.join(__dirname, '..', 'native', 'hyprmux-bridge', 'Sources', 'ScreenStreamCore', 'InputCore.swift');
const TABLE = [...'abcdefghijklmnopqrstuvwxyz', ...'0123456789', '-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`',
  ...Array.from({ length: 12 }, (_, i) => 'f' + (i + 1)), 'esc', 'return', 'tab', 'space', 'delete', 'forwarddelete',
  'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown'];

test('three-hop, hop 1->2: the app literal InputMsg through videoItem gives the fixture bridge item', () => {
  for (const c of FIX.cases) {
    assert.deepStrictEqual(videoItem(c.app), c.bridge, c.name);
    assert.strictEqual(c.bridge.code, c.code, c.name); assert.strictEqual(c.bridge.flags, c.flags, c.name);
  }
});

test('one shared US key table: the spec list, macOS codes, identical in the helper InputCore.swift', () => {
  assert.deepStrictEqual(Object.keys(KEYCODES).sort(), [...TABLE].sort());
  const sw = fs.readFileSync(SWIFT, 'utf8');
  const body = sw.slice(sw.indexOf('public static let keycodes: [String: UInt16] = ['), sw.indexOf('public static let modFlags'));
  const swift = {};
  for (const m of body.matchAll(/"((?:\\\\|[^"\\])+)": (\d+)/g)) swift[m[1] === '\\\\' ? '\\' : m[1]] = Number(m[2]);
  assert.deepStrictEqual(swift, KEYCODES);
  // spot codes (Carbon kVK_ANSI_* / kVK_F*)
  for (const [k, c] of [['q', 12], ['1', 18], ['n', 45], ['f5', 96], ['f12', 111], ['\\', 42], ['`', 50], ['forwarddelete', 117], ['pagedown', 121]]) assert.strictEqual(KEYCODES[k], c, k);
});

test('video path: any table key with any of cmd/ctrl/opt/shift; unknown key or modifier dropped', () => {
  for (const k of TABLE) for (const mods of [[], ['cmd'], ['ctrl'], ['opt'], ['shift'], ['cmd', 'ctrl', 'opt', 'shift']]) {
    assert.ok(videoItem({ t: 'key', seq: 1, key: k, mods }), mods.join('+') + '+' + k);
  }
  assert.strictEqual(videoItem({ t: 'key', seq: 1, key: 'f13', mods: [] }), null);
  assert.strictEqual(videoItem({ t: 'key', seq: 1, key: 'q', mods: ['hyper'] }), null);
  assert.strictEqual(videoItem({ t: 'key', seq: 1, key: '$(reboot)', mods: ['cmd'] }), null);
  assert.deepStrictEqual(parseKeyAny('Q', ['ctrl', 'cmd']), { combo: 'cmd+ctrl+q', code: 12, flags: 0x140000 });
});

test('JPEG /key route keeps KEY_ALLOW: cmd+q answers 400 bad_key, nothing posted', async () => {
  assert.strictEqual(parseKey('q', ['cmd']), null); assert.strictEqual(KEY_ALLOW.has('cmd+q'), false);
  assert.strictEqual(KEY_ALLOW.size, 58);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k220k-'));
  const osa = path.join(dir, 'osascript');
  fs.writeFileSync(osa, '#!/bin/sh\necho called >> ' + JSON.stringify(path.join(dir, 'osa.log')) + '\necho ok\n', { mode: 0o755 });
  const ms = createMacScreen({ env: { SCREEN_VIEW: '1', SCREEN_CONTROL: '1', SCREEN_OSASCRIPT_BIN: osa }, secret: 's', host: '127.0.0.1', log: () => {} });
  const r = await ms.input('key', { key: 'q', mods: ['cmd'] });
  assert.strictEqual(r.status, 400); assert.strictEqual(r.body.error, 'bad_key');
  assert.strictEqual(fs.existsSync(path.join(dir, 'osa.log')), false);
});

// ---- non-holder refusal (review R4: the real codes) ----
function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.hello = false; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => { w.hello = true; };
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = (t) => w.sent.filter((x) => x.t === t);
  return w;
}
const tick = () => new Promise((r) => setImmediate(r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function wsSetup(plan, logs) {
  const b = { inputs: [], closes: 0 };
  const pkt = (gen) => S.frame(S.encodePacket({ type: 5, gen }, Buffer.from(JSON.stringify({ kind: 'started', gen }))));
  const api = {
    open: (m, q, onChunk) => { setImmediate(() => onChunk(pkt(q.gen))); return { close: () => { b.closes++; } }; },
    op: async () => undefined,
    input: async (m, body) => { b.inputs.push(body); return { status: 200, body: { ok: true } }; },
    info: async () => ({ w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false }),
  };
  const policy = {
    authorize: async (req, u, ctx) => (ctx.method === 'POST' && plan === 'free' ? { status: 402, body: { error: 'PLAN_LIMIT', details: { limit: 'remoteDesktop', plan: 'free' } } } : null),
    ctx: () => ({ cred: { kind: 'device' }, local: false, machineIds: ['m1'], keys: [] }),
    track: () => {},
  };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: () => null, refuse: () => {}, policy, bridge: api, kbps: () => 100000, log: (l) => logs.push(String(l)) });
  return { b, sw };
}
async function wsOpen(sw, ws = fakeWs()) {
  const s = sw.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg({ t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 }); await tick(); await tick();
  return { ws, s };
}
const KEY_Q = { t: 'key', seq: 1, key: 'q', mods: ['cmd'] };

test('non-holder: a second viewer is closed "viewers" and its cmd+q never reaches the Bridge; the holder\'s does', async () => {
  const logs = [];
  const { b, sw } = wsSetup('pro', logs);
  const a = await wsOpen(sw);
  const ws2 = fakeWs();
  assert.strictEqual(sw.attach(ws2, { req: {}, u: new URL('http://x/'), m: { id: 'm1' }, display: 1 }), null);
  assert.deepStrictEqual(ws2.texts('fallback')[0], { t: 'fallback', reason: 'viewers' });
  assert.ok(ws2.closed);
  ws2.msg(KEY_Q); await wait(20);
  assert.strictEqual(b.inputs.length, 0);
  a.ws.msg(KEY_Q); await wait(20);
  assert.deepStrictEqual(b.inputs.flatMap((x) => x.items.map((i) => i.key)), ['q']);
  assert.ok(!logs.some((l) => /cmd\+q|"q"|\bkey:q\b/.test(l)), 'no log line names the key: ' + logs.join(' | '));
});

test('non-holder: a viewer whose plan has no control gets t:error PLAN_LIMIT for cmd+q, nothing forwarded', async () => {
  const logs = [];
  const { b, sw } = wsSetup('free', logs);
  const { ws } = await wsOpen(sw);
  assert.strictEqual(ws.texts('welcome')[0].inputAllowed, false);
  ws.msg(KEY_Q); await wait(20);
  assert.strictEqual(b.inputs.length, 0);
  const e = ws.texts('error');
  assert.strictEqual(e.length, 1); assert.strictEqual(e[0].code, 'PLAN_LIMIT'); assert.strictEqual(e[0].details.limit, 'remoteDesktop');
  assert.ok(!logs.some((l) => /cmd\+q|"q"/.test(l)));
});

test('non-holder at the Bridge: no video control -> 409 stale; control not open -> 409 input_blocked; key never reaches the helper', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k220ss-'));
  const bin = path.join(dir, 'hm-screen-stream');
  fs.writeFileSync(bin, '#!/bin/sh\nFAKE_HELPER_MODE=ok exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(__dirname, 'fixtures', 'p43-fake-helper.js')) + '\n', { mode: 0o755 });
  const logs = [];
  let releaseOk = false;
  const ss = S.createScreenStream({ lookup: () => S.helperLookup({ env: { SCREEN_STREAM_BIN: bin } }), flags: { view: true, control: true },
    log: (l) => logs.push(String(l)), releaseRetryMs: 10000, focusPollMs: 20, stopAfterMs: 50, backoffMs: [20],
    jxaRelease: async () => (releaseOk ? 'ok' : 'noax') });
  t.after(() => ss.stopAll());
  const item = videoItem(KEY_Q);
  const none = await ss.input({ gen: 1, epoch: 1, items: [item] });
  assert.deepStrictEqual([none.status, none.body.error], [409, 'stale']);
  assert.ok(ss.attach(1, 1, { write: () => {} }).ok);
  const first = await ss.openControl(1, 1, 1);
  assert.strictEqual(first.ok, false);
  const blocked = await ss.input({ gen: 1, epoch: 1, items: [item] });
  assert.deepStrictEqual([blocked.status, blocked.body.error], [409, 'input_blocked']);
  assert.ok(!logs.some((l) => /cmd\+q|"q"|key:q/.test(l)), 'no log line names the key: ' + logs.join(' | '));
});
