'use strict';
// HMX-216 (owner bug 12-29): a cmux pane waiting at a shell's Password: prompt flipped between the terminal
// view and a Claude thread. A pane whose own process tree runs a shell or another non-agent program is never
// described as claude: not by an old hook event, the D279 hold, or a D264 screen match. A pane with claude in
// front keeps today's behaviour. ps/tmux/screen/events are injected fixtures.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const procs = require('../sessions/procs.js');
const { createSessionRoutes } = require('../sessions/routes.js');

const S1 = 'AAAA1111-0000-0000-0000-000000000001';
const APP = '  500     1 /Applications/cmux.app/Contents/MacOS/cmux';
const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-pw-')));

// One cmux pane (login -> shell [-> more]) under the cmux app; psEnv answers each process's env line.
function routes({ ps, env, eventAgeMs }) {
  const home = mk();
  const transcript = path.join(home, '.claude', 'projects', '-w', 'pw-sid.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: 'pw-sid', message: { role: 'user', content: 'hi' } }) + '\n');
  const state = { ps, env, events: null };
  const lines = [];
  const r = createSessionRoutes({
    machineId: 'mini', backend: 'cmux', home, listSnapshotMs: 0,
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: S1, ref: 'surface:7', title: 'pw', type: 'terminal' }] }],
    procSnapshot: async () => ({ table: procs.parsePs(state.ps), sessions: [] }),
    psEnv: async (pids) => pids.map((p) => state.env[p]).filter(Boolean).join('\n'),
    readEvents: async () => ({ events: state.events || [{ ts: Date.now() - eventAgeMs, surfaceId: S1, event: 'UserPromptSubmit', transcriptPath: transcript, sessionId: 'pw-sid' }], more: false }),
    log: (l) => lines.push(l),
  });
  const kind = () => new Promise((resolve) => {
    let code = 0;
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve(code === 200 ? JSON.parse(b).sessions[0].kind : `http_${code}`) }, new URL('http://x/cmux/sessions'));
  });
  return { kind, state, lines };
}

const SHELL_PS = [APP, '  510   500 /usr/bin/login -flp s /bin/zsh', '  511   510 -zsh', '  512   511 sudo -k true'].join('\n');
const SHELL_ENV = { 510: ` 510 /usr/bin/login -flp s /bin/zsh TERM=xterm CMUX_SURFACE_ID=${S1}` };

test('HMX-216 a cmux pane with an old non-SessionEnd hook event and a shell in front is a terminal', async () => {
  const { kind } = routes({ ps: SHELL_PS, env: SHELL_ENV, eventAgeMs: 60 * 60 * 1000 });
  assert.strictEqual(await kind(), 'terminal');
});

test('HMX-216 a cmux pane with claude in front is still claude', async () => {
  const ps = [APP, '  510   500 /usr/bin/login -flp s /bin/zsh', '  511   510 -zsh', '  512   511 /Users/s/.local/bin/claude -n w'].join('\n');
  const env = { ...SHELL_ENV, 512: ` 512 /Users/s/.local/bin/claude -n w CMUX_SURFACE_ID=${S1}` };
  const { kind } = routes({ ps, env, eventAgeMs: 1000 });
  assert.strictEqual(await kind(), 'claude');
});

test('HMX-216 a pane whose own process is not found keeps the event rule; a kind change writes one pane-kind line', async () => {
  const realNow = Date.now;
  const { kind, state, lines } = routes({ ps: SHELL_PS, env: {}, eventAgeMs: 1000 });
  try {
    assert.strictEqual(await kind(), 'claude', 'surface process unknown (no CMUX_SURFACE_ID read): unchanged');
    state.env = SHELL_ENV;
    const t = realNow() + 60 * 1000;   // past the shared ps snapshot window
    Date.now = () => t;
    assert.strictEqual(await kind(), 'terminal');
  } finally { Date.now = realNow; }
  const kl = lines.filter((l) => l.startsWith('pane-kind:'));
  assert.deepStrictEqual(kl, ['pane-kind: surface:7 claude -> terminal reason=foreground']);
});

test('HMX-216 the D279 hold does not keep claude on a pane with a shell in front', async () => {
  const realNow = Date.now;
  const { kind, state, lines } = routes({ ps: SHELL_PS, env: {}, eventAgeMs: 1000 });
  try {
    assert.strictEqual(await kind(), 'claude');
    state.events = [];         // empty probe: D279 would hold the claude kind for kindStickyMs
    state.env = SHELL_ENV;
    const t = realNow() + 60 * 1000;
    Date.now = () => t;
    assert.strictEqual(await kind(), 'terminal');
  } finally { Date.now = realNow; }
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('pane-kind:')), ['pane-kind: surface:7 claude -> terminal reason=foreground']);
});

// D264 screen path: an env-less tmux client shows w1 (claude); the password pane's screen happens to share
// w1's lines. The pane's own shell carries its CMUX_SURFACE_ID and has sudo in front: no screen match.
const W1 = ['⏺ Reading sessions/procs.js for the join', '  Found clientOwners in procs', '⏺ Bash(npm test)', '  ⎿ 1879 passed'];
function screenFixture(pwTree) {
  const PS = [
    APP,
    '  520   500 /usr/bin/login -flp s /bin/zsh', '  521   520 -zsh', '  522   521 /opt/homebrew/bin/tmux -S /s/default attach -t =w1',
    '  530   500 /usr/bin/login -flp s /bin/zsh', '  531   530 -zsh', ...pwTree,
    '  100     1 /opt/homebrew/bin/tmux -S /s/default new -d -s w1', '  101   100 zsh', '  102   101 /Users/s/.local/bin/claude -n w1',
  ].join('\n');
  const snapObj = { table: procs.parsePs(PS), sessions: [
    { socket: '/s/default', name: 'w1', attached: 1, epoch: 1, created: 1, surfaceId: null, clientPids: [522], panes: [{ id: '%1', pid: 101, active: true }] },
  ] };
  const env = {
    522: ' 522 /opt/homebrew/bin/tmux attach -t =w1 CMUX_TAB_ID=X',
    530: ` 530 /usr/bin/login -flp s /bin/zsh CMUX_SURFACE_ID=${S1}`,
  };
  return {
    home: mk(), procSnapshot: async () => snapObj,
    psEnv: async (pids) => pids.map((p) => env[p]).filter(Boolean).join('\n'),
    tmuxAt: async () => W1.join('\n'),
    surfaceLines: async () => W1,
  };
}

test('HMX-216 D264 screen match: a pane with a shell (sudo) in front is not matched to a claude tmux session', async () => {
  procs.resetScreenCache();
  const deps = screenFixture(['  532   531 sudo -k true']);
  assert.strictEqual(await procs.agentFor({ id: S1 }, deps), null);
  assert.strictEqual(await procs.tmuxNameFor(await deps.procSnapshot(), { id: S1 }, deps), null, 'no cached match: names and keys do not go to w1');
});

test('HMX-216 D264 screen match: a pane that is itself a tmux client still matches', async () => {
  procs.resetScreenCache();
  const deps = screenFixture(['  532   531 /opt/homebrew/bin/tmux -S /s/default attach -t =w1']);
  const a = await procs.agentFor({ id: S1 }, deps);
  assert.strictEqual(a && a.kind, 'claude');
  assert.strictEqual(a.pid, 102);
});
