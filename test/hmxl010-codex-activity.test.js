'use strict';
// HMXL-010: Codex row activity from a fixture rollout (record shapes Codex writes; no real rollout read).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { codexActivity, turnState, LIMITS } = require('../sessions/codex-activity');

const ev = (type) => JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type: 'event_msg', payload: { type } }) + '\n';
const noise = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }) + '\n';

async function rollout(lines, mtimeMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmxl010-'));
  const p = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(p, lines.join(''));
  fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
  const fh = await fs.promises.open(p, 'r');
  return { o: { fh, st: await fh.stat() }, dir };
}

test('task_started newest + fresh file = working, lastActivity = mtime', async () => {
  const m = 1_800_000_000_000;
  const { o, dir } = await rollout([ev('task_started'), noise, ev('task_complete'), ev('task_started'), noise], m);
  const r = await codexActivity(o, m + 1000);
  await o.fh.close(); fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(r, { lastActivity: m, status: 'working' });
});

test('task_complete newest = idle', async () => {
  const m = 1_800_000_000_000;
  const { o, dir } = await rollout([ev('task_started'), ev('task_complete')], m);
  const r = await codexActivity(o, m + 1000);
  await o.fh.close(); fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 'idle');
  assert.equal(r.lastActivity, m);
});

test('task_started but file stale beyond workingMaxMs = idle', async () => {
  const m = 1_800_000_000_000;
  const { o, dir } = await rollout([ev('task_started')], m);
  const r = await codexActivity(o, m + LIMITS.codexWorkingMaxMs + 1);
  await o.fh.close(); fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 'idle');
});

test('turn_aborted newest = idle; cut first line is skipped; empty file = idle', async () => {
  assert.equal(turnState('garbage {"type":"ev\n' + ev('task_started') + ev('turn_aborted')), 'idle');
  const m = 1_800_000_000_000;
  const { o, dir } = await rollout([], m);
  const r = await codexActivity(o, m);
  await o.fh.close(); fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(r, { lastActivity: m, status: 'idle' });
});

test('tail window: marker beyond the tail bytes is not read', async () => {
  const m = 1_800_000_000_000;
  const { o, dir } = await rollout([ev('task_started'), 'x'.repeat(200) + '\n'], m);
  const r = await codexActivity(o, m, { ...LIMITS, codexTailBytes: 100 });
  await o.fh.close(); fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 'idle');
});
