'use strict';
// HMX25-01 — a cmux surface whose foreground is a `tmux attach` client of a session another surface
// created maps to that session (its claude), and a raw attach command is never a row title.
// ps/tmux/fs are injected fixtures; example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const procs = require('../sessions/procs.js');
const { pickTitle, tmuxAttachTarget } = require('../sessions/titles.js');

const SOCK = '/tmp/example/tmux-501/default';
const SURF_A = 'AAAAAAAA-0000-4000-8000-000000000001';   // created the session (session env names it)
const SURF_B = 'BBBBBBBB-0000-4000-8000-000000000002';   // second window: `tmux attach` in its shell
const ATTACH_B = `tmux -S ${SOCK} attach -t '=work-1'`;
const PS = [
  '   10     1 /Applications/cmux.app/Contents/MacOS/cmux',
  '   20    10 /usr/bin/login -flp user /bin/zsh',
  '   21    20 -zsh',
  '   22    21 tmux -S /tmp/example/tmux-501/default new -s work-1',
  '   30    10 /usr/bin/login -flp user /bin/zsh',
  '   31    30 -zsh',
  `   32    31 ${ATTACH_B}`,
  '  100     1 tmux -S /tmp/example/tmux-501/default new -s work-1',
  '  200   100 -zsh',
  '  201   200 /Users/example/.local/bin/claude -n work-1',
].join('\n');
const PANES = [['work-1', '%5', '200', '1', '1', '2', '1793000000', '/w', '1793000100']].map((r) => r.join('|^|')).join('\n');

function fixture({ clients = ['22|^|work-1', '32|^|work-1'], env = SURF_A } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx25-01-'));
  const tmuxAt = async (sock, args) => {
    if (sock !== SOCK) throw new Error('no server');
    if (args[0] === 'list-panes') return PANES + '\n';
    if (args[0] === 'list-clients') return clients.join('\n') + '\n';
    if (args[0] === 'show-environment') return env ? `CMUX_SURFACE_ID=${env}\n` : '-CMUX_SURFACE_ID\n';
    throw new Error('unexpected ' + args[0]);
  };
  // Client env: A's client carries A's id; B's attach client carries none (the case that listed B as a terminal).
  const psEnv = async (pids) => pids.map((p) => (p === 22 ? `22 tmux new CMUX_SURFACE_ID=${SURF_A}` : `${p} tmux attach`)).join('\n');
  let snapP = null;
  const procSnapshot = () => (snapP = snapP || procs.snapshot({ psAll: async () => PS, tmuxAt, tmuxSockets: [SOCK] }));
  return { home, d: { home, procSnapshot, psEnv } };
}

test('surface B (tmux attach client of a session whose env names A) maps to that session and its claude pid', async () => {
  const { d } = fixture();
  const b = await procs.agentFor({ id: SURF_B, title: ATTACH_B }, d);
  assert.strictEqual(b && b.kind, 'claude');
  assert.strictEqual(b.pid, 201);
  const a = await procs.agentFor({ id: SURF_A, title: 'work-1' }, d);
  assert.strictEqual(a && a.pid, 201, 'session env stays the first rule for A');
  const snap = await d.procSnapshot();
  assert.strictEqual(await procs.tmuxNameFor(snap, { id: SURF_B, title: ATTACH_B }, d), 'work-1');
  const key = await procs.tmuxKeyTargetFor(SURF_B, { procSnapshot: d.procSnapshot }, ATTACH_B);
  assert.deepStrictEqual(key, { socket: SOCK, pane: '%5', session: 'work-1' });
});

test('no attach title, other socket, or no client under the cmux app: B maps to nothing (as before)', async () => {
  const { d } = fixture();
  assert.strictEqual(await procs.agentFor({ id: SURF_B, title: 'zsh' }, d), null);
  assert.strictEqual(await procs.agentFor({ id: SURF_B, title: "tmux -S /tmp/other/default attach -t '=work-1'" }, d), null);
  assert.strictEqual(await procs.agentFor({ id: SURF_B, title: "tmux -L other attach -t '=work-1'" }, d), null);
  assert.strictEqual(await procs.agentFor({ id: SURF_B, title: "tmux attach -t '=work-2'" }, d), null);
  const detached = fixture({ clients: [] });
  assert.strictEqual(await procs.agentFor({ id: SURF_B, title: ATTACH_B }, detached.d), null);
});

test('tmuxAttachTarget parses -S/-L, quotes, = and :window.pane; anything else is null', () => {
  assert.deepStrictEqual(tmuxAttachTarget("tmux -S /tmp/x/default attach -t '=work-1'"), { name: 'work-1', socket: '/tmp/x/default' });
  assert.deepStrictEqual(tmuxAttachTarget('/opt/homebrew/bin/tmux -L lab attach-session -t "=w 3:1.0"'), { name: 'w 3', label: 'lab' });
  assert.deepStrictEqual(tmuxAttachTarget('tmux a -t work-2'), { name: 'work-2' });
  for (const t of ['tmux attach', 'tmux new -s x', 'vim x', '', null, 'tmuxx attach -t y']) assert.strictEqual(tmuxAttachTarget(t), null, String(t));
});

test('a terminal row whose tab title is a tmux attach command is titled with the target name', () => {
  const tab = "tmux -S /tmp/x/default attach -t '=work-1'";
  assert.strictEqual(pickTitle({ tabTitle: tab, preferTab: true, workspaceTitle: tab, surfaceRef: 'surface:9' }), 'work-1');
  assert.strictEqual(pickTitle({ tabTitle: tab, preferTab: true, workspaceTitle: 'WS', surfaceRef: 'surface:9' }), 'work-1');
  assert.strictEqual(pickTitle({ tabTitle: 'zsh', preferTab: true, workspaceTitle: tab, surfaceRef: 'surface:9' }), 'work-1');
  assert.strictEqual(pickTitle({ tabTitle: tab, tmuxName: 'named', preferTab: true }), 'named', 'a known tmux name still wins');
  assert.strictEqual(pickTitle({ tabTitle: tab, customTitle: 'Custom', preferTab: false }), 'Custom');
});

test('routes: a KEY for surface B goes to the session pane (tmux send-keys, D140), same target as A', async () => {
  const { createSessionRoutes } = require('../sessions/routes.js');
  const { home, d } = fixture();
  const snap = await d.procSnapshot();
  const r = createSessionRoutes({ machineId: 'mini', backend: 'cmux', home, listSnapshotMs: 0,
    loadTree: async () => [
      { ref: 'workspace:1', title: 'WS', tabs: [{ id: SURF_A, ref: 'surface:1', title: 'work-1', type: 'terminal' }] },
      { ref: 'workspace:2', title: ATTACH_B, tabs: [{ id: SURF_B, ref: 'surface:2', title: ATTACH_B, type: 'terminal' }] }],
    readEvents: async () => ({ events: [], more: false }), procSnapshot: async () => snap });
  const want = { socket: SOCK, pane: '%5', session: 'work-1' };
  assert.deepStrictEqual(await r.tmuxKeyTarget(SURF_B), want);
  assert.deepStrictEqual(await r.tmuxKeyTarget(SURF_A), want);
  assert.strictEqual(await r.tmuxKeyTarget('CCCCCCCC-0000-4000-8000-000000000003'), null, 'an unknown surface has no tmux target');
});
