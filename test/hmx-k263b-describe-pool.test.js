'use strict';
// hmx k263b (HMX-192 k254) — on the Mac mini a list build spent most of `describe` in untimed work: rows
// waiting on the user read their cmux screen for a choice (capped at choiceScreenTimeoutMs), and the
// describe pass ran rows in batches with Promise.all, so one slow row held its whole batch of
// listConcurrency. Rows now run in a worker pool (a slow row holds only its own slot, results stay in tab
// order) and the list-build log line times rows.choice / rows.snap / rows.marker / rows.open.
// Disk is a temp dir, events and screens are injected; ids and paths are examples.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes, LIMITS } = require('../sessions/routes.js');

const SLOW_MS = 600;
// N cmux panes, each a claude session waiting on a permission prompt; surface:0's screen read is slow.
function setup(n) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k263b-')));
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const t = Date.now() - 5000;
  const events = [];
  const tabs = [];
  for (let i = 0; i < n; i++) {
    const sid = `s${i}`;
    const f = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: 'user', uuid: `00000000-0000-4000-8000-00000000000${i}`, timestamp: new Date(t).toISOString(), message: { role: 'user', content: 'go' } }) + '\n');
    events.push({ ts: t, sessionId: sid, event: 'UserPromptSubmit', transcriptPath: f, surfaceId: `surface:${i}`, cwd: '/w' });
    events.push({ ts: t + 1000, sessionId: sid, event: 'Notification', notificationType: 'permission_prompt', transcriptPath: f, surfaceId: `surface:${i}`, cwd: '/w' });
    tabs.push({ id: `surface:${i}`, ref: `surface:${i}`, title: `t${i}`, type: 'terminal' });
  }
  const started = {};
  const lines = [];
  const t0 = { at: 0 };
  const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: (s) => lines.push(s),
    loadTree: async () => { t0.at = Date.now(); return [{ ref: 'workspace:1', title: 'W', tabs }]; },
    readEvents: async () => ({ events, more: false }),
    procSnapshot: async () => ({ table: [], sessions: [] }),
    readGrid: async (id) => {
      if (!(id in started)) started[id] = Date.now() - t0.at;
      if (id === 'surface:0') await new Promise((res) => setTimeout(res, SLOW_MS));
      return null;
    } });
  return { r, started, lines };
}
const list = (r) => new Promise((resolve) => {
  r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }, new URL('http://x/cmux/sessions'));
});

test('k263b: a slow row holds only its own slot; rows past the first batch do not wait for it, and order is kept', async () => {
  const n = LIMITS.listConcurrency + 2;
  const { r, started } = setup(n);
  const l = await list(r);
  assert.deepEqual(l.sessions.map((s) => s.surface), Array.from({ length: n }, (_, i) => `surface:${i}`), 'results stay in tab order');
  assert.ok(l.sessions.every((s) => s.status === 'needs-you'), JSON.stringify(l.sessions.map((s) => s.status)));
  for (let i = LIMITS.listConcurrency; i < n; i++) {
    const at = started[`surface:${i}`];
    assert.ok(at != null, `surface:${i} screen read`);
    assert.ok(at < SLOW_MS / 2, `surface:${i} started at ${at} ms, behind the slow surface:0 (${SLOW_MS} ms)`);
  }
});

test('k263b: the list-build log line times rows.choice, rows.snap, rows.marker and rows.open', async () => {
  const { r, lines } = setup(2);
  await list(r);
  const build = lines.filter((x) => x.startsWith('list-build '));
  assert.equal(build.length, 1, lines.join('\n'));
  const steps = build[0].match(/ steps=(\S+) /)[1].split(',').map((kv) => kv.split(':')[0]);
  for (const name of ['rows.choice', 'rows.snap', 'rows.marker', 'rows.open']) assert.ok(steps.includes(name), `${name} missing: ${build[0]}`);
});
