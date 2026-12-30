'use strict';
// p64: the Bridge reaches the cmux socket on a Mac whose env has no CMUX_SOCKET_PASSWORD by reading cmux's own password
// file (lib/secrets-stdin.js loadCmuxSocketPasswordFile). Example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const s = require('../lib/secrets-stdin');
const pf = require('../lib/pane-fill');

const EXAMPLE = 'example-socket-pass-p64';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p64sp-'));
function withFile(content, mode = 0o600) { const d = tmp(), f = path.join(d, 'socket-control-password'); fs.writeFileSync(f, content); fs.chmodSync(f, mode); return f; }
function noEnv(fn) {
  const saved = process.env.CMUX_SOCKET_PASSWORD; delete process.env.CMUX_SOCKET_PASSWORD;
  try { return fn(); } finally { if (saved !== undefined) process.env.CMUX_SOCKET_PASSWORD = saved; }
}

test('p64 socket password: a 0600 file of this user is read once into memory and used for the socket only', () => noEnv(() => {
  const writes = [];
  const ow = process.stderr.write, oo = process.stdout.write, ol = console.log, oe = console.error;
  process.stderr.write = (c, ...a) => { writes.push(String(c)); return true; };
  process.stdout.write = (c, ...a) => { writes.push(String(c)); return true; };
  console.log = (...a) => writes.push(a.join(' ')); console.error = (...a) => writes.push(a.join(' '));
  let state;
  try { state = s.loadCmuxSocketPasswordFile({ file: withFile(EXAMPLE + '\n') }); } finally { process.stderr.write = ow; process.stdout.write = oo; console.log = ol; console.error = oe; }
  assert.strictEqual(state, 'ok');
  assert.strictEqual(s.cmuxSocketPasswordState(), 'file');
  assert.strictEqual(s.cmuxSocketAuth().password, EXAMPLE);
  // never in a child env, not even the cmux CLI's (the CLI reads the file itself), never printed
  assert.ok(!JSON.stringify(s.childEnv({})).includes(EXAMPLE));
  assert.ok(!JSON.stringify(s.cmuxChildEnv({})).includes(EXAMPLE));
  assert.ok(!writes.some((w) => w.includes(EXAMPLE)), 'nothing printed holds the password');
}));

test('p64 socket password: the env value wins over the file', () => {
  const saved = process.env.CMUX_SOCKET_PASSWORD;
  process.env.CMUX_SOCKET_PASSWORD = 'example-env-pass';
  try {
    s.loadCmuxSocketPasswordFile({ file: withFile(EXAMPLE) });
    assert.strictEqual(s.cmuxSocketPasswordState(), 'env');
    assert.strictEqual(s.cmuxSocketAuth().password, 'example-env-pass');
  } finally { if (saved === undefined) delete process.env.CMUX_SOCKET_PASSWORD; else process.env.CMUX_SOCKET_PASSWORD = saved; }
});

test('p64 socket password: missing, group/other bits, a symlink, another owner, empty or two lines = no password, a reason, no throw', () => noEnv(() => {
  const d = tmp();
  const cases = [
    [{ file: path.join(d, 'absent') }, 'missing'],
    [{ file: withFile(EXAMPLE, 0o644) }, 'mode'],
    [{ file: withFile(EXAMPLE, 0o640) }, 'mode'],
    [{ file: (() => { const l = path.join(tmp(), 'link'); fs.symlinkSync(withFile(EXAMPLE), l); return l; })() }, 'not_file'],
    [{ file: d }, 'not_file'],
    [{ file: withFile(EXAMPLE), uid: 4242424 }, 'owner'],
    [{ file: withFile('\n') }, 'empty'],
    [{ file: withFile(EXAMPLE + '\nsecond') }, 'bad_value'],
  ];
  for (const [opts, want] of cases) {
    s.loadCmuxSocketPasswordFile({ file: withFile(EXAMPLE) });   // a good read first: a refused one must clear it
    assert.strictEqual(s.loadCmuxSocketPasswordFile(opts), want, want);
    assert.strictEqual(s.cmuxSocketPasswordState(), want);
    assert.strictEqual(s.cmuxSocketAuth().password, '', want);
  }
  assert.strictEqual(s.cmuxPasswordFilePath({}, '/Users/example'), '/Users/example/.local/state/cmux/socket-control-password');
  assert.strictEqual(s.cmuxPasswordFilePath({ CMUX_SOCKET_PASSWORD_FILE: '/tmp/example-pw' }, '/Users/example'), '/tmp/example-pw');
}));

test('p64 no cmux socket password: no offer on a plain cmux pane (tmux panes unaffected), capability and health say why', async () => {
  const UUID = '0E570B10-0000-4000-8000-0000000051E7';
  const deps = (t) => ({ resolve: async () => t, screen: async () => '[sudo] password for example: ', tty: async () => ({ tty: '/dev/ttys012', leader: '1:2' }),
    run: async (bin) => (bin === '/bin/stty' ? 'lflags: -echo' : '  9 9 9 sudo\n') });
  assert.deepStrictEqual(await pf.checkPane(deps({ kind: 'cmux', surface: UUID, noAuth: true }), UUID), { result: 'not_offered', why: 'cmux_auth' });
  assert.strictEqual((await pf.checkPane(deps({ kind: 'cmux', surface: UUID, noAuth: false }), UUID)).ok, true);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, pf.SWITCH_FILE), JSON.stringify({ v: 1, mac: 'on' }));
  assert.deepStrictEqual(pf.fillCapability({ stateDir: dir, unlockCap: { ready: true }, cmuxAuth: 'missing' }), { v: 1, ready: true, macSwitch: 'on', cmuxSocket: 'missing' });
  assert.strictEqual(pf.fillCapability({ stateDir: dir, unlockCap: { ready: true }, cmuxAuth: 'file' }).cmuxSocket, 'ok');
  assert.strictEqual(pf.fillCapability({ stateDir: dir, unlockCap: { ready: true } }).cmuxSocket, undefined);
  const { fillCheck } = require('../lib/health');
  const row = await fillCheck({ fill: async () => ({ ready: true, macSwitch: 'on', cmuxSocket: 'missing' }) });
  assert.strictEqual(row.state, 'warn'); assert.strictEqual(row.value, 'tmux_only');
  assert.strictEqual((await fillCheck({ fill: async () => ({ ready: true, macSwitch: 'on', cmuxSocket: 'ok' }) })).value, 'on');
});
