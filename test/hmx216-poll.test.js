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
const snap = (f) => procs.snapshot({ psAll: async () => '', tmuxAt: f.tmux, tmuxSockets: ['/fake'] });
const want = (i) => (i % 5 === 0 ? null : `SURF-${i}`);

test('35 sessions: one snapshot is 3 tmux calls (was 37), every CMUX_SURFACE_ID right', async () => {
  const f = fakeTmux(35);
  const s = await snap(f);
  assert.equal(f.calls.length, 3);
  assert.equal(s.sessions.length, 35);
  for (const x of s.sessions) assert.equal(x.surfaceId, want(Number(x.name.slice(1))), x.name);
});

test('a chain cut short by a failing session keeps what it reached and reads the rest one by one', async () => {
  const f = fakeTmux(12, { failAt: 7 });
  const s = await snap(f);
  for (const x of s.sessions) assert.equal(x.surfaceId, want(Number(x.name.slice(1))), x.name);
  const singles = f.calls.filter((a) => a[0] === 'show-environment' && !a.includes(';')).length;
  assert.equal(singles, 6, 'sessions 7..12 fall back; 1..6 came from the batch');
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
