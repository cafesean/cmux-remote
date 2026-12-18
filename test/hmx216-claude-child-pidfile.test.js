'use strict';
// HMX-216 (gray panes on a Mac): a claude process can run its session in a claude CHILD. The parent
// (found first by the breadth-first search) has no ~/.claude/sessions/<pid>.json; the child holds it.
// Measured shape: pane zsh -> claude build (no pid file) -> claude build (pid file, live transcript).
// The pane must still join the child's transcript, or it draws as a plain terminal (routes.js k171).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const procs = require('../sessions/procs.js');
const { transcriptFor } = require('../sessions/join.js');

const PS = [
  '  100     1 /opt/homebrew/bin/tmux -u -D',
  '67530   100 zsh -c bash /h/launch/lead.sh',
  '67531 67530 /Users/s/.local/share/claude/pilot/2.1.329 -n lead --model opus',
  '67829 67531 /Users/s/.local/share/claude/pilot/2.1.329 -n lead --model opus',
  '67900 67829 uv run mcp',
  '70405   100 zsh -c bash /h/launch/plain.sh',
  '70406 70405 /Users/s/.local/share/claude/pilot/2.1.329 -n plain',
  '71000   100 zsh -c bash /h/launch/nofile.sh',
  '71001 71000 /Users/s/.local/share/claude/pilot/2.1.329 -n nofile',
  '71002 71001 /Users/s/.local/share/claude/pilot/2.1.329 -n nofile',
].join('\n');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-child-'));
  const write = (pid, sessionId, cwd) => {
    fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd }));
    const dir = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), '{"entrypoint":"cli"}\n');
    return fs.realpathSync(path.join(dir, `${sessionId}.jsonl`));
  };
  const table = procs.parsePs(PS);
  const snap = async () => ({ table, sessions: [] });
  const deps = { home, procSnapshot: snap, procStartMs: async () => null };
  return { home, write, deps };
}

test('claude parent with no pid file: the claude child that holds one gives the transcript', async () => {
  const { write, deps } = fixture();
  const p = write(67829, 'sess-child', '/w/monorepo');
  const a = await procs.agentFor({ id: 'U-LEAD', pid: 67530 }, deps);
  assert.strictEqual(a.kind, 'claude');
  assert.strictEqual(a.sessionId, 'sess-child');
  assert.strictEqual(fs.realpathSync(a.transcriptPath), p);
  const j = await transcriptFor({ id: 'U-LEAD', pid: 67530 }, { home: deps.home, agentFor: (s) => procs.agentFor(s, deps),
    readEvents: async () => ({ events: [] }), cwdFor: async () => null });
  assert.deepStrictEqual(j, { kind: 'claude', path: p, sessionId: 'sess-child', via: 'process' });
});

test('unchanged: a claude with its own pid file keeps it; no pid file anywhere stays without a transcript', async () => {
  const { write, deps } = fixture();
  const p = write(70406, 'sess-plain', '/w/monorepo');
  const a = await procs.agentFor({ id: 'U-PLAIN', pid: 70405 }, deps);
  assert.strictEqual(a.pid, 70406);
  assert.strictEqual(fs.realpathSync(a.transcriptPath), p);
  const b = await procs.agentFor({ id: 'U-NOFILE', pid: 71000 }, deps);
  assert.strictEqual(b.kind, 'claude');
  assert.strictEqual(b.pid, 71001);
  assert.strictEqual(b.transcriptPath, undefined);
});
