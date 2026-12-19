'use strict';
// HMX-216: a Mac without the radar hooks has no hook events, so every waiting Claude row read 'idle'
// (grey). Claude Code's own turn_duration record marks the end of a turn; it stands in for the Stop event.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readThread, readThreadDelta } = require('../sessions/transcript-claude');
const { statusFor, transcriptEvents } = require('../sessions/status');

const T0 = Date.parse('2026-12-19T04:50:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const user = (ms, text) => JSON.stringify({ type: 'user', uuid: `u${ms}`, timestamp: iso(ms), message: { role: 'user', content: text } });
const assistant = (ms, text) => JSON.stringify({ type: 'assistant', uuid: `a${ms}`, timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const turnEnd = (ms) => JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 5000, uuid: `t${ms}`, timestamp: iso(ms) });

function fixture(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-turn-'));
  const p = path.join(dir, 'example-session.jsonl');
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

test('readThread exposes the newest turn_duration time and adds no message for it', async () => {
  const p = fixture([user(T0, 'status'), assistant(T0 + 3000, 'All green.'), turnEnd(T0 + 3100)]);
  const th = await readThread(p, {});
  assert.strictEqual(th.turnEndTs, T0 + 3100);
  assert.deepStrictEqual(th.messages.map((m) => m.kind), ['user', 'assistant']);
  const d = await readThreadDelta(p, null, {});
  assert.strictEqual(d.thread.turnEndTs, T0 + 3100);
});

test('no hook events + an ended turn reads your-turn, not idle', async () => {
  const p = fixture([user(T0, 'status'), assistant(T0 + 3000, 'All green.'), turnEnd(T0 + 3100)]);
  const th = await readThread(p, {});
  assert.strictEqual(statusFor({ lastMsgs: th.messages, events: [], now: T0 + 60000 }).status, 'idle', 'base: no events = idle');
  const evs = transcriptEvents(th.messages, th.turnEndTs, 'example-session');
  assert.strictEqual(statusFor({ lastMsgs: th.messages, events: evs, now: T0 + 60000 }).status, 'your-turn');
});

test('no hook events + a prompt newer than the last turn end reads working', async () => {
  const p = fixture([user(T0, 'status'), assistant(T0 + 3000, 'All green.'), turnEnd(T0 + 3100), user(T0 + 9000, 'next')]);
  const th = await readThread(p, {});
  const evs = transcriptEvents(th.messages, th.turnEndTs, 'example-session');
  assert.strictEqual(statusFor({ lastMsgs: th.messages, events: evs, now: T0 + 20000 }).status, 'working');
});

test('a transcript with no turn_duration (older Claude Code) keeps the old answer', async () => {
  const p = fixture([user(T0, 'status'), assistant(T0 + 3000, 'All green.')]);
  const th = await readThread(p, {});
  assert.strictEqual(th.turnEndTs, null);
  const evs = transcriptEvents(th.messages, th.turnEndTs, 'example-session');
  assert.deepStrictEqual(evs, []);
  assert.strictEqual(statusFor({ lastMsgs: th.messages, events: evs, now: T0 + 60000 }).status, 'idle');
});
