'use strict';
// HMX-216 p56: on a fresh Mac the tunnel agent can start in the same second sign-in writes its token (or while the
// core rewrites PORT). It used to fail() with exit 78 (EX_CONFIG), and launchd never relaunches a job that exits 78,
// so the tunnel stayed down until the next boot (fresh-VM proof s7sig4e: runs = 1, healthz 530). These conditions
// clear by themselves, so the agent waits: exit 75 (KeepAlive relaunches it) and one core.log line per run of waits.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-tw-'));
  const rt = path.join(dir, 'rt');
  fs.mkdirSync(path.join(rt, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'bridge-app', 'hyprmux-runtime.js'), path.join(rt, 'hyprmux-runtime.js'));
  for (const f of fs.readdirSync(path.join(ROOT, 'lib'))) {
    if (f.endsWith('.js')) fs.copyFileSync(path.join(ROOT, 'lib', f), path.join(rt, 'lib', f));
  }
  const home = path.join(dir, 'home');
  const state = path.join(home, 'Library', 'Application Support', 'HyprMux');
  fs.mkdirSync(path.join(state, 'logs'), { recursive: true, mode: 0o700 });
  fs.chmodSync(state, 0o700);
  const run = () => spawnSync(process.execPath, [path.join(rt, 'hyprmux-runtime.js'), 'tunnel'], {
    env: { HOME: home, HYPRMUX_LOGGED: '1', PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000,
  });
  const waits = () => {
    const f = path.join(state, 'logs', 'core.log');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('tunnel-agent-wait')) : [];
  };
  return { state, run, waits, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('no tunnel token yet: the agent waits (exit 75, relaunched by launchd), never exit 78', () => {
  const r = rig();
  try {
    const a = r.run();
    assert.strictEqual(a.status, 75, a.stderr);
    const b = r.run();
    assert.strictEqual(b.status, 75, b.stderr);
    const w = r.waits();
    assert.strictEqual(w.length, 1, 'one wait line per run of waits');
    assert.match(w[0], /reason=no_tunnel_token/);
  } finally { r.cleanup(); }
});

test('token written but no PORT yet: the agent waits with reason no_port', () => {
  const r = rig();
  try {
    fs.writeFileSync(path.join(r.state, 'tunnel-token'), 'x', { mode: 0o600 });
    const a = r.run();
    assert.strictEqual(a.status, 75, a.stderr);
    const w = r.waits();
    assert.strictEqual(w.length, 1);
    assert.match(w[0], /reason=no_port/);
  } finally { r.cleanup(); }
});

test('the tunnel start path has no fail() exit before cloudflared starts', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'bridge-app', 'hyprmux-runtime.js'), 'utf8');
  const block = src.slice(src.indexOf("if (mode === 'tunnel')"), src.indexOf('supervise(cloudflared'));
  assert.ok(block.length > 0, 'tunnel block found');
  assert.doesNotMatch(block, /\bfail\('/);
});
