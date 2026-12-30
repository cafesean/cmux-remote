'use strict';
// p64 Bridge side (specs §§ 2.3-2.8, Part 3, Part 5): PF3 fill op checks, PF5 screen target, PF6 failure rows,
// PF7 scrubber, PF8 Mac switch + capability + health row. Fake secrets only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pf = require('../lib/pane-fill');
const { createUnlock } = require('../lib/unlock');
const { LIMITS } = require('../config/limits');

const SENTINEL = 'HMX-SENTINEL-p64-Zq7';                       // fake password; must appear nowhere
const ENVELOPE = Buffer.from('sealed:' + SENTINEL + ':' + 'x'.repeat(40)).toString('base64');
const PROMPT = '$ sudo true\n[sudo] password for example: ';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p64-'));

// A pane check the way the Bridge reads it, from canned tmux/stty/ps answers.
function paneDeps(o = {}) {
  const st = { screen: PROMPT, tty: '/dev/ttys012', stty: 'speed 9600 baud;\nlflags: icanon isig iexten -echo echoe -echok echoke\n', ps: '  4100  4100  4200 zsh\n  4200  4200  4200 sudo\n', kind: 'tmux', ...o };
  return {
    st,
    resolve: async () => (st.kind ? (st.kind === 'tmux' ? { kind: 'tmux', tmuxBin: '/usr/bin/tmux-example', socket: '/tmp/example.sock', pane: '%12' } : { kind: st.kind }) : null),
    screen: async () => st.screen, tty: async () => st.tty,
    run: async (bin) => (bin === '/bin/stty' ? st.stty : bin === '/bin/ps' ? st.ps : null),
  };
}

function rig(o = {}) {
  const dir = tmp(), logs = [], frames = [];
  const pd = paneDeps(o.pane);
  let enr = o.enr === undefined ? { accountId: 'example', credentialVersion: 1, layout: 'com.apple.keylayout.US' } : o.enr;
  let sw = o.sw || 'on';
  let helperAnswer = o.helper || { result: 'ok', verified: true, returnPosted: true };
  const removed = [];
  const unlock = createUnlock({ keyId: () => '0123456789abcdef' });
  const run = pf.createPaneFill({
    stateDir: dir, unlock, log: (l) => logs.push(l), macSwitch: () => sw, limits: o.limits,
    enrolment: (d, m) => (enr && m === 'mac-a' ? enr : null),
    readiness: async () => (o.ready === false ? { ready: false, reason: 'helper_unavailable' } : { ready: true }),
    check: async ({ paneId, screen }) => (screen ? pf.checkScreen(o.ls || { locked: false, secureInput: true, secureInputOwner: 'SecurityAgent' }, true) : pf.checkPane(pd, paneId)),
    helper: { fill: async (f) => { frames.push(f); if (helperAnswer instanceof Error) throw helperAnswer; return helperAnswer; } },
    onRemove: (r) => removed.push(r),
  });
  const conn = { deviceId: 'dev-1', sessionId: 's-1', machineId: 'mac-a', credOk: () => true, control: () => o.control !== false };
  return { dir, logs, frames, run, conn, pd, removed, setSw: (s) => { sw = s; }, setHelper: (h) => { helperAnswer = h; }, setEnr: (e) => { enr = e; } };
}
async function fillOnce(r, target = { paneId: 'surface-a' }, opId = 'op-' + Math.random().toString(36).slice(2, 8)) {
  const ch = await r.run.begin({ reqId: 1, ...target }, r.conn);
  if (ch.t !== 'fill_challenge') return ch;
  return r.run.run({ reqId: 2, opId, challengeId: ch.challengeId, envelope: ENVELOPE, credentialVersion: ch.credentialVersion, ...target }, r.conn);
}

// ---- PF3: prompt rule, terminal state, foreground program ---------------------------------------------------------
test('PF3 prompt rule is the app rule (secure-prompt.ts PASSWORD_PROMPT_RE) and the hash matches the shared vectors', () => {
  assert.strictEqual(pf.PROMPT_RE.source, String.raw`\b(password|passphrase|passcode|pin)\b[^\n]{0,40}:\s*$`);
  assert.strictEqual(pf.PROMPT_RE.flags, 'i');
  const vec = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p64-prompt-hash.json'), 'utf8')).vectors;
  for (const v of vec) { assert.strictEqual(pf.promptLine(v.screen), v.line); assert.strictEqual(pf.promptHash(v.line), v.hash); }
  assert.strictEqual(pf.promptLine('$ ls\nfile.txt\n'), null);
  assert.strictEqual(pf.promptLine('Password: typed-ahead'), null);   // cursor not after the colon
});

test('PF3 echo and foreground are read from the terminal settings (stty -a, ps -t), unknown fails closed', () => {
  assert.strictEqual(pf.parseEcho('lflags: icanon isig iexten -echo echoe'), false);
  assert.strictEqual(pf.parseEcho('lflags: icanon isig iexten echo echoe -echok'), true);
  assert.strictEqual(pf.parseEcho(''), null);
  assert.deepStrictEqual(pf.parseForeground('  10 10 20 zsh\n  20 20 20 sudo\n'), ['sudo']);
  assert.deepStrictEqual(pf.parseForeground('  10 10 30 zsh\n  30 30 30 ssh\n'), ['ssh']);
  assert.deepStrictEqual(pf.parseForeground('garbage'), []);
});

test('PF3 negative fixtures: echo on, ssh, a printed fake prompt, cmux backend, no tty, no prompt -> no offer', async () => {
  const cases = [
    [{ stty: 'lflags: icanon isig iexten echo echoe' }, 'not_offered', 'echo_on'],               // program printed "Password:" itself
    [{ ps: '  10 10 30 zsh\n  30 30 30 ssh\n' }, 'not_offered', 'foreground'],                       // prompt of another server
    [{ ps: '  10 10 30 zsh\n  30 30 30 python3\n' }, 'not_offered', 'foreground'],                   // fake prompt with echo off
    [{ ps: '  30 30 30 sudo\n  31 30 30 ssh\n' }, 'not_offered', 'foreground'],                      // every fg member must be allowed
    [{ ps: '' }, 'not_offered', 'foreground'],
    [{ stty: null }, 'not_offered', 'echo_unknown'],
    [{ kind: 'cmux' }, 'not_offered', 'backend'],
    [{ tty: 'not-a-tty' }, 'not_offered', 'no_tty'],
    [{ screen: '$ sudo true\n$ ' }, 'prompt_gone', 'no_prompt'],
    [{ kind: null }, 'prompt_gone', 'no_pane'],
  ];
  for (const [o, result, why] of cases) assert.deepStrictEqual(await pf.checkPane(paneDeps(o), 'surface-a'), { result, why }, JSON.stringify(o));
  const ok = await pf.checkPane(paneDeps(), 'surface-a');
  assert.deepStrictEqual(ok, { ok: true, target: { kind: 'tmux', tmuxBin: '/usr/bin/tmux-example', socket: '/tmp/example.sock', pane: '%12', tty: '/dev/ttys012', promptHash: pf.promptHash('[sudo] password for example:') } });
});

function tmuxBin() { for (const b of ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']) if (fs.existsSync(b)) return b; return null; }
test('PF3 rig: a real pane on a private tmux server; echo off + allowed program = offer, echo on or other program = none', { skip: !tmuxBin() && 'tmux not installed' }, async () => {
  const bin = tmuxBin(), dir = tmp(), sock = path.join(dir, 's');
  const t = (...a) => execFileSync(bin, ['-S', sock, ...a], { encoding: 'utf8', env: { ...process.env, TMUX: '', TMUX_PANE: '' } });
  const io = pf.tmuxPaneIo();
  const waitPrompt = async (pane) => { for (let i = 0; i < 50; i++) { const s = await io.screen({ tmuxBin: bin, socket: sock, pane }); if (pf.promptLine(s)) return; await new Promise((r) => setTimeout(r, 100)); } };
  try {
    t('new-session', '-d', '-s', 'p64', '-x', '100', '-y', '20', 'sh', '-c', 'stty -echo; printf "Password: "; IFS= read -r x; sleep 30');
    const silent = t('display-message', '-p', '-t', 'p64:0.0', '#{pane_id}').trim();
    t('split-window', '-t', 'p64:0', 'sh', '-c', 'printf "Password: "; IFS= read -r x; sleep 30');
    const loud = t('display-message', '-p', '-t', 'p64:0.1', '#{pane_id}').trim();
    await waitPrompt(silent); await waitPrompt(loud);
    const deps = (pane, allow) => ({ ...io, limits: { allowPrograms: allow }, resolve: async () => ({ kind: 'tmux', tmuxBin: bin, socket: sock, pane }) });
    const SH = ['sh', 'bash', 'dash'];   // macOS /bin/sh runs bash (or dash) under its own name
    const ok = await pf.checkPane(deps(silent, SH), 'x');
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.strictEqual(ok.target.promptHash, pf.promptHash('Password:'));
    assert.match(ok.target.tty, /^\/dev\/ttys\d+$/);
    assert.deepStrictEqual(await pf.checkPane(deps(loud, SH), 'x'), { result: 'not_offered', why: 'echo_on' });
    assert.deepStrictEqual(await pf.checkPane(deps(silent, LIMITS.fill.allowPrograms), 'x'), { result: 'not_offered', why: 'foreground' });
  } finally { try { t('kill-server'); } catch (_) { /* gone */ } }
});

test('PF3 fill op: begin binds pane + prompt hash, run hands the envelope to the helper once with the checked target', async () => {
  const r = rig();
  const ch = await r.run.begin({ reqId: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(ch.t, 'fill_challenge');
  assert.strictEqual(ch.promptHash, pf.promptHash('[sudo] password for example:'));
  const out = await r.run.run({ reqId: 2, opId: 'op-1', challengeId: ch.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(out.result, 'ok');
  assert.strictEqual(r.frames.length, 1);
  const f = r.frames[0];
  assert.strictEqual(f.envelope, ENVELOPE);
  assert.strictEqual(f.accountId, 'example');
  assert.deepStrictEqual(f.allow, ['sudo', 'su', 'login']);
  assert.strictEqual(f.target.pane, '%12');
  assert.strictEqual(f.target.promptHash, ch.promptHash);
  for (const k of ['opId', 'machineId', 'deviceId', 'credentialVersion', 'keyId', 'challengeId', 'nonce', 'expiresAtMs', 'resultWaitMs', 'pollMs']) assert.ok(f[k] !== undefined, k);
  const wire = JSON.parse(JSON.stringify(f));
  assert.strictEqual(wire.bind, undefined); assert.strictEqual(wire.type, undefined); assert.strictEqual(wire.op, undefined);
  // one-time: the same challenge again is refused before any helper call
  const again = await r.run.run({ reqId: 3, opId: 'op-2', challengeId: ch.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(again.result, 'challenge_invalid');
  assert.strictEqual(r.frames.length, 1);
});

test('PF3 a fill started for one terminal never completes in another; a changed prompt is prompt_gone (both refunded)', async () => {
  const r = rig();
  const ch = await r.run.begin({ paneId: 'surface-a' }, r.conn);
  const other = await r.run.run({ opId: 'op-1', challengeId: ch.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-b' }, r.conn);
  assert.strictEqual(other.result, 'mismatch');
  const ch2 = await r.run.begin({ paneId: 'surface-a' }, r.conn);
  r.pd.st.screen = '$ su example\nPassword:';
  const changed = await r.run.run({ opId: 'op-2', challengeId: ch2.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(changed.result, 'prompt_gone');
  assert.strictEqual(r.frames.length, 0);
  assert.strictEqual(r.run.attempts('mac-a').tries, 0);
});

// ---- PF5 Bridge side: screen target --------------------------------------------------------------------------------
test('PF5 screen target: only the system authentication box, never the lock screen or another app', async () => {
  assert.deepStrictEqual(pf.checkScreen({ locked: false, secureInput: true, secureInputOwner: 'SecurityAgent' }, true), { ok: true, target: { kind: 'screen', secureInputOwner: 'SecurityAgent' } });
  assert.strictEqual(pf.checkScreen({ locked: true, secureInput: true, secureInputOwner: 'loginwindow' }, true).result, 'not_offered');   // p58 unlock owns it
  assert.strictEqual(pf.checkScreen({ locked: null, secureInput: true, secureInputOwner: 'SecurityAgent' }, true).result, 'not_offered');
  assert.strictEqual(pf.checkScreen({ locked: false, secureInput: true, secureInputOwner: 'Safari' }, true).result, 'not_offered');      // a web page box
  assert.strictEqual(pf.checkScreen({ locked: false, secureInput: false, secureInputOwner: null }, false).result, 'prompt_gone');
  const r = rig();
  const out = await fillOnce(r, { screen: true });
  assert.strictEqual(out.result, 'ok');
  assert.deepStrictEqual(r.frames[0].target, { kind: 'screen', secureInputOwner: 'SecurityAgent' });
  const locked = rig({ ls: { locked: true, secureInput: true, secureInputOwner: 'loginwindow' } });
  assert.strictEqual((await fillOnce(locked, { screen: true })).result, 'not_offered');
  assert.strictEqual(locked.frames.length, 0);
});

// ---- PF6: Part 3 Bridge rows, one test each ------------------------------------------------------------------------
test('PF6 prompt gone before the fill: prompt_gone, not counted', async () => {
  const r = rig({ pane: { screen: '$ ' } });
  assert.strictEqual((await fillOnce(r)).result, 'prompt_gone');
  assert.strictEqual(r.run.attempts('mac-a'), null);
});
test('PF6 echo on / wrong program / ssh: not_offered, not counted', async () => {
  for (const pane of [{ stty: 'lflags: echo' }, { ps: '  9 9 9 ssh\n' }, { ps: '  9 9 9 vim\n' }]) {
    const r = rig({ pane });
    assert.strictEqual((await fillOnce(r)).result, 'not_offered');
    assert.strictEqual(r.frames.length, 0);
  }
});
test('PF6 pane on another Mac than the enrolment: not_offered', async () => {
  const r = rig();
  r.conn.machineId = 'mac-b';
  assert.strictEqual((await fillOnce(r)).result, 'not_offered');
});
test('PF6 rejected: a strike; the second confirmed rejection removes the saved password', async () => {
  const r = rig({ helper: { result: 'rejected', verified: true } });
  const a = await fillOnce(r);
  assert.strictEqual(a.result, 'rejected'); assert.strictEqual(a.removed, undefined);
  const b = await fillOnce(r);
  assert.strictEqual(b.result, 'rejected'); assert.strictEqual(b.removed, true);
  assert.strictEqual(r.removed.length, 1);
  assert.strictEqual(r.removed[0].machineId, 'mac-a');
  assert.strictEqual(r.removed[0].deviceId, 'dev-1');
});
test('PF6 another viewer holds control: not_controller', async () => {
  assert.strictEqual((await fillOnce(rig({ control: false }))).result, 'not_controller');
});
test('PF6 fill switch off on the Mac (unset = default off, off_by_owner): fill_off_on_mac', async () => {
  assert.strictEqual((await fillOnce(rig({ sw: 'unset' }))).result, 'fill_off_on_mac');
  assert.strictEqual((await fillOnce(rig({ sw: 'off_by_owner' }))).result, 'fill_off_on_mac');
  const r = rig();
  const ch = await r.run.begin({ paneId: 'surface-a' }, r.conn);
  r.setSw('off_by_owner'); r.run.switchChanged();
  const late = await r.run.run({ opId: 'op-1', challengeId: ch.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(late.result, 'fill_off_on_mac');
  r.setSw('on');
  const gone = await r.run.run({ opId: 'op-2', challengeId: ch.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(gone.result, 'challenge_invalid');   // the switch-off dropped the challenge
});
test('PF6 bridge older than the app: the capability carries fill v1 (an app that finds none shows no button)', () => {
  const dir = tmp();
  assert.deepStrictEqual(pf.fillCapability({ stateDir: dir, unlockCap: { ready: true } }), { v: 1, ready: false, reason: 'fill_off_on_mac', macSwitch: 'unset' });
});
test('PF6 helper crash after the hand-off: helper_crashed, charged', async () => {
  const r = rig({ helper: new Error('died') });
  assert.strictEqual((await fillOnce(r)).result, 'helper_crashed');
  assert.strictEqual(r.run.attempts('mac-a').tries, 1);
});
test('PF6 rate limit: own counter, refused with retryAfterMs past rateMax', async () => {
  const r = rig({ helper: { result: 'ok', verified: true }, limits: { rateMax: 2 } });
  assert.strictEqual((await fillOnce(r)).result, 'ok');
  assert.strictEqual((await fillOnce(r)).result, 'ok');
  const third = await r.run.begin({ paneId: 'surface-a' }, r.conn);
  const out = await r.run.run({ opId: 'op-x', challengeId: third.challengeId, envelope: ENVELOPE, credentialVersion: 1, paneId: 'surface-a' }, r.conn);
  assert.strictEqual(out.result, 'rate_limited');
  assert.ok(out.retryAfterMs > 0);
  assert.ok(!fs.existsSync(path.join(r.dir, 'unlock-attempts.json')));   // not the unlock counter
});
test('PF6 character outside the key map: bad_chars from the helper, not charged', async () => {
  const r = rig({ helper: { result: 'bad_chars', verified: false } });
  assert.strictEqual((await fillOnce(r)).result, 'bad_chars');
  assert.strictEqual(r.run.attempts('mac-a').tries, 0);
});
test('PF6 a helper answer outside the union becomes unknown', async () => {
  assert.strictEqual((await fillOnce(rig({ helper: { result: 'typed ' + SENTINEL } }))).result, 'unknown');
});

// ---- PF7: scrubber ------------------------------------------------------------------------------------------------
test('PF7 no fill log line or state file holds the password, envelope, nonce, pane id or screen text', async () => {
  const r = rig();
  await fillOnce(r);
  r.setHelper({ result: 'rejected', verified: true }); await fillOnce(r); await fillOnce(r);
  r.setHelper(new Error('died')); await fillOnce(r);
  r.setHelper({ result: 'nonsense ' + SENTINEL }); await fillOnce(r);
  await fillOnce(rig({ pane: { stty: 'lflags: echo' } }));
  assert.ok(r.logs.length >= 8);
  const nonce = Buffer.from('x'.repeat(16)).toString('base64');
  const bad = [SENTINEL, ENVELOPE, 'surface-a', '%12', 'sudo] password', 'ttys012', 'example.sock', nonce];
  for (const l of r.logs) { assert.match(l, /^fill\.[a-z_ ]+( [a-z_]+=[a-z_0-9]+)*$/, l); for (const b of bad) assert.ok(!l.includes(b), l); }
  for (const f of fs.readdirSync(r.dir)) { const s = fs.readFileSync(path.join(r.dir, f), 'utf8'); for (const b of bad) assert.ok(!s.includes(b), f); }
  assert.strictEqual(pf.logEvent(() => {}, 'fill.fail', { reason: SENTINEL, why: SENTINEL, envelope: ENVELOPE, pane: '%12' }), 'fill.fail reason=unknown why=other');
});

test('PF7 + PF4 hand-off: the helper gets only --pane-fill on its command line, the frame on stdin; a ps scan meanwhile finds no envelope', async () => {
  const dir = tmp(), bin = path.join(dir, 'hm-screen-stream'), argvFile = path.join(dir, 'argv'), inFile = path.join(dir, 'stdin');
  fs.writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > ' + JSON.stringify(argvFile) + '\ncat > ' + JSON.stringify(inFile) + '\nsleep 0.4\nprintf \'{"result":"ok","verified":true,"returnPosted":true}\\n\'\n', { mode: 0o700 });
  const h = pf.createFillHelper({ bin });
  const frame = { v: 1, opId: 'op-1', envelope: ENVELOPE, target: { kind: 'tmux', pane: '%1' } };
  const scans = [];
  let done = false;
  const p = h.fill(frame).then((x) => { done = true; return x; });
  while (!done) { scans.push(execFileSync('/bin/ps', ['-axww', '-o', 'args='], { encoding: 'utf8' })); await new Promise((r) => setTimeout(r, 20)); }
  const r = await p;
  assert.deepStrictEqual(r, { result: 'ok', verified: true, returnPosted: true });
  assert.strictEqual(fs.readFileSync(argvFile, 'utf8'), '--pane-fill\n');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(inFile, 'utf8')), frame);
  assert.ok(scans.length >= 3);
  assert.ok(scans.some((s) => s.includes(bin)), 'the scan saw the helper run');
  for (const s of scans) assert.ok(!s.includes(ENVELOPE) && !s.includes(SENTINEL));
  // a helper that dies without an answer = helper_crashed (charged by the op)
  fs.writeFileSync(bin, '#!/bin/sh\ncat > /dev/null\nexit 3\n', { mode: 0o700 });
  assert.strictEqual((await h.fill(frame)).result, 'helper_crashed');
  assert.strictEqual((await pf.createFillHelper({ bin, limits: { helperFrameMaxBytes: 10 } }).fill(frame)).result, 'bad_request');
});

test('PF6 every literal result code in the helper fill sources is in the fill union (lib/pane-fill.js RESULTS)', () => {
  const SW = path.join(__dirname, '..', 'native', 'hyprmux-bridge', 'Sources');
  const main = fs.readFileSync(path.join(SW, 'HMScreenStream', 'main.swift'), 'utf8');
  const a = main.indexOf('} else if args == ["--pane-fill"]'), b = main.indexOf('} else if args.contains("--probe")');
  assert.ok(a > 0 && b > a, 'the --pane-fill branch exists');
  const src = fs.readFileSync(path.join(SW, 'ScreenStreamCore', 'PaneFill.swift'), 'utf8') + main.slice(a, b);
  const found = new Set();
  for (const m of src.matchAll(/(?:refused|result|fail|done|out)\(?\s*(?:=|:)?\s*"([a-z_]+)"/g)) found.add(m[1]);
  for (const m of src.matchAll(/\.refused\("([a-z_]+)"\)/g)) found.add(m[1]);
  assert.ok(found.size >= 5, 'scan found the codes: ' + [...found]);
  for (const c of found) assert.ok(pf.RESULTS.has(c), 'helper fill code outside the union: ' + c);
});

test('PF4 the helper stdin cap equals LIMITS.fill.helperFrameMaxBytes (Swift PaneFillWire.maxLineBytes)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'native/hyprmux-bridge/Sources/ScreenStreamCore/PaneFill.swift'), 'utf8');
  const m = /static let maxLineBytes = (\d+)/.exec(src);
  assert.ok(m, 'the Swift constant exists');
  assert.strictEqual(Number(m[1]), LIMITS.fill.helperFrameMaxBytes);
  assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, envelope: 'A'.repeat(LIMITS.unlock.envelopeMaxB64), target: { tty: '/dev/ttys0000' } })) < LIMITS.fill.helperFrameMaxBytes);
});


// ---- lane owner 2026-12-31: plain cmux panes are fillable (same checks), and RD socket replies echo reqId/opId -------
const UUID = '0E570B10-0000-4000-8000-00000000C0DE';
// cmux tree --all --json --id-format both, cut down to the fields read (example ids only)
const tree = (surfaces) => JSON.stringify({ windows: [{ workspaces: [{ panes: [{ id: 'P1', surfaces }] }] }] });
test('PF3 cmux pane terminal: cmux tree record for that surface id; none, null, an odd value or two records fail closed', () => {
  assert.strictEqual(pf.ttyFromTree(tree([{ id: UUID, ref: 'surface:1', tty: 'ttys004' }, { id: UUID + 'X', tty: 'ttys009' }]), UUID), '/dev/ttys004');
  assert.strictEqual(pf.ttyFromTree(tree([{ id: UUID, tty: '/dev/ttys004' }]), UUID), '/dev/ttys004');
  assert.strictEqual(pf.ttyFromTree(tree([{ id: UUID, tty: null }]), UUID), null);          // tmux-attached panes today: no record
  assert.strictEqual(pf.ttyFromTree(tree([{ id: UUID, tty: '/dev/disk0' }]), UUID), null);
  assert.strictEqual(pf.ttyFromTree(tree([{ id: UUID, tty: 'ttys004' }, { id: UUID, tty: 'ttys005' }]), UUID), null);
  assert.strictEqual(pf.ttyFromTree(tree([]), UUID), null);
  assert.strictEqual(pf.ttyFromTree('not json', UUID), null);
  assert.strictEqual(pf.ttyFromTree(tree([{ id: 'surface:1', tty: 'ttys004' }]), 'surface:1'), null);
});

test('PF3 cmux pane: echo off + allowed program = offer with a cmux target; echo on, ssh, bad id, tmux-cli backend = none', async () => {
  const deps = (o) => { const d = paneDeps(o); return { ...d, resolve: async () => (o && o.kindOverride) || { kind: 'cmux', surface: UUID } }; };
  assert.deepStrictEqual(await pf.checkPane(deps(), UUID), { ok: true, target: { kind: 'cmux', surface: UUID, tty: '/dev/ttys012', promptHash: pf.promptHash('[sudo] password for example:') } });
  assert.deepStrictEqual(await pf.checkPane(deps({ stty: 'lflags: icanon echo' }), UUID), { result: 'not_offered', why: 'echo_on' });
  assert.deepStrictEqual(await pf.checkPane(deps({ ps: '  9 9 9 ssh\n' }), UUID), { result: 'not_offered', why: 'foreground' });
  assert.deepStrictEqual(await pf.checkPane(deps({ tty: null }), UUID), { result: 'not_offered', why: 'no_tty' });
  assert.deepStrictEqual(await pf.checkPane(deps({ kindOverride: { kind: 'cmux', surface: 'surface:12' } }), UUID), { result: 'not_offered', why: 'backend' });
  assert.deepStrictEqual(await pf.checkPane(deps({ kindOverride: { kind: 'tmux-cli' } }), UUID), { result: 'not_offered', why: 'backend' });
  // the op carries the cmux target to the helper exactly as checked
  const r = rig();
  r.pd.resolve = async () => ({ kind: 'cmux', surface: UUID });
  assert.strictEqual((await fillOnce(r, { paneId: UUID })).result, 'ok');
  assert.deepStrictEqual(r.frames[0].target, { kind: 'cmux', surface: UUID, tty: '/dev/ttys012', promptHash: pf.promptHash('[sudo] password for example:') });
});

test('PF3 cmux rig: the terminal cmux names for the surface (tree record) gets the real stty/ps checks; echo off + allowed = offer, echo on or other program = none', { skip: !tmuxBin() && 'tmux not installed' }, async () => {
  const bin = tmuxBin(), dir = tmp(), sock = path.join(dir, 's');
  const t = (...a) => execFileSync(bin, ['-S', sock, ...a], { encoding: 'utf8', env: { ...process.env, TMUX: '', TMUX_PANE: '' } });
  const io = pf.tmuxPaneIo();
  const silentId = '0E570B10-0000-4000-8000-0000000051E7', loudId = '0E570B10-0000-4000-8000-00000000A0D1';
  try {
    t('new-session', '-d', '-s', 'p64c', '-x', '100', '-y', '20', 'sh', '-c', 'stty -echo; printf "Password: "; IFS= read -r x; sleep 30');
    t('split-window', '-t', 'p64c:0', 'sh', '-c', 'printf "Password: "; IFS= read -r x; sleep 30');
    const pane = { [silentId]: t('display-message', '-p', '-t', 'p64c:0.0', '#{pane_id}').trim(), [loudId]: t('display-message', '-p', '-t', 'p64c:0.1', '#{pane_id}').trim() };
    const ttyOf = (id) => t('display-message', '-p', '-t', pane[id], '#{pane_tty}').trim();
    // cmux read-screen stand-in = the same pane's text; cmux tree stand-in names each surface's real terminal
    const deps = (id) => ({ run: pf.defaultRun, limits: { allowPrograms: ['sh', 'bash', 'dash'] }, resolve: async () => ({ kind: 'cmux', surface: id }),
      screen: () => io.screen({ tmuxBin: bin, socket: sock, pane: pane[id] }),
      tty: async () => pf.ttyFromTree(tree([{ id: silentId, tty: ttyOf(silentId).slice(5) }, { id: loudId, tty: ttyOf(loudId) }]), id) });
    for (let i = 0; i < 50 && !pf.promptLine(await io.screen({ tmuxBin: bin, socket: sock, pane: pane[loudId] })); i++) await new Promise((r) => setTimeout(r, 100));
    const ok = await pf.checkPane(deps(silentId), silentId);
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.strictEqual(ok.target.kind, 'cmux');
    assert.strictEqual(ok.target.tty, ttyOf(silentId));
    assert.deepStrictEqual(await pf.checkPane(deps(loudId), loudId), { result: 'not_offered', why: 'echo_on' });
    assert.deepStrictEqual(await pf.checkPane({ ...deps(silentId), limits: { allowPrograms: LIMITS.fill.allowPrograms } }, silentId), { result: 'not_offered', why: 'foreground' });
  } finally { try { t('kill-server'); } catch (_) { /* gone */ } }
});

test('PF5 RD socket: every fill reply echoes the request reqId, and the fill result its opId (the frame target is ignored)', async () => {
  const { EventEmitter } = require('events');
  const { createScreenWs } = require('../lib/screen-ws');
  const S = require('../lib/screen-stream');
  const tick = () => new Promise((r) => setImmediate(r));
  const pkt = (h, payload) => S.frame(S.encodePacket(h, Buffer.from(payload)));
  const r = rig();
  r.conn.machineId = 'm1';
  const run = pf.createPaneFill({ stateDir: r.dir, unlock: createUnlock({ keyId: () => '0123456789abcdef' }), log: () => {}, macSwitch: () => 'on',
    enrolment: () => ({ accountId: 'example', credentialVersion: 1 }), readiness: async () => ({ ready: true }),
    check: async () => pf.checkScreen({ locked: false, secureInput: true, secureInputOwner: 'SecurityAgent' }, true),
    helper: { fill: async (f) => { r.frames.push(f); return { result: 'ok', verified: true }; } } });
  const info = { w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: true };
  const api = { open: (m, q, onChunk) => { setImmediate(() => onChunk(pkt({ type: 5, gen: q.gen }, JSON.stringify({ kind: 'started', gen: q.gen })))); return { close() {} }; },
    op: async () => undefined, input: async () => ({ status: 200, body: { ok: true } }), info: async () => ({ ...info }) };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null), accept: () => null, refuse: () => {},
    policy: null, bridge: api, kbps: () => 100000, log: () => {}, deviceOf: () => 'example-ipad-1', paneFill: run });
  const ws = new EventEmitter();
  ws.sent = []; ws.closed = null; ws.bufferedAmount = 0; ws.markHello = () => {};
  ws.send = (d) => { if (typeof d === 'string') ws.sent.push(JSON.parse(d)); return true; };
  ws.close = (c) => { ws.closed = c; ws.emit('close', c); };
  const say = (o) => ws.emit('message', JSON.stringify(o), false);
  sw.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  say({ t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 });
  await tick(); await tick();
  const fills = () => ws.sent.filter((x) => x.t === 'fill_challenge' || x.t === 'fill_result');
  say({ t: 'fill_begin', reqId: 'q1', target: { kind: 'screen' } });
  for (let i = 0; i < 20 && !fills().length; i++) await tick();
  const first = fills()[0];
  assert.strictEqual(first.reqId, 'q1', JSON.stringify(first));
  if (first.t === 'fill_challenge') {
    say({ t: 'fill', reqId: 'q2', opId: 'o2', challengeId: first.challengeId, envelope: ENVELOPE, credentialVersion: 1, target: { kind: 'screen' } });
  } else {
    say({ t: 'fill', reqId: 'q2', opId: 'o2', challengeId: 'none', envelope: ENVELOPE, credentialVersion: 1, target: { kind: 'screen' } });
  }
  for (let i = 0; i < 20 && fills().length < 2; i++) await tick();
  say({ t: 'fill_status', reqId: 'q3', opId: 'o2' });
  for (let i = 0; i < 20 && fills().length < 3; i++) await tick();
  const [, second, third] = fills();
  assert.deepStrictEqual([second.t, second.reqId, second.opId], ['fill_result', 'q2', 'o2']);
  assert.deepStrictEqual([third.t, third.reqId, third.opId], ['fill_result', 'q3', 'o2']);
  if (first.t === 'fill_challenge') { assert.strictEqual(second.result, 'ok'); assert.deepStrictEqual(r.frames[0].target, { kind: 'screen', secureInputOwner: 'SecurityAgent' }); }
  console.log(`# p64 RD socket first reply: ${first.t} ${first.result || ""}`);
});

// ---- PF8: Mac switch, capability, health row ----------------------------------------------------------------------
test('PF8 the menu file is read as the menu shows it; absent = unset = off; the Swift literals are the ones its test asserts', () => {
  const dir = tmp();
  assert.strictEqual(pf.SWITCH_FILE, 'fill-switch.json');
  assert.strictEqual(pf.readFillSwitch(dir), 'unset');
  const ON = '{"enabledBy":"owner","mac":"on","v":1}', OFF = '{"mac":"off_by_owner","v":1}';
  fs.writeFileSync(path.join(dir, pf.SWITCH_FILE), ON); assert.strictEqual(pf.readFillSwitch(dir), 'on');
  fs.writeFileSync(path.join(dir, pf.SWITCH_FILE), OFF); assert.strictEqual(pf.readFillSwitch(dir), 'off_by_owner');
  fs.writeFileSync(path.join(dir, pf.SWITCH_FILE), '{"mac":"on"}'); assert.strictEqual(pf.readFillSwitch(dir), 'unset');
  const swiftTest = fs.readFileSync(path.join(__dirname, '..', 'native/hyprmux-bridge/Tests/BridgeCoreTests/FillSwitchP64Tests.swift'), 'utf8');
  assert.ok(swiftTest.includes('#"' + ON + '"#'));
  assert.ok(swiftTest.includes('#"' + OFF + '"#'));
  assert.ok(swiftTest.includes('"/Users/u/.config/cmux-remote/fill-switch.json"'));
  // the unlock switch never turns fill on: a p58 setup writes unlock-switch.json only
  fs.rmSync(path.join(dir, pf.SWITCH_FILE));
  fs.writeFileSync(path.join(dir, 'unlock-switch.json'), '{"enabledBy":"dev-1","mac":"on","v":1}');
  assert.strictEqual(pf.readFillSwitch(dir), 'unset');
});

test('PF8 capability: ready only when unlock is ready AND the fill switch is on', () => {
  const dir = tmp();
  assert.deepStrictEqual(pf.fillCapability({ stateDir: dir, unlockCap: { ready: false, reason: 'unsupported_mac_os' } }), { v: 1, ready: false, reason: 'unsupported_mac_os', macSwitch: 'unset' });
  fs.writeFileSync(path.join(dir, pf.SWITCH_FILE), '{"enabledBy":"owner","mac":"on","v":1}');
  assert.deepStrictEqual(pf.fillCapability({ stateDir: dir, unlockCap: { ready: true } }), { v: 1, ready: true, macSwitch: 'on' });
  assert.deepStrictEqual(pf.fillCapability({ stateDir: dir, unlockCap: null }), { v: 1, ready: false, reason: 'helper_unavailable', macSwitch: 'on' });
});

test('PF8 health row: off by default, on, on but unlock not ready, unreadable; no row when not wired', async () => {
  const { fillCheck } = require('../lib/health');
  assert.strictEqual(await fillCheck({}), null);
  const row = (f) => fillCheck({ fill: async () => f });
  assert.deepStrictEqual(await row({ ready: false, reason: 'fill_off_on_mac', macSwitch: 'unset' }), { id: 'fill', state: 'ok', reason: 'Password fill is off on this Mac', fix: null, skipped: false, value: 'off' });
  assert.strictEqual((await row({ ready: true, macSwitch: 'on' })).value, 'on');
  const nr = await row({ ready: false, reason: 'helper_unavailable', macSwitch: 'on' });
  assert.strictEqual(nr.state, 'warn'); assert.strictEqual(nr.value, 'not_ready');
  assert.strictEqual((await row(null)).state, 'warn');
});
