'use strict';
// k37 (2026-12-09): a tunnel host lost its cloudflared connector ("graceful shutdown due to signal terminated")
// and no log named the sender. The tunnel agent now writes its start and stop reasons to core.log.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const reason = require('../lib/tunnel-reason');

const ROOT = path.join(__dirname, '..');
const RUNTIME_SRC = path.join(ROOT, 'scripts', 'bridge-app', 'hyprmux-runtime.js');

test('core.log line matches the native CoreLog format and keeps only safe characters', () => {
  const l = reason.line('tunnel-agent-stop', [['reason', 'port_not_ours'], ['detail', 'lsof timeout!'], ['x', null]],
    new Date('2026-12-09T12:29:06.123Z'));
  assert.strictEqual(l, '2026-12-09T12:29:06Z tunnel-agent-stop reason=port_not_ours detail=lsoftimeout\n');
});

test('stop marker is read once by the next start, none when absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k37-'));
  const m = path.join(dir, 'logs', 'tunnel-last-stop');
  assert.strictEqual(reason.takeLastStop(m), 'none');
  reason.recordStop(m, 'signal');
  assert.strictEqual(fs.statSync(m).mode & 0o777, 0o600);
  assert.strictEqual(reason.takeLastStop(m), 'signal');
  assert.strictEqual(reason.takeLastStop(m), 'none');
});

test('every self-stop in the tunnel supervisor logs before it signals', () => {
  const src = fs.readFileSync(RUNTIME_SRC, 'utf8');
  const tick = src.slice(src.indexOf("require('./lib/tunnel-owner').ownerCheck({"));
  assert.ok(tick.length > 0, 'owner check found');
  const stopAt = tick.indexOf("stop('port_not_ours'");
  const killAt = tick.indexOf("process.kill(process.pid, 'SIGTERM')");
  assert.ok(stopAt > 0 && killAt > stopAt, 'port_not_ours line is written before the SIGTERM');
  assert.match(src, /setInterval\(ownerTick, TUNNEL_OWNER_CHECK_MS\)/);
  assert.match(src, /stop\('signal', \[\['sig', sig\], \['caller', 'external'\]\]\)/);
  assert.match(src, /log\('tunnel-agent-start', \[\['prev', reason\.takeLastStop\(marker\)\]/);
});

// Runs the real supervisor in tunnel mode against a fake home whose port (1023: privileged, no user listener) has none: it must log one
// tunnel-agent-wait line with the reason, exit 75, and not repeat the line on the next launchd retry.
test('tunnel agent that cannot start logs why, once per run of waits', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'k37-home-'));
  const state = path.join(home, 'Library', 'Application Support', 'HyprMux');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.chmodSync(state, 0o700);
  fs.writeFileSync(path.join(state, 'tunnel-token'), 'example-token\n', { mode: 0o600 });
  fs.writeFileSync(path.join(state, '.env'), 'PORT=1023\n', { mode: 0o600 });
  // The build places hyprmux-runtime.js at the package root next to lib/ (build-runtime.sh); mirror that.
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'k37-pkg-'));
  fs.copyFileSync(RUNTIME_SRC, path.join(pkg, 'hyprmux-runtime.js'));
  fs.symlinkSync(path.join(ROOT, 'lib'), path.join(pkg, 'lib'));
  const run = () => spawnSync(process.execPath, [path.join(pkg, 'hyprmux-runtime.js'), 'tunnel'],
    { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
  const r1 = run();
  assert.strictEqual(r1.status, 75, r1.stderr);
  const core = () => fs.readFileSync(path.join(state, 'logs', 'core.log'), 'utf8');
  assert.match(core(), /tunnel-agent-wait reason=port_not_ours detail=no_listener prev=none caller=start_check pid=\d+ ppid=\d+/);
  const r2 = run();
  assert.strictEqual(r2.status, 75, r2.stderr);
  assert.strictEqual(core().split('\n').filter((l) => l.includes('tunnel-agent-wait')).length, 1, core());
});
