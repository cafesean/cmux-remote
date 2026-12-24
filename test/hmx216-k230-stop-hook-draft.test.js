'use strict';
// HMX-216 k230 — a Stop hook that blocks a finished reply leaves the blocked draft in the transcript, then a
// meta user row "Stop hook feedback: ...", then the rewritten reply. The draft is marked `superseded` (and
// sent again by id on the live stream) so a client shows only the rewrite. Fixtures are hand-written.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readThread, tailThread } = require('../sessions/transcript-claude.js');
const { statusFor } = require('../sessions/status.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-k230-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const ts = (n) => new Date(T0 + n * 1000).toISOString();
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const file = (name, rows) => {
  const p = path.join(tmp, `${++seq}-${name}.jsonl`);
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return p;
};
const user = (n, content, extra) => ({ type: 'user', uuid: uid(n), timestamp: ts(n), message: { role: 'user', content }, ...extra });
const asst = (n, content) => ({ type: 'assistant', uuid: uid(n), timestamp: ts(n),
  message: { id: `msg_${n}`, role: 'assistant', content: Array.isArray(content) ? content : [{ type: 'text', text: content }] } });
const feedback = (n, asBlocks) => user(n, asBlocks
  ? [{ type: 'text', text: 'Stop hook feedback:\nExample guard: reply too long.' }]
  : 'Stop hook feedback:\nExample guard: reply too long.', { isMeta: true });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });

test('(a) draft -> stop hook feedback -> rewrite: the draft and its callouts are superseded, the rewrite is shown', async () => {
  const p = file('a', [
    user(1, 'example question'),
    asst(2, 'A long example draft.\n\n> [!note] Example note\n> body'),
    feedback(3),
    asst(4, 'Short example answer.'),
  ]);
  const { messages } = await readThread(p);
  const draft = messages.find((m) => m.text === 'A long example draft.');
  assert.strictEqual(draft.superseded, true);
  const callout = messages.find((m) => m.kind === 'callout');
  assert.strictEqual(callout.id, `${draft.id}:callout:0`);
  assert.strictEqual(callout.superseded, true);
  const rewrite = messages.find((m) => m.text === 'Short example answer.');
  assert.strictEqual(rewrite.superseded, undefined);
  assert.ok(JSON.parse(JSON.stringify(draft)).superseded, 'superseded is on the wire');
  assert.strictEqual(messages.filter((m) => m.kind === 'user').length, 1, 'the feedback row is not shown');
});

test('(a2) feedback as text blocks and a second block marks the newest draft only', async () => {
  const p = file('a2', [
    user(1, 'example question'),
    asst(2, 'draft one'),
    feedback(3, true),
    asst(4, 'draft two'),
    feedback(5),
    asst(6, 'final'),
  ]);
  const { messages } = await readThread(p);
  const byText = Object.fromEntries(messages.filter((m) => m.kind === 'assistant').map((m) => [m.text, !!m.superseded]));
  assert.deepStrictEqual(byText, { 'draft one': true, 'draft two': true, final: false });
});

test('(b) feedback after a tool call with no text after the last user row: nothing is marked', async () => {
  const p = file('b', [
    asst(1, 'earlier answer'),
    user(2, 'example question'),
    asst(3, [use('tu1', 'Bash', { command: 'true' })]),
    user(4, [result('tu1', 'ok')]),
    feedback(5),
    asst(6, 'answer after feedback'),
  ]);
  const { messages } = await readThread(p);
  assert.ok(messages.every((m) => !m.superseded));
});

test('(b2) feedback right after a user row does not reach an older turn', async () => {
  const p = file('b2', [asst(1, 'earlier answer'), user(2, 'example question'), feedback(3)]);
  const { messages } = await readThread(p);
  assert.ok(messages.every((m) => !m.superseded));
});

test('(c) no feedback row: output identical, no superseded key anywhere', async () => {
  const rows = [
    user(1, 'example question'),
    asst(2, 'an answer\n\n> [!tip] Example\n> body'),
    user(3, 'meta row that is not stop hook feedback', { isMeta: true }),
    asst(4, 'another answer'),
  ];
  const { messages } = await readThread(file('c', rows));
  assert.ok(messages.every((m) => !('superseded' in m)));
  assert.deepStrictEqual(messages.map((m) => m.kind), ['user', 'assistant', 'callout', 'assistant']);
});

test('tailThread sends the draft again by id with superseded: true when the rewrite lands', async () => {
  const p = file('tail', [user(1, 'example question')]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  const out = [];
  const run = (async () => { for await (const m of tailThread(p, start, { signal: ac.signal, pollMs: 30 })) { out.push(m); if (out.length >= 3) break; } })();
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(asst(2, 'example draft')) + '\n');
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(feedback(3)) + '\n');
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(asst(4, 'example rewrite')) + '\n');
  await Promise.race([run, tick(2000)]);
  ac.abort();
  assert.strictEqual(out.length, 3);
  assert.strictEqual(out[0].id, out[1].id);
  assert.strictEqual(out[0].superseded, undefined);
  assert.strictEqual(out[1].superseded, true);
  assert.strictEqual(out[2].text, 'example rewrite');
});

test('row status/preview skip a superseded draft (routes passes visible messages)', async () => {
  const p = file('status', [user(1, 'example question'), asst(2, 'example draft'), feedback(3), asst(4, 'example rewrite')]);
  const { messages } = await readThread(p);
  const visible = messages.filter((m) => !m.superseded);
  const st = statusFor({ lastMsgs: visible, events: [], unread: false });
  assert.notStrictEqual(st.preview, 'example draft');
});

// Reply-vanish 12-24 (Sean: "I just saw a message from you ... but then that message disappeared"): a Stop hook
// that blocks the end of a turn and is followed by tool calls (a wind-down gate) is not a rewrite. The reply stays.
test('(d) draft -> stop hook feedback -> tool calls -> new reply: the first reply stays shown', async () => {
  const p = file('d', [
    user(1, 'example question'),
    asst(2, 'Example first reply.\n\n> [!note] Example note\n> body'),
    feedback(3),
    asst(4, [use('tu1', 'Skill', { skill: 'example' })]),
    user(5, [result('tu1', 'ok')]),
    asst(6, 'Example second reply.'),
  ]);
  const { messages } = await readThread(p);
  assert.ok(messages.every((m) => !m.superseded));
  assert.deepStrictEqual(messages.filter((m) => m.kind === 'assistant').map((m) => m.text), ['Example first reply.', 'Example second reply.']);
});

test('(e) feedback is the last row: the reply stays shown', async () => {
  const p = file('e', [user(1, 'example question'), asst(2, 'example reply'), feedback(3)]);
  const { messages } = await readThread(p);
  assert.ok(messages.every((m) => !m.superseded));
  const st = statusFor({ lastMsgs: messages, events: [], unread: false });
  assert.strictEqual(typeof st, 'object');
});

test('(f) feedback -> text and a tool call in one record: the text is the rewrite', async () => {
  const p = file('f', [
    user(1, 'example question'),
    asst(2, 'example draft'),
    feedback(3),
    asst(4, [{ type: 'text', text: 'example rewrite' }, use('tu1', 'Bash', { command: 'true' })]),
  ]);
  const { messages } = await readThread(p);
  const byText = Object.fromEntries(messages.filter((m) => m.kind === 'assistant').map((m) => [m.text, !!m.superseded]));
  assert.deepStrictEqual(byText, { 'example draft': true, 'example rewrite': false });
});

test('(g) feedback -> a user message -> reply: nothing is marked', async () => {
  const p = file('g', [user(1, 'q1'), asst(2, 'reply one'), feedback(3), user(4, 'q2'), asst(5, 'reply two')]);
  const { messages } = await readThread(p);
  assert.ok(messages.every((m) => !m.superseded));
});

test('tailThread after a block followed by a tool call sends no superseded copy', async () => {
  const p = file('tail-d', [user(1, 'example question')]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  const out = [];
  const run = (async () => { for await (const m of tailThread(p, start, { signal: ac.signal, pollMs: 30 })) { out.push(m); if (out.length >= 3) break; } })();
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(asst(2, 'example reply')) + '\n');
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(feedback(3)) + '\n');
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(asst(4, [use('tu1', 'Skill', { skill: 'example' })])) + '\n');
  await tick(80);
  fs.appendFileSync(p, JSON.stringify(asst(5, 'example next reply')) + '\n');
  await Promise.race([run, tick(2000)]);
  ac.abort();
  assert.ok(out.every((m) => !m.superseded), 'no message is sent as superseded');
  assert.ok(out.some((m) => m.text === 'example reply'));
});
