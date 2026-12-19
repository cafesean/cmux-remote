'use strict';
// p57 H3: the health `panes` check, its auto re-link (tmux session env only) and the symptom trigger.
// ps / tmux / screen are injected fakes; no tmux or cmux command runs. Example values only.
const test = require('node:test');
const assert = require('node:assert/strict');

const procs = require('../sessions/procs.js');
const { createHealth } = require('../lib/health');
const { symptomOf } = require('../sessions/routes');

const SURF_A = 'AAAA0000-0000-0000-0000-000000000001';
const SURF_B = 'BBBB0000-0000-0000-0000-000000000002';
const DEAD = 'DDDD0000-0000-0000-0000-00000000000D';
const WS1 = 'EEEE0000-0000-0000-0000-00000000000E';

const PS = [
  '  500     1 /Applications/cmux.app/Contents/MacOS/cmux',
  '  510   500 /usr/bin/login -flp s /bin/zsh',
  '  511   510 -zsh',
  '  512   511 /opt/homebrew/bin/tmux -S /s/default attach -t =w1',
  '  520   500 /usr/bin/login -flp s /bin/zsh',
  '  521   520 -zsh',
  '  522   521 /opt/homebrew/bin/tmux -S /s/default attach -t =w2',
  '  530   500 /usr/bin/login -flp s /bin/zsh',
  '  531   530 -zsh',
  '  532   531 /opt/homebrew/bin/tmux -S /s/default attach -t =w3',
  '  100     1 /opt/homebrew/bin/tmux -S /s/default new -d -s w1',
  '  101   100 zsh',
  '  102   101 /Users/example/.local/bin/claude -n w1',
  '  201   100 zsh',
  '  202   201 /Users/example/.local/bin/claude -n w2',
  '  301   100 zsh',
  '  302   301 /Users/example/.local/bin/claude -n w3',
  '  401   100 zsh',
  '  402   401 /Users/example/.local/bin/claude -n free',
  '  501   100 zsh',
].join('\n');

const sess = (name, pane, pid, clientPids, env) => ({ socket: '/s/default', name, attached: clientPids.length, epoch: 1, created: 1,
  surfaceId: (env && env.surfaceId) || null, workspaceId: (env && env.workspaceId) || null, clientPids,
  panes: [{ id: pane, pid, active: true, cwd: '/w' }] });

// w1: cmux client with no surface id (cmux restart), session env names a dead pane -> unlinked, had a pane.
// w2: client env names the live SURF_B -> linked.  free: claude, detached -> a tmux-only row, not counted.
function snapOf(over) {
  return { table: procs.parsePs(PS), sessions: over || [
    sess('w1', '%1', 101, [512], { surfaceId: DEAD }),
    sess('w2', '%2', 201, [522], { surfaceId: SURF_B }),
    sess('free', '%4', 401, [], null),
  ] };
}
const psEnvOf = (envByPid) => async (pids) => pids.map((p) => `${p} PATH=/usr/bin${envByPid[p] ? ` CMUX_SURFACE_ID=${envByPid[p]}` : ''} CMUX_TAB_ID=x`).join('\n');
const LIVE = [
  { id: SURF_A, title: 'tmux -S /s/default attach -t =w1', workspace: WS1 },
  { id: SURF_B, title: 'w2', workspace: WS1 },
];

test.beforeEach(() => { procs.resetScreenCache(); procs.resetSurfaceIdCache(); });

test('unlinkedPanes: a claude session whose cmux client has no live surface link is counted, with its live pane', async () => {
  const snap = snapOf();
  const found = await procs.unlinkedPanes(LIVE, { procSnapshot: async () => snap, psEnv: psEnvOf({ 522: SURF_B }) });
  assert.deepEqual(found, [{ socket: '/s/default', name: 'w1', hadPane: true, surface: SURF_A, workspace: WS1 }]);
});

test('unlinkedPanes: the live pane found by the D264 screen match when the tab title names no attach', async () => {
  const snap = snapOf();
  const W1 = ['* Reading the example module for w1 now', '  Found the join helper in w1 file', '* Bash(npm test) for w1', '  1234 passed in w1 suite'];
  const tmuxAt = async (_s, args) => (args[0] === 'capture-pane' ? W1.join('\n') : '');
  const live = [{ id: SURF_A, title: 'zsh', workspace: WS1 }, LIVE[1]];
  const found = await procs.unlinkedPanes(live, { procSnapshot: async () => snap, psEnv: psEnvOf({ 522: SURF_B }), tmuxAt, surfaceLines: async (id) => (id === SURF_A ? W1 : []) });
  assert.equal(found.length, 1);
  assert.equal(found[0].surface, SURF_A);
});

test('unlinkedPanes: no-op when every claude session is linked (session env or client env)', async () => {
  const snap = snapOf([
    sess('w1', '%1', 101, [512], { surfaceId: SURF_A }),
    sess('w2', '%2', 201, [522], null),
    sess('free', '%4', 401, [], null),
  ]);
  const found = await procs.unlinkedPanes(LIVE, { procSnapshot: async () => snap, psEnv: psEnvOf({ 522: SURF_B }) });
  assert.deepEqual(found, []);
});

test('unlinkedPanes: a session with no CMUX_SURFACE_ID / CMUX_WORKSPACE_ID in its env never had a pane (hadPane false)', async () => {
  const snap = snapOf([sess('w3', '%3', 301, [532], null), sess('w2', '%2', 201, [522], null)]);
  const found = await procs.unlinkedPanes([{ id: SURF_A, title: 'tmux -S /s/default attach -t =w3', workspace: WS1 }, LIVE[1]],
    { procSnapshot: async () => snap, psEnv: psEnvOf({ 522: SURF_B }) });
  assert.deepEqual(found.map((f) => [f.name, f.hadPane]), [['w3', false]]);
});

test('relinkPanes: writes the live pane ids for the right session only, exact =NAME target as one argv entry', async () => {
  const calls = [];
  const logs = [];
  const tmuxAt = async (socket, args) => { calls.push({ socket, args }); return ''; };
  const n = await procs.relinkPanes([
    { socket: '/s/default', name: 'w1', hadPane: true, surface: SURF_A, workspace: WS1 },
    { socket: '/s/default', name: 'never', hadPane: false, surface: SURF_B, workspace: WS1 },   // never had a pane: left alone
    { socket: '/s/default', name: 'nolive', hadPane: true, surface: null, workspace: null },    // no live pane found: left alone
    { socket: '/s/default', name: 'nows', hadPane: true, surface: SURF_B, workspace: null },    // no workspace id: all four or none
    { socket: '/s/default', name: 'my sess', hadPane: true, surface: SURF_B, workspace: WS1 },
  ], { tmuxAt, log: (l) => logs.push(l) });
  assert.equal(n, 2);
  const four = (name, surf, ws) => ['set-environment', '-t', `=${name}`, 'CMUX_SURFACE_ID', surf, ';', 'set-environment', '-t', `=${name}`, 'CMUX_PANEL_ID', surf,
    ';', 'set-environment', '-t', `=${name}`, 'CMUX_TAB_ID', ws, ';', 'set-environment', '-t', `=${name}`, 'CMUX_WORKSPACE_ID', ws];
  assert.deepEqual(calls, [
    { socket: '/s/default', args: four('w1', SURF_A, WS1) },
    { socket: '/s/default', args: four('my sess', SURF_B, WS1) },
  ]);
  for (const c of calls) {
    assert.ok(!c.args.some((a) => /attach|send-keys|kill|new-pane|close/.test(a)), 'env writes only');
    assert.ok(!c.args.includes('w1') && !c.args.includes("'=w1'"), 'target is =NAME, unquoted argv (no shell)');
  }
  assert.equal(logs.length, 2);
  assert.match(logs[0], /^health panes relink session=w1 ok$/);
});

test('relinkPanes: a failed tmux write logs fail and counts 0', async () => {
  const logs = [];
  const n = await procs.relinkPanes([{ socket: '/s/default', name: 'w1', hadPane: true, surface: SURF_A, workspace: WS1 }],
    { tmuxAt: async () => { throw new Error('no server'); }, log: (l) => logs.push(l) });
  assert.equal(n, 0);
  assert.deepEqual(logs, ['health panes relink session=w1 fail']);
});

const baseDeps = (over) => ({ backend: 'cmux', now: () => 1000, ...over });
const panesOf = async (h) => (await h.run()).find((c) => c.id === 'panes');

test('health panes: ok when all linked or when the only unlinked session never had a pane; broken/auto when one that had a pane lost its link', async () => {
  let relinks = 0;
  const ok = await panesOf(createHealth(baseDeps({ panes: async () => ({ unlinked: [] }), relinkPanes: async () => { relinks++; return 0; } })));
  assert.deepEqual([ok.state, ok.fix], ['ok', null]);
  assert.equal(relinks, 0);
  const never = await panesOf(createHealth(baseDeps({ panes: async () => ({ unlinked: [{ socket: '/s/default', name: 'w3', hadPane: false, surface: null, workspace: null }] }) })));
  assert.equal(never.state, 'ok');
  const lost = await panesOf(createHealth(baseDeps({ panes: async () => ({ unlinked: [
    { socket: '/s/default', name: 'w1', hadPane: true, surface: null, workspace: null },
    { socket: '/s/default', name: 'w4', hadPane: true, surface: null, workspace: null }] }) })));
  assert.deepEqual([lost.state, lost.fix], ['broken', 'auto']);
  assert.match(lost.reason, /^2 Claude tmux sessions are not linked to a cmux pane$/);
  assert.doesNotMatch(lost.reason, /w1|example|\//);
  const unread = await panesOf(createHealth(baseDeps({ panes: async () => null })));
  assert.equal(unread.state, 'warn');
  const tmuxBe = await panesOf(createHealth(baseDeps({ backend: 'tmux', panes: async () => { throw new Error('not called'); } })));
  assert.equal(tmuxBe.state, 'ok');
});

test('health panes auto fix: re-links only sessions that had a pane and whose live pane was found', async () => {
  const unlinked = [
    { socket: '/s/default', name: 'w1', hadPane: true, surface: SURF_A, workspace: WS1 },
    { socket: '/s/default', name: 'w3', hadPane: false, surface: SURF_B, workspace: WS1 },
    { socket: '/s/default', name: 'w4', hadPane: true, surface: null, workspace: null },
  ];
  let got = null;
  const c = await panesOf(createHealth(baseDeps({ panes: async () => ({ unlinked }), relinkPanes: async (l) => { got = l; return l.length; } })));
  assert.deepEqual(got.map((u) => u.name), ['w1']);
  assert.equal(c.state, 'broken');
  assert.match(c.reason, /re-linked 1/);
  assert.doesNotMatch(c.reason, /w1/);
});

test('symptomOf: only every Claude row terminal is a symptom; all idle, mixed or none is not', () => {
  assert.equal(symptomOf({ claude: 3, terminal: 3 }), 'terminal');
  assert.equal(symptomOf({ claude: 3, terminal: 0, idle: 3 }), null);
  assert.equal(symptomOf({ claude: 3, terminal: 1 }), null);
  assert.equal(symptomOf({ claude: 0, terminal: 0 }), null);
  assert.equal(symptomOf(null), null);
});

test('onSymptom: runs health once, debounced by symptomDebounceMs', async () => {
  let t = 0;
  let runs = 0;
  const logs = [];
  const h = createHealth(baseDeps({ now: () => t, symptomDebounceMs: 120000, log: (l) => logs.push(l),
    panes: async () => { runs++; return { unlinked: [] }; } }));
  assert.equal(h.onSymptom('terminal'), true);
  await h.run();                              // joins the in-flight symptom run
  t = 60000;
  assert.equal(h.onSymptom('terminal'), false);   // inside the window
  t = 120000;
  assert.equal(h.onSymptom('terminal'), true);    // window passed
  await h.run();                              // joins the in-flight symptom run (single-flight)
  assert.equal(runs, 2);
  assert.deepEqual(logs, ['health symptom=terminal run', 'health symptom=terminal run']);
});

test("fix('panes') (POST /cmux/health/fix id=panes): re-links on request; ok when nothing is left; refused when no live pane is found", async () => {
  const one = [{ socket: '/s/default', name: 'w1', hadPane: true, surface: SURF_A, workspace: WS1 }];
  let got = null;
  const h = createHealth(baseDeps({ panes: async () => ({ unlinked: one }), relinkPanes: async (l) => { got = l; return l.length; } }));
  assert.deepEqual(await h.fix('panes'), { ok: true, reason: 're-linked 1' });
  assert.deepEqual(got.map((u) => u.name), ['w1']);
  const none = createHealth(baseDeps({ panes: async () => ({ unlinked: [] }), relinkPanes: async () => 0 }));
  assert.equal((await none.fix('panes')).ok, true);
  const lost = createHealth(baseDeps({ panes: async () => ({ unlinked: [{ ...one[0], surface: null }] }), relinkPanes: async () => 0 }));
  assert.deepEqual(await lost.fix('panes'), { ok: false, reason: 'no live pane found to re-link' });
  assert.equal((await createHealth(baseDeps()).fix('panes')).ok, false);
});
