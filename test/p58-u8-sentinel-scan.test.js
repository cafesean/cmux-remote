'use strict';
// p58 U8 sentinel scan, Bridge side (specs § 13.12, § 13.6; implementation § U8). Runs the four-hop path
// (app frame -> lib/screen-ws.js -> lib/unlock-run.js -> relay body -> lib/screen-stream.js stdin -> fake helper ->
// result) for setup_verify + commit, unlock ok / rejected / hostile result / helper crash / cancel, malformed and
// oversize frames, revoke and the Mac switch, with a sentinel password the fake helper "opens" from an opaque
// envelope. Every artifact the Bridge produces is captured (all log sinks, console.*, stdin frames, relay bodies,
// frames to the app and the viewer, every file in the state folder) and scanned for the sentinel and its base64,
// base64url and hex forms. Positive controls: the scanner finds each form when seeded, and a canary seeded into each
// artifact type is found by the same collector (so an artifact type that is not collected fails the test).
// Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');
const { createScreenWs } = require('../lib/screen-ws');
const { createUnlock, logEvent } = require('../lib/unlock');
const U = require('../lib/unlock-run');
const { LIMITS } = require('../config/limits');

const SENTINEL = 'S3ntinel-p58-XYZ';
const tick = () => new Promise((r) => setImmediate(r));

// ---- scanner ----
// Every form of `secret` that could show up in a text artifact: raw, hex (both cases), base64 / base64url at each of
// the three byte alignments (the secret embedded in a longer buffer), padding and the partial edge groups trimmed.
function forms(secret) {
  const b = Buffer.from(secret, 'utf8');
  const out = new Map([['raw', secret], ['hex', b.toString('hex')], ['HEX', b.toString('hex').toUpperCase()]]);
  for (let k = 0; k < 3; k++) {
    const enc = Buffer.concat([Buffer.alloc(k), b]).toString('base64').replace(/=+$/, '');
    const core = enc.slice(k ? 4 : 0, -4);                       // drop the groups that mix in the prefix / tail
    out.set('base64@' + k, core);
    out.set('base64url@' + k, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return out;
}
function scan(hay, secret) {
  const hits = [];
  for (const [form, needle] of forms(secret)) if (needle && hay.includes(needle)) hits.push(form);
  return hits;
}
function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else out.push({ name: path.relative(dir, p), text: fs.readFileSync(p).toString('latin1') });
  }
  return out;
}

// ---- fake hm-screen-stream: "opens" an envelope by lookup (stands in for HPKE), answers per the test's script ----
function fakeHelper(rec, vault, script) {
  return () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    rec.procs.push(p);
    let buf = '';
    const answer = (opId, body) => {
      const out = S.frame(S.encodePacket({ type: 5, gen: 1, seq: 1 }, Buffer.from(JSON.stringify({ kind: 'unlock_result', opId, ...body }))));
      (body.hostile ? rec.hostileIn : rec.helperStdout).push(out.toString('latin1'));   // hostile = deliberate injection, input to the Bridge
      setImmediate(() => p.stdout.emit('data', out));
    };
    p.stdin = { destroyed: false, on() {}, write(s) {
      buf += s; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); rec.stdin.push(line);
        const j = JSON.parse(line);
        if (j.op === 'unlock_cancel' && rec.held) { const h = rec.held; rec.held = null; answer(h.opId, { result: 'cancelled', verified: false, charsPosted: 0 }); }
        if (j.op !== 'unlock_open') continue;
        const plain = vault.get(j.envelope) || Buffer.alloc(0);   // the helper holds the plaintext from here
        // A careless helper writing the plaintext to stderr: the Bridge must drop every non-proof stderr line.
        p.stderr.emit('data', Buffer.from('debug unlock pw=' + plain.toString('utf8') + ' b64=' + plain.toString('base64') + '\nrd2 fit example proof line\n'));
        const how = script.shift() || { result: 'unknown' };
        plain.fill(0);
        if (how.hold) { rec.held = { opId: j.opId }; continue; }
        if (how.crash) { setImmediate(() => p.emit('exit', 1)); continue; }
        answer(j.opId, how);
      }
      return true;
    } };
    p.kill = () => {};
    return p;
  };
}

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u8-'));
  fs.writeFileSync(path.join(dir, 'unlock-key.pub.json'), JSON.stringify({ v: 1, keyId: '0123456789abcdef', publicKey: Buffer.alloc(32, 7).toString('base64') }));
  fs.writeFileSync(path.join(dir, U.SWITCH_FILE), JSON.stringify({ v: 1, mac: 'on' }));
  const rec = { hostileIn: [], logs: [], stdin: [], helperStdout: [], relay: [], toApp: [], viewer: [], procs: [], held: null };
  const vault = new Map();
  const script = [];
  const sink = (m) => rec.logs.push(String(m));
  const ss = S.createScreenStream({ spawn: fakeHelper(rec, vault, script), lookup: () => ({ bin: '/example/hm-screen-stream' }),
    flags: { view: true, control: true }, log: sink, stopAfterMs: 50 });
  ss.attach(1, 1, { write: (b) => rec.viewer.push(Buffer.from(b).toString('latin1')) });
  const run = U.createUnlockRun({
    stateDir: dir, log: sink,
    unlock: createUnlock({ keyId: () => '0123456789abcdef' }),
    keyId: () => '0123456789abcdef',
    // server.js -> bridge.js is an HTTP POST of the frame as JSON; keep that hop as a captured body.
    helper: { open: (f) => { const body = JSON.stringify(f); rec.relay.push(body); return ss.unlockOpen(JSON.parse(body)); }, cancel: (id) => ss.unlockCancel(id) },
    lockProbe: async () => ({ locked: true }),
    enrolment: (d, m) => U.readEnrolment(dir, d, m),
    setupAccount: async () => U.setupAccountFrom({ consoleUser: 'example-user', processUser: 'example-user' }),
    readiness: async () => ({ ready: true }),
  });
  const b = { info: { w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false } };
  const api = {
    open: (m, q, onChunk) => { setImmediate(() => onChunk(S.frame(S.encodePacket({ type: 5, gen: q.gen }, Buffer.from(JSON.stringify({ kind: 'started', gen: q.gen })))))); return { close() {} }; },
    op: async () => undefined, input: async () => ({ status: 200, body: { ok: true } }), info: async () => ({ ...b.info }),
  };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'example-mac-1' ? { id } : null),
    accept: () => null, refuse: () => {}, policy: null, bridge: api, kbps: () => 100000, log: sink,
    deviceOf: () => 'example-ipad-1', unlock: run });
  return { dir, rec, vault, script, ss, run, sw };
}
async function openWs(r) {
  const w = new EventEmitter();
  w.closed = null; w.bufferedAmount = 0; w.markHello = () => {};
  w.send = (d) => { r.rec.toApp.push(typeof d === 'string' ? d : Buffer.from(d).toString('latin1')); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.msg = (o) => w.emit('message', typeof o === 'string' ? o : JSON.stringify(o), false);
  r.sw.attach(w, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=example-mac-1'), m: { id: 'example-mac-1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  w.msg({ t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 });
  await tick(); await tick();
  return w;
}
const last = (r, t) => r.rec.toApp.map((s) => { try { return JSON.parse(s); } catch { return {}; } }).filter((x) => x.t === t).pop();
async function settle(r, want, n = 50) { for (let i = 0; i < n; i++) { const x = last(r, 'unlock_result'); if (want(x)) return x; await tick(); } return last(r, 'unlock_result'); }

// Seal a sentinel: an opaque random envelope (stands in for the HPKE ciphertext; the Bridge never opens it).
function seal(r, secret) {
  const env = crypto.randomBytes(96).toString('base64');
  assert.deepEqual(scan(env, secret), [], 'envelope itself carries no sentinel form');
  r.vault.set(env, Buffer.from(secret, 'utf8'));
  return env;
}
async function challenge(w, r, op, reqId) {
  r.rec.toApp.length = 0;
  w.msg({ t: 'unlock_begin', op, reqId }); await tick(); await tick();
  const ch = last(r, 'unlock_challenge'); assert.ok(ch, 'challenge for ' + reqId);
  return ch;
}

function artifacts(r, consoleLines) {
  return {
    logs: r.rec.logs.join('\n'), console: consoleLines.join('\n'), helperStdin: r.rec.stdin.join('\n'),
    helperStdout: r.rec.helperStdout.join('\n'), relayBodies: r.rec.relay.join('\n'), toApp: r.rec.toApp.join('\n'),
    viewer: r.rec.viewer.join('\n'), files: filesUnder(r.dir).map((f) => f.name + '\n' + f.text).join('\n'),
  };
}

test('U8 scanner positive control: every form of the sentinel is found when seeded, nothing in a clean buffer', () => {
  const b = Buffer.from(SENTINEL);
  for (const k of [0, 1, 2]) {
    const pre = Buffer.alloc(k, 0x41);
    assert.ok(scan('x ' + Buffer.concat([pre, b, Buffer.from('tail')]).toString('base64') + ' y', SENTINEL).length > 0, 'base64 @' + k);
    assert.ok(scan(Buffer.concat([pre, b, Buffer.from('tail')]).toString('base64url'), SENTINEL).length > 0, 'base64url @' + k);
  }
  assert.deepEqual(scan('pw=' + SENTINEL, SENTINEL), ['raw']);
  assert.ok(scan(b.toString('hex'), SENTINEL).includes('hex'));
  assert.ok(scan(b.toString('hex').toUpperCase(), SENTINEL).includes('HEX'));
  assert.deepEqual(scan('S3ntinel-p58-XY and unrelated text 0123456789abcdef', SENTINEL), []);
  // the logEvent helper itself: a value that is not a fixed code never reaches the line
  const got = [];
  assert.equal(logEvent((m) => got.push(m), 'unlock.fail', { reason: SENTINEL, envelope: SENTINEL, removed: SENTINEL }), 'unlock.fail reason=unknown removed=0');
  assert.equal(logEvent((m) => got.push(m), SENTINEL), 'unlock.bad_event');
  assert.deepEqual(scan(got.join('\n'), SENTINEL), []);
});

test('U8 sentinel scan over every Bridge artifact: setup+commit, unlock ok/rejected/hostile/crash/cancel, malformed, oversize, revoke, switch', async () => {
  const consoleLines = [];
  const saved = {};
  for (const k of ['log', 'warn', 'error', 'info', 'debug']) { saved[k] = console[k]; console[k] = (...a) => consoleLines.push(a.map(String).join(' ')); }
  const r = rig();
  try {
    const w = await openWs(r);
    // 1. setup_verify -> verified -> commit (enrolment written)
    let ch = await challenge(w, r, 'setup_verify', 's1');
    r.script.push({ result: 'verified', verified: true, layout: 'com.apple.keylayout.US' });
    w.msg({ t: 'setup_verify', reqId: 's1', opId: 'so1', setupTxId: 'tx1', credentialVersion: ch.credentialVersion, challengeId: ch.challengeId, envelope: seal(r, SENTINEL) });
    assert.equal((await settle(r, (x) => x && x.reqId === 's1')).result, 'verified');
    w.msg({ t: 'setup_commit', reqId: 'c1', setupTxId: 'tx1', credentialVersion: ch.credentialVersion });
    assert.equal((await settle(r, (x) => x && x.reqId === 'c1')).result, 'committed');
    assert.ok(U.readEnrolment(r.dir, 'example-ipad-1', 'example-mac-1'), 'enrolment written');
    // 2. unlock: ok, rejected, a hostile helper result carrying the sentinel, helper crash, cancel
    const unlockOnce = async (id, how) => {
      const c = await challenge(w, r, 'unlock', 'b' + id);
      if (how) r.script.push(how);
      w.msg({ t: 'unlock', reqId: 'u' + id, opId: 'op' + id, credentialVersion: c.credentialVersion, challengeId: c.challengeId, envelope: seal(r, SENTINEL) });
      return c;
    };
    await unlockOnce(1, { result: 'ok', verified: true, charsPosted: 16, returnPosted: true });
    assert.equal((await settle(r, (x) => x && x.reqId === 'u1')).result, 'ok');
    await unlockOnce(2, { result: 'rejected', verified: true });
    assert.equal((await settle(r, (x) => x && x.reqId === 'u2')).result, 'rejected');
    await unlockOnce(3, { result: SENTINEL, verified: false, note: SENTINEL, hostile: true });
    assert.equal((await settle(r, (x) => x && x.reqId === 'u3')).result, 'unknown');
    await unlockOnce(4, { crash: true });
    const crashed = await settle(r, (x) => x && x.reqId === 'u4');
    assert.equal(crashed && crashed.result, 'helper_crashed');
    r.ss.attach(1, 1, { write: (b) => r.rec.viewer.push(Buffer.from(b).toString('latin1')) });   // helper back after the crash
    await unlockOnce(5, { hold: true });
    await tick(); await tick();
    w.msg({ t: 'unlock_cancel', reqId: 'x5', opId: 'op5' });
    assert.equal((await settle(r, (x) => x && x.reqId === 'u5')).result, 'cancelled');
    // 3. malformed: a plaintext "envelope", bad JSON and an oversize frame, each carrying the sentinel
    ch = await challenge(w, r, 'unlock', 'b6');
    w.msg({ t: 'unlock', reqId: 'u6', opId: 'op6', credentialVersion: ch.credentialVersion, challengeId: ch.challengeId, envelope: SENTINEL + '!' });
    w.msg('{"t":"unlock","reqId":"u7","envelope":"' + SENTINEL + '",');
    w.msg(JSON.stringify({ t: 'unlock', reqId: 'u8', envelope: SENTINEL.repeat(Math.ceil(LIMITS.unlock.messageMaxBytes / SENTINEL.length) + 1) }));
    await tick(); await tick();
    assert.ok(r.rec.toApp.some((x) => x.includes('"u6"') && x.includes('bad_request')), 'plaintext envelope refused');
    assert.ok(r.rec.toApp.some((x) => x.includes('bad_input')) && r.rec.toApp.some((x) => x.includes('"result":"bad_request"') && !x.includes('reqId')), 'bad JSON and oversize refused');
    // 4. revoke (this Mac) and the owner switch-off
    w.msg({ t: 'unlock_revoke', reqId: 'rv1' });
    assert.equal((await settle(r, (x) => x && x.reqId === 'rv1')).result, 'revoked');
    fs.writeFileSync(path.join(r.dir, U.SWITCH_FILE), JSON.stringify({ v: 1, mac: 'off_by_owner' }));
    r.run.switchChanged();
    w.close(1000);
    await tick();
  } finally {
    for (const k of Object.keys(saved)) console[k] = saved[k];
    r.ss.stopAll();
  }

  const A = artifacts(r, consoleLines);
  assert.ok(scan(r.rec.hostileIn.join('\n'), SENTINEL).includes('raw'), 'positive: the hostile helper frame did carry the sentinel into the Bridge');
  // Fail on a missing artifact: each type the scan claims to cover must hold something.
  for (const k of ['logs', 'helperStdin', 'helperStdout', 'relayBodies', 'toApp', 'files']) assert.ok(A[k].length > 0, 'artifact present: ' + k);
  assert.ok(A.logs.includes('rd2 fit example proof line'), 'helper stderr reaches the Bridge log (proof lines only)');
  assert.ok(A.logs.includes('unlock.ok') && A.logs.includes('unlock.setup.committed') && A.logs.includes('unlock.revoke'), 'the run logged its events');
  assert.ok(A.files.includes('unlock-enrolments.json') && A.files.includes('unlock-key.pub.json') && A.files.includes(U.SWITCH_FILE), 'state files collected');
  // The scan.
  for (const [k, hay] of Object.entries(A)) assert.deepEqual(scan(hay, SENTINEL), [], 'sentinel form in ' + k);
  // No envelope text outside the relay hop (stdin frame + relay body carry it by design).
  const envs = [...r.vault.keys()];
  for (const k of ['logs', 'console', 'toApp', 'viewer', 'files']) for (const e of envs) assert.ok(!A[k].includes(e), 'envelope in ' + k);
  assert.ok(envs.some((e) => A.helperStdin.includes(e)), 'positive: the envelope does reach the helper stdin');
  // Positive control per artifact type: a canary seeded into that type is found by the same collector + scan.
  for (const k of Object.keys(A)) {
    const seeded = { ...A, [k]: A[k] + '\n' + Buffer.from('zz' + SENTINEL).toString('base64') };
    assert.ok(scan(seeded[k], SENTINEL).length > 0, 'canary found in ' + k);
  }
  const canary = path.join(r.dir, 'canary.json');
  fs.writeFileSync(canary, JSON.stringify({ x: Buffer.from(SENTINEL).toString('hex') }));
  assert.ok(scan(artifacts(r, consoleLines).files, SENTINEL).includes('hex'), 'file collector reads every file in the state folder');
});
