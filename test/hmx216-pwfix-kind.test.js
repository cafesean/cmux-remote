'use strict';
// HMX-216 pwfix (owner 12-29 17:50 "Typing passwords into terminal panes isn't working. Nothing gets sent"):
// the REAL shape of a cmux pane at a shell's Password: prompt. macOS hides the env of login -> -zsh from
// ps -E, so the pane's own process (CMUX_SURFACE_ID) is never found and nonAgentFront answers null. An old
// UserPromptSubmit/Stop hook event for that surface then said "claude" (60/60 samples on x, Bridge 0.6.70).
// A hook event counts only while the claude that wrote it still runs: its claudePid (hook-receiver) alive
// as claude/codex, or, for an event written before claudePid existed, a live claude's pid file holding its
// session. ps/env/events/pid files are fixtures; psEnv answers nothing, as on a real Mac.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const procs = require('../sessions/procs.js');
const { createSessionRoutes } = require('../sessions/routes.js');
const { normalizeEvent } = require('../radar/eventlog.js');
const receiver = require('../radar/hook-receiver.js');

const S1 = 'BBBB2222-0000-0000-0000-000000000002';
const APP = '  500     1 /Applications/cmux.app/Contents/MacOS/cmux';
const LIVE_CLAUDE = 40712;
const DEAD_CLAUDE = 40999;
// The pane: login -> -zsh -> sudo at Password:. Elsewhere a live claude in a tmux server (not this pane).
const PW_PS = [APP, '  510   500 /usr/bin/login -flp s /bin/zsh', '  511   510 -zsh', '  512   511 sudo -k true',
  '  100     1 /opt/homebrew/bin/tmux -S /s/default new -d -s other', '  101   100 zsh',
  `${LIVE_CLAUDE}   101 /Users/s/.local/bin/claude -n other`].join('\n');
// A pane whose claude runs straight in it (env hidden too): login -> -zsh -> claude.
const CLAUDE_PS = [APP, '  510   500 /usr/bin/login -flp s /bin/zsh', '  511   510 -zsh', `${LIVE_CLAUDE}   511 /Users/s/.local/bin/claude`].join('\n');

function routes({ ps, events, pidFiles }) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-pwfix-')));
  const transcript = path.join(home, '.claude', 'projects', '-w', 'pw-sid.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: 'pw-sid', message: { role: 'user', content: 'hi' } }) + '\n');
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  for (const [pid, sessionId] of Object.entries(pidFiles || {})) {
    fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid: Number(pid), sessionId, cwd: '/w', startedAt: Date.now() - 1000 }));
  }
  const t0 = Date.now() - 30 * 60 * 1000;
  const evs = events.map((e, i) => ({ ts: t0 + i * 5000, surfaceId: S1, transcriptPath: transcript, sessionId: 'pw-sid', ...e }));
  const lines = [];
  const r = createSessionRoutes({
    machineId: 'mini', backend: 'cmux', home, listSnapshotMs: 0,
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: S1, ref: 'surface:7', title: 'pw', type: 'terminal' }] }],
    procSnapshot: async () => ({ table: procs.parsePs(ps), sessions: [] }),
    psEnv: async () => '',   // macOS: env of login -> -zsh panes is hidden from ps -E
    readEvents: async () => ({ events: evs, more: false }),
    log: (l) => lines.push(l),
  });
  const kind = () => new Promise((resolve) => {
    let code = 0;
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve(code === 200 ? JSON.parse(b).sessions[0].kind : `http_${code}`) }, new URL('http://x/cmux/sessions'));
  });
  return { kind, lines };
}

test('HMX-216 pwfix: pane env unreadable + an old hook event whose claude pid is dead -> terminal', async () => {
  const { kind, lines } = routes({ ps: PW_PS, events: [{ event: 'UserPromptSubmit', claudePid: DEAD_CLAUDE }, { event: 'Stop', claudePid: DEAD_CLAUDE }] });
  assert.strictEqual(await kind(), 'terminal');
  assert.strictEqual(await kind(), 'terminal', 'no D279 hold turns it back');
  assert.ok(!lines.some((l) => /-> claude/.test(l)), lines.join('\n'));
});

test('HMX-216 pwfix: an old event with no claude pid (written before the field) whose session no live claude holds -> terminal', async () => {
  const { kind } = routes({ ps: PW_PS, events: [{ event: 'UserPromptSubmit' }, { event: 'Stop' }], pidFiles: { [LIVE_CLAUDE]: 'other-sid', [DEAD_CLAUDE]: 'pw-sid' } });
  assert.strictEqual(await kind(), 'terminal');
});

test('HMX-216 pwfix: a pane whose claude still runs (pid alive, env unreadable) stays claude', async () => {
  const { kind } = routes({ ps: CLAUDE_PS, events: [{ event: 'UserPromptSubmit', claudePid: LIVE_CLAUDE }, { event: 'Stop', claudePid: LIVE_CLAUDE }] });
  assert.strictEqual(await kind(), 'claude');
});

test('HMX-216 pwfix: an old-format event whose session a live claude pid file holds stays claude', async () => {
  const { kind } = routes({ ps: CLAUDE_PS, events: [{ event: 'UserPromptSubmit' }, { event: 'Stop' }], pidFiles: { [LIVE_CLAUDE]: 'pw-sid' } });
  assert.strictEqual(await kind(), 'claude');
});

test('HMX-216 pwfix: the event log keeps claudePid; the hook receiver finds the claude above it', async () => {
  const e = normalizeEvent({ session_id: 's', hook_event_name: 'Stop', claudePid: 4242 }, 1);
  assert.strictEqual(e.claudePid, 4242);
  assert.strictEqual(normalizeEvent({ session_id: 's', hook_event_name: 'Stop', claudePid: 'x' }, 1).claudePid, undefined);
  // hook-receiver (spawns nothing): its parent is the claude when Claude Code's pid file names that pid.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-pwfix-hr-')));
  const acct = path.join(home, 'acct');
  for (const [dir, pid] of [[path.join(home, '.claude'), 800], [acct, 801]]) {
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 's' }));
  }
  assert.strictEqual(receiver.claudePidOf(800, { home, env: {} }), 800);
  assert.strictEqual(receiver.claudePidOf(801, { home, env: { CLAUDE_CONFIG_DIR: acct } }), 801, 'a cswap account dir');
  assert.strictEqual(receiver.claudePidOf(900, { home, env: {} }), null, 'a shell or no pid file: none recorded');
});
