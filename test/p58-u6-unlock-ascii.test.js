'use strict';
// p58 U6c: (1) the literal stdin line the Bridge writes for an unlock equals test/fixtures/p58-u6-helper-stdin.json
// (the Swift UnlockWireTests parse that same file: the app -> Bridge -> helper hop is tested on both sides);
// (2) config/unlock-ascii.json is the one password-character map: every key name is a lib/mac-screen.js KEYCODES name,
// and the helper's UnlockKeyMap source maps every byte the same (source equality, the k220 KeyTable pattern);
// (3) the helper's UnlockTiming / UnlockPlan defaults equal config/limits.js `unlock`. Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun } = require('../lib/unlock-run');
const { KEYCODES } = require('../lib/mac-screen');
const { LIMITS } = require('../config/limits');

const ROOT = path.join(__dirname, '..');
const STDIN = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u6-helper-stdin.json'), 'utf8'));
const ASCII = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'unlock-ascii.json'), 'utf8'));
const SWIFT = fs.readFileSync(path.join(ROOT, 'native', 'hyprmux-bridge', 'Sources', 'ScreenStreamCore', 'UnlockRun.swift'), 'utf8');
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'unlock');

function swiftDict(name, valueRe) {
  const start = SWIFT.indexOf('static let ' + name + ': [Character: ');
  assert.ok(start >= 0, name);
  const body = SWIFT.slice(start, SWIFT.indexOf(']\n', start));
  const out = {};
  const unq = (s) => s.replace(/\\(.)/g, '$1');
  for (const m of body.matchAll(new RegExp('"((?:\\\\.|[^"\\\\])+)": ' + valueRe, 'g'))) out[unq(m[1])] = m[2];
  return out;
}

test('the live relay writes the fixture unlock_open line byte for byte, and the fixture cancel line', async () => {
  const lines = [];
  const spawn = () => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    let buf = '';
    p.stdin = { destroyed: false, on() {}, write(s) {
      buf += s; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); lines.push(line);
        const j = JSON.parse(line);
        if (j.op === 'unlock_open') {
          const out = S.frame(S.encodePacket({ type: 5, gen: 1, seq: 1 }, Buffer.from(JSON.stringify({ kind: 'unlock_result', opId: j.opId, result: 'ok', verified: true }))));
          setImmediate(() => p.stdout.emit('data', out));
        }
      }
      return true;
    } };
    p.kill = () => {};
    return p;
  };
  const ss = S.createScreenStream({ spawn, lookup: () => ({ bin: '/example/hm-screen-stream' }), flags: { view: true, control: true }, log: () => {}, stopAfterMs: 50 });
  ss.attach(1, 1, { write() {} });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6a-'));
  let n = 0; const t = 1_000_000;
  const unlock = createUnlock({ now: () => t, randomBytes: (k) => Buffer.alloc(k, ++n), keyId: () => CASE.keyId });
  const run = createUnlockRun({ stateDir: dir, unlock, now: () => t, log: () => {},
    helper: { open: (f) => ss.unlockOpen(f), cancel: (id) => ss.unlockCancel(id) },
    lockProbe: async () => ({ locked: true }),
    enrolment: () => ({ accountId: 'example-user', credentialVersion: CASE.credentialVersion, layout: 'com.apple.keylayout.US' }),
    macSwitch: () => 'on', readiness: async () => ({ ready: true }) });
  const conn = { deviceId: CASE.deviceId, sessionId: 'example-session', machineId: CASE.machineId, control: () => true, credOk: () => true };
  const ch = await run.begin({ t: 'unlock_begin', reqId: 'r1' }, conn);
  const res = await run.run({ t: 'unlock', handle: 'example-handle', reqId: 'r2', opId: 'op-1', credentialVersion: CASE.credentialVersion,
    challengeId: ch.challengeId, envelope: CASE.envelope, type: 'unlock' }, conn);
  assert.equal(res.result, 'ok');
  assert.equal(lines.find((l) => JSON.parse(l).op === 'unlock_open'), STDIN.open);
  // cancel shape: an op is pending again so the relay writes the line
  const p2 = ss.unlockOpen({ opId: 'op-1', envelope: 'AAAA' });
  assert.equal(ss.unlockCancel('op-1'), true);
  assert.equal(lines[lines.length - 1], STDIN.cancel);
  await p2; ss.stopAll();
});

test('config/unlock-ascii.json: 0x20..0x7E, KEYCODES names, shift only for uppercase and shifted punctuation', () => {
  assert.deepEqual(ASCII.chars.map((c) => c.byte), Array.from({ length: 0x7F - 0x20 }, (_, i) => 0x20 + i));
  for (const c of ASCII.chars) {
    assert.equal(c.ch, String.fromCharCode(c.byte));
    assert.ok(KEYCODES[c.key] !== undefined, c.key);
    assert.ok(c.mods.length === 0 || (c.mods.length === 1 && c.mods[0] === 'shift'), c.ch);
  }
  assert.deepEqual(ASCII.chars.find((c) => c.ch === 'A'), { byte: 65, ch: 'A', key: 'a', mods: ['shift'] });
  assert.deepEqual(ASCII.chars.find((c) => c.ch === ' '), { byte: 32, ch: ' ', key: 'space', mods: [] });
});

test('helper UnlockKeyMap source maps every byte exactly as config/unlock-ascii.json; input sources equal', () => {
  const plain = swiftDict('plain', '(\\d+)');
  const shifted = swiftDict('shifted', '"((?:\\\\.|[^"\\\\])+)"');
  for (const k of Object.keys(shifted)) shifted[k] = shifted[k].replace(/\\(.)/g, '$1');
  const swiftKey = (ch) => {
    if (plain[ch] !== undefined) return { code: Number(plain[ch]), shift: false };
    if (shifted[ch] !== undefined) return { code: Number(plain[shifted[ch]]), shift: true };
    if (/[A-Z]/.test(ch)) return { code: Number(plain[ch.toLowerCase()]), shift: true };
    return null;
  };
  for (const c of ASCII.chars) {
    assert.deepEqual(swiftKey(c.ch), { code: KEYCODES[c.key], shift: c.mods.includes('shift') }, JSON.stringify(c.ch));
  }
  const src = SWIFT.match(/static let inputSources: Set<String> = \[([^\]]*)\]/);
  assert.ok(src);
  assert.deepEqual([...src[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), [...ASCII.inputSources].sort());
});

test('helper UnlockTiming / UnlockPlan defaults equal config/limits.js unlock', () => {
  const U = LIMITS.unlock;
  const num = (name) => { const m = SWIFT.match(new RegExp('\\b' + name + ' = (\\d+)')); assert.ok(m, name); return Number(m[1]); };
  for (const k of ['keyGapMs', 'settleMs', 'resultWaitMs', 'reconcileMs', 'clearDeletes', 'wakeMs', 'rewakeMax']) assert.equal(num(k), U[k], k);
  assert.equal(num('minChars'), U.passwordMinChars); assert.equal(num('maxChars'), U.passwordMaxChars);
});
