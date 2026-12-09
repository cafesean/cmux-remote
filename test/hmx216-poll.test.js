'use strict';
// HMX216: the Bridge spawned ~900 processes/min on the mini (tmux 538-736/min). One ps+tmux snapshot now
// reads every session's CMUX_SURFACE_ID in one tmux call, and the shared poll windows are >= 10 s.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { execFileSync } = require('child_process');
const procs = require('../sessions/procs.js');
const cfg = require('../config/limits');

const SEP = '|^|';
function fakeTmux(n, { failAt = 0 } = {}) {
  const calls = [];
  const tmux = async (socket, args) => {
    calls.push(args);
    if (args[0] === 'list-panes') {
      return Array.from({ length: n }, (_, i) => [`s${i + 1}`, `%${i + 1}`, 40000 + i, 1, 1, 0, 1, '/w', 1, `@${i + 1}`, 'zsh', 0].join(SEP)).join('\n');
    }
    if (args[0] === 'list-clients') return '';
    // A `;` chain: run each command until one fails (tmux stops the chain at the first error).
    const cmds = [[]];
    for (const a of args) { if (a === ';') cmds.push([]); else cmds[cmds.length - 1].push(a); }
    let out = '';
    for (const c of cmds) {
      const name = c[c.indexOf('-t') + 1].slice(1);
      const i = Number(name.slice(1));
      if (c[0] === 'display-message') { out += c[c.length - 1].replace('#{session_name}', name) + '\n'; continue; }
      if (c[0] === 'show-environment') {
        if (i === failAt && cmds.length > 1) { const e = new Error('unknown variable'); e.stdout = out; throw e; }
        if (i % 5 === 0) { if (c.length > 3) throw new Error('unknown variable: CMUX_SURFACE_ID'); out += 'PATH=/x\n'; continue; }
        out += `PATH=/x\nCMUX_SURFACE_ID=SURF-${i}\n`;
      }
    }
    return out;
  };
  return { tmux, calls };
}
const snap = (f, now = 1e12) => procs.snapshot({ psAll: async () => '', tmuxAt: f.tmux, tmuxSockets: ['/fake'], now: () => now });
test.beforeEach(() => procs.resetSurfaceIdCache());
const want = (i) => (i % 5 === 0 ? null : `SURF-${i}`);

test('35 sessions: one snapshot is 3 tmux calls (was 37), every CMUX_SURFACE_ID right', async () => {
  const f = fakeTmux(35);
  const s = await snap(f);
  assert.equal(f.calls.length, 3);
  assert.equal(s.sessions.length, 35);
  for (const x of s.sessions) assert.equal(x.surfaceId, want(Number(x.name.slice(1))), x.name);
});

test('a chain cut short by a failing session keeps what it reached, goes on after it, reads it alone once', async () => {
  const f = fakeTmux(12, { failAt: 7 });
  const s = await snap(f);
  for (const x of s.sessions) assert.equal(x.surfaceId, want(Number(x.name.slice(1))), x.name);
  const singles = f.calls.filter((a) => a[0] === 'show-environment' && !a.includes(';')).length;
  assert.equal(singles, 1, 'only the failing session is read alone');
  assert.equal(f.calls.filter((a) => a.includes(';')).length, 2, 'one chain, then one for 8..12');
});

// The mini: 35 sessions, one gone between list-panes and the env chain, tmux exits 1 on it.
function goneTmux(n, gone) {
  const calls = [];
  const tmux = async (socket, args) => {
    calls.push(args);
    if (args[0] === 'list-panes') {
      return Array.from({ length: n }, (_, i) => [`s${i + 1}`, `%${i + 1}`, 40000 + i, 1, 1, 0, 1, '/w', 1000 + i, `@${i + 1}`, 'zsh', 0].join(SEP)).join('\n');
    }
    if (args[0] === 'list-clients') return '';
    const cmds = [[]];
    for (const a of args) { if (a === ';') cmds.push([]); else cmds[cmds.length - 1].push(a); }
    let out = '';
    for (const c of cmds) {
      const t = c[c.indexOf('-t') + 1];
      const i = Number(t.replace(/^=s/, '').replace(/:$/, ''));
      if (i === gone) { const e = new Error(`can't find session: s${i}`); e.stdout = out; throw e; }   // exit 1, stdout kept
      if (c[0] === 'display-message') { out += c[c.length - 1] + '\n'; continue; }
      out += c.length > 3 ? `CMUX_SURFACE_ID=SURF-${i}\n` : `PATH=/x\nCMUX_SURFACE_ID=SURF-${i}\n`;
    }
    return out;
  };
  return { tmux, calls };
}
const envCalls = (calls) => calls.filter((a) => a.includes('show-environment')).length;

test('35 sessions, one gone mid-chain: <= 2 tmux spawns per snapshot after the first, 0 env reads until refresh', async () => {
  const f = goneTmux(35, 17);
  const refresh = cfg.get('poll', 'tmuxSurfaceIdRefreshMs');
  assert.ok(refresh >= 60000);
  const t0 = 1e12;
  const first = await snap(f, t0);
  for (const x of first.sessions) {
    const i = Number(x.name.slice(1));
    assert.equal(x.surfaceId, i === 17 ? null : `SURF-${i}`, x.name);
  }
  const firstCalls = f.calls.length;
  assert.ok(envCalls(f.calls) <= 3, `first snapshot env reads ${envCalls(f.calls)}`);   // chain, chain after 17, s17 alone
  const perSnap = [];
  for (let k = 1; k <= 5; k++) {
    const before = f.calls.length;
    const s = await snap(f, t0 + k * 10000);
    perSnap.push(f.calls.slice(before));
    assert.equal(s.sessions.find((x) => x.name === 's3').surfaceId, 'SURF-3');
  }
  for (const c of perSnap) { assert.ok(c.length <= 2, `spawns ${c.length}`); assert.equal(envCalls(c), 0); }
  console.log(`# spawns per snapshot: first=${firstCalls} then=${perSnap.map((c) => c.length).join(',')}`);
  // Refresh window passed: one chain again (plus the gone session once), never one read per session.
  const before = f.calls.length;
  await snap(f, t0 + refresh + 1);
  assert.ok(envCalls(f.calls.slice(before)) <= 3);
});

test('a recreated session (new session_created) is re-read at once', async () => {
  const f = fakeTmux(4);
  await snap(f, 1e12);
  const n = f.calls.length;
  await snap(f, 1e12 + 1000);
  assert.equal(f.calls.length - n, 2, 'cached: list-panes + list-clients only');
  const g = { calls: f.calls, tmux: async (sock, args) => {
    const out = await f.tmux(sock, args);
    return args[0] === 'list-panes' ? out.split('\n').map((l) => l.split(SEP).map((v, j) => (j === 8 ? '99' : v)).join(SEP)).join('\n') : out;
  } };
  const m = f.calls.length;
  await snap(g, 1e12 + 2000);
  assert.equal(envCalls(f.calls.slice(m)), 1);
});

test('real tmux: the env chain matches sessions by marker (display-message -t =NAME: ) and survives a gone session', { skip: !require('fs').existsSync(require('../lib/tmux-cli').resolveTmuxBin('')) && 'no tmux' }, async () => {
  const os = require('os'); const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx-env1-'));
  const sock = path.join(dir, 's');
  const bin = require('../lib/tmux-cli').resolveTmuxBin('');
  try {
    for (const n of ['a', 'b', 'c']) execFileSync(bin, ['-S', sock, 'new-session', '-d', '-s', n, '-e', `CMUX_SURFACE_ID=SURF-${n}`]);
    // A wrapper over the real tmux whose list-panes also lists a session that does not exist (gone mid-chain).
    const wrap = path.join(dir, 'tmux');
    fs.writeFileSync(wrap, `#!/bin/bash\nif [ "$3" = list-panes ]; then "${bin}" "$@" || exit 1; printf 'b0|^|%%99|^|1|^|1|^|1|^|0|^|1|^|/w|^|1|^|@9|^|zsh|^|0\\n'; exit 0; fi\nexec "${bin}" "$@"\n`, { mode: 0o755 });
    process.env.TMUX_BIN = wrap;
    const s = await procs.snapshot({ psAll: async () => '', tmuxSockets: [sock] });
    const by = Object.fromEntries(s.sessions.map((x) => [x.name, x.surfaceId]));
    assert.deepEqual(by, { a: 'SURF-a', b: 'SURF-b', c: 'SURF-c', b0: null });
  } finally {
    delete process.env.TMUX_BIN;
    try { execFileSync(require('../lib/tmux-cli').resolveTmuxBin(''), ['-S', sock, 'kill-server']); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('poll windows live in config/limits.js and are >= 10 s', () => {
  assert.ok(cfg.get('listBuild', 'freshMs') >= 10000);
  assert.ok(cfg.get('poll', 'procSnapshotTtlMs') >= 10000);
  assert.ok(cfg.get('poll', 'layoutIdleMs') >= 10000);
});

test('3 clients on 35 tmux sessions spawn < 120/min; 0 clients ~0 (scripts/hmx216-poll-count.js)', { timeout: 60000 }, () => {
  const run = (c) => JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'hmx216-poll-count.js'), String(c), '12'], { encoding: 'utf8' }).trim().split('\n').pop());
  const three = run(3);
  assert.ok(three.total < 120, JSON.stringify(three));
  const none = run(0);
  assert.ok(none.total <= 6, JSON.stringify(none));
});
