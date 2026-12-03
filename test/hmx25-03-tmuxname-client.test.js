'use strict';
// HMX25-03 — the tmux session name of a cmux surface uses the same lookup order as its agent:
// the attached client's own CMUX_SURFACE_ID (D241) first, then the session env, then the attach title.
// ps/tmux env are injected fixtures; example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const procs = require('../sessions/procs.js');

const SOCK = '/tmp/example/tmux-501/default';
const SURF_X = 'AAAAAAAA-0000-4000-8000-00000000000A';   // session env (stale: the spawn script's pane)
const SURF_Y = 'BBBBBBBB-0000-4000-8000-00000000000B';   // the pane whose tmux client shows the session
const PS = [
  '   10     1 /Applications/cmux.app/Contents/MacOS/cmux',
  '   30    10 /usr/bin/login -flp user /bin/zsh',
  '   31    30 -zsh',
  `   32    31 tmux -S ${SOCK} attach -t =work-3`,
  '  100     1 tmux -S /tmp/example/tmux-501/default new -d -s work-3',
  '  200   100 -zsh',
  '  201   200 /Users/example/.local/bin/claude -n work-3',
].join('\n');

function fixture({ clientEnv = SURF_Y } = {}) {
  const snapObj = {
    table: procs.parsePs(PS),
    sessions: [{ socket: SOCK, name: 'work-3', attached: 1, epoch: 1, created: 1, surfaceId: SURF_X, clientPids: [32],
      panes: [{ id: '%7', pid: 200, active: true }] }],
  };
  const envCalls = [];
  const psEnv = async (pids) => { envCalls.push(pids.slice()); return clientEnv ? ` 32 tmux attach -t =work-3 CMUX_SURFACE_ID=${clientEnv.toLowerCase()}` : ' 32 tmux attach -t =work-3'; };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx25-03-'));
  return { snapObj, envCalls, deps: { home, procSnapshot: async () => snapObj, psEnv } };
}

test('client env names Y, session env names X: Y gets the session name, agent and key target; X claims nothing', async () => {
  procs.resetScreenCache();
  const { snapObj, envCalls, deps } = fixture();
  assert.strictEqual(await procs.tmuxNameFor(snapObj, { id: SURF_Y, title: 'zsh' }, deps), 'work-3');
  const a = await procs.agentFor({ id: SURF_Y }, deps);
  assert.strictEqual(a && a.kind, 'claude');
  assert.strictEqual(a.pid, 201, 'agent and name come from the same session');
  assert.deepStrictEqual(await procs.tmuxKeyTargetFor(SURF_Y, deps, 'zsh'), { socket: SOCK, pane: '%7', session: 'work-3' });
  assert.strictEqual(await procs.tmuxNameFor(snapObj, { id: SURF_X, title: 'zsh' }, deps), null);
  assert.strictEqual(await procs.agentFor({ id: SURF_X }, deps), null, 'X matches agentFor');
  assert.strictEqual(await procs.tmuxKeyTargetFor(SURF_X, deps, 'zsh'), null);
  assert.deepStrictEqual(envCalls, [[32]], 'one client env read per snapshot');
});

test('client carries no surface id (cmux restart): the session env still names X (unchanged)', async () => {
  procs.resetScreenCache();
  const { snapObj, deps } = fixture({ clientEnv: null });
  assert.strictEqual(await procs.tmuxNameFor(snapObj, { id: SURF_X }, deps), 'work-3');
  assert.strictEqual((await procs.agentFor({ id: SURF_X }, deps)).pid, 201);
  assert.strictEqual(await procs.tmuxNameFor(snapObj, { id: SURF_Y }, deps), null);
});

test('a tmux pane id %N still resolves by pane (no client lookup)', async () => {
  const { snapObj, envCalls, deps } = fixture();
  assert.strictEqual(await procs.tmuxNameFor(snapObj, { id: '%7', socket: SOCK }, deps), 'work-3');
  assert.strictEqual(await procs.tmuxNameFor(snapObj, { id: '%9' }, deps), null);
  assert.deepStrictEqual(envCalls, []);
});
