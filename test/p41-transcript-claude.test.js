'use strict';
// p41 A2 — Claude transcript -> chat-thread messages. Transcripts are generated in a temp dir; the real
// ones are private and are never copied in.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readThread, tailThread, readAttachment, BadCursorError } = require('../sessions/transcript-claude.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p41-a2-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
const T0 = Date.parse('2026-11-04T10:00:00.000Z');
const ts = (n) => new Date(T0 + n * 1000).toISOString();
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const file = (name, rows) => {
  const p = path.join(tmp, `${++seq}-${name}.jsonl`);
  fs.writeFileSync(p, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  return p;
};
const user = (n, content, extra) => ({ type: 'user', uuid: uid(n), timestamp: ts(n), message: { role: 'user', content }, ...extra });
const asst = (n, content, id) => ({ type: 'assistant', uuid: uid(n), timestamp: ts(n),
  message: { id: id || `msg_${n}`, role: 'assistant', content: Array.isArray(content) ? content : [{ type: 'text', text: content }] } });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, isError) => ({ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });

test('pairs tool_use and tool_result', async () => {
  const p = file('pair', [
    user(1, 'go'),
    asst(2, [use('tu1', 'Read', { file_path: '/a/b/c.js' })]),
    user(3, [result('tu1', 'one\ntwo\nthree')]),
    asst(4, [use('tu2', 'Bash', { command: 'false', description: 'fail' })]),
    user(5, [result('tu2', 'boom', true)]),
    asst(6, [use('tu3', 'Bash', { command: 'sleep 9' })]),
  ]);
  const { messages } = await readThread(p);
  const items = messages.find((m) => m.kind === 'tools').items;
  assert.deepStrictEqual(items[0], { id: 'tu1', name: 'Read', target: '/a/b/c.js', status: 'ok', lines: 3, output: 'one\ntwo\nthree' });
  assert.strictEqual(items[1].status, 'error');
  assert.strictEqual(items[1].target, 'false');
  assert.strictEqual(items[2].status, 'running');
  assert.strictEqual(items[2].output, undefined);
});

test('tool output is cut to 2000 chars and array results are joined', async () => {
  const p = file('cut', [
    asst(1, [use('t', 'Bash', { command: 'x' })]),
    user(2, [result('t', [{ type: 'text', text: 'a'.repeat(3000) }, { type: 'text', text: 'b' }])]),
  ]);
  const { messages } = await readThread(p);
  assert.strictEqual(messages[0].items[0].output.length, 2000);
});

test('groups consecutive tools into one message, a text message splits them', async () => {
  const p = file('group', [
    asst(1, [use('a', 'Read', { file_path: 'x' })], 'm1'),
    asst(2, [use('b', 'Grep', { pattern: 'foo', path: 'src/' })], 'm1'),
    user(3, [result('a', 'x'), result('b', 'y')]),
    asst(4, 'between'),
    asst(5, [use('c', 'Read', { file_path: 'z' })]),
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => m.kind), ['tools', 'assistant', 'tools']);
  assert.deepStrictEqual(messages[0].items.map((i) => i.id), ['a', 'b']);
  assert.strictEqual(messages[0].items[1].target, 'foo src/');
  assert.strictEqual(messages[2].items.length, 1);
});

test('thinking rows and tool_result rows do not split a group', async () => {
  const p = file('thinking', [
    asst(1, [use('a', 'Read', { file_path: 'x' })], 'm1'),
    user(2, [result('a', 'x')]),
    asst(3, [{ type: 'thinking', thinking: 'hmm' }], 'm2'),
    asst(4, [use('b', 'Read', { file_path: 'y' })], 'm2'),
  ]);
  const { messages } = await readThread(p);
  assert.strictEqual(messages.length, 1);
  assert.strictEqual(messages[0].items.length, 2);
});

test('skips meta and system-tag user rows', async () => {
  const p = file('skip', [
    user(1, 'meta text', { isMeta: true }),
    user(2, '<command-name>/clear</command-name>'),
    user(3, [{ type: 'text', text: 'Base directory for this skill: /x' }]),
    user(4, [{ type: 'text', text: '<system-reminder>x</system-reminder>' }]),
    user(5, 'side', { isSidechain: true }),
    user(6, '  hello there  '),
    asst(7, '   '),
    asst(8, 'hi'),
  ]);
  const { messages } = await readThread(p);
  // HMX k19: a local slash command row now shows as typed (hmx-local-command-rows.test.js); other tag rows stay hidden.
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.text]), [['user', '/clear'], ['user', 'hello there'], ['assistant', 'hi']]);
  assert.strictEqual(messages[1].ts, T0 + 6000);
});

test('title from last custom-title', async () => {
  const p = file('title', [
    { type: 'custom-title', customTitle: 'first' }, user(1, 'a'),
    { type: 'custom-title', customTitle: 'second' }, asst(2, 'b'),
  ]);
  assert.strictEqual((await readThread(p)).title, 'second');
});

test('D130: color from last agent-color record; unknown name -> none; omitted from JSON', async () => {
  const one = file('color1', [{ type: 'agent-color', agentColor: 'yellow', sessionId: 's' }, user(1, 'a')]);
  const t1 = await readThread(one);
  assert.strictEqual(t1.color, 'yellow');
  assert.ok(!('color' in JSON.parse(JSON.stringify(t1))));
  const later = file('color2', [
    { type: 'agent-color', agentColor: 'yellow' }, user(1, 'a'),
    { type: 'agent-color', agentColor: 'blue' }, asst(2, 'b'),
  ]);
  assert.strictEqual((await readThread(later)).color, 'blue');
  const unknown = file('color3', [{ type: 'agent-color', agentColor: 'blue' }, user(1, 'a'), { type: 'agent-color', agentColor: 'chartreuse' }]);
  assert.strictEqual((await readThread(unknown)).color, null);
  assert.strictEqual((await readThread(file('color4', [user(1, 'a')]))).color, null);
});

test('AskUserQuestion becomes question with options', async () => {
  const p = file('ask', [asst(1, [use('q', 'AskUserQuestion', { questions: [
    { header: 'Cursor', question: 'How to page?', multiSelect: true,
      options: [{ label: 'Id', description: 'oldest id' }, { label: 'Offset', description: 'file offset' }] },
  ] })])]);
  const { messages } = await readThread(p);
  assert.strictEqual(messages.length, 1);
  assert.strictEqual(messages[0].kind, 'question');
  assert.deepStrictEqual(messages[0].question, { header: 'Cursor', text: 'How to page?', multi: true,
    options: [{ label: 'Id', description: 'oldest id' }, { label: 'Offset', description: 'file offset' }] });
});

test('TodoWrite becomes todo', async () => {
  const p = file('todo', [asst(1, [use('t', 'TodoWrite', { todos: [
    { content: 'one', status: 'completed', activeForm: 'Doing one' },
    { content: 'two', status: 'in_progress', activeForm: 'Doing two' },
  ] })])]);
  const { messages } = await readThread(p);
  assert.strictEqual(messages[0].kind, 'todo');
  assert.deepStrictEqual(messages[0].todos, [{ text: 'one', done: true }, { text: 'two', done: false }]);
});

const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const img = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } });

test('image becomes attachment with a numbered url, and the bytes can be read back', async () => {
  const p = file('img', [
    user(1, [{ type: 'text', text: 'first' }, img()]),
    asst(2, 'ok'),
    user(3, [img(), { type: 'text', text: 'second' }]),
  ]);
  const { messages } = await readThread(p, { sessionId: 'mini:surface:12' });
  const atts = messages.filter((m) => m.kind === 'attachment');
  assert.deepStrictEqual(atts.map((m) => m.attachment.url),
    ['/api/sessions/mini%3Asurface%3A12/attachment/0', '/api/sessions/mini%3Asurface%3A12/attachment/1']);
  assert.strictEqual(atts[0].attachment.mime, 'image/png');
  assert.match(atts[0].attachment.name, /\.png$/);
  const a1 = await readAttachment(p, 1);
  assert.strictEqual(a1.mime, 'image/png');
  assert.ok(a1.data.equals(PNG));
  assert.strictEqual(await readAttachment(p, 2), null);
});

test('attachment numbers stay global when the page starts after earlier images', async () => {
  const rows = [user(1, [img()])];
  for (let i = 2; i < 10; i++) rows.push(asst(i, `m${i}`));
  rows.push(user(20, [img()]));
  const p = file('imgpage', rows);
  const { messages } = await readThread(p, { sessionId: 's', limit: 3 });
  assert.strictEqual(messages.length, 3);
  assert.strictEqual(messages.find((m) => m.kind === 'attachment').attachment.url, '/api/sessions/s/attachment/1');
});

test('malformed trailing line is skipped', async () => {
  const p = file('torn', [user(1, 'a'), asst(2, 'b'), '{"type":"assistant","uuid":"x","message":{"cont']);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => m.text), ['a', 'b']);
});

test('message ids are stable across reads and distinct', async () => {
  const p = file('ids', [user(1, [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), asst(2, 'c')]);
  const a = await readThread(p);
  const b = await readThread(p);
  assert.deepStrictEqual(a.messages.map((m) => m.id), b.messages.map((m) => m.id));
  assert.strictEqual(new Set(a.messages.map((m) => m.id)).size, 3);
});

const BANNER = ['████████████████', '██  NEEDS YOU', '██  1. Pick the tunnel', '██  2. Approve the push', '████████████████'];

test('banner rows become a needs-you callout (bannerPreset)', async () => {
  const p = file('banner', [asst(1, ['Intro line', ...BANNER, 'After'].join('\n'))]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => m.kind), ['assistant', 'callout']);
  assert.strictEqual(messages[0].text, 'Intro line\nAfter');
  assert.deepStrictEqual(messages[1].callout, { type: 'needs-you', title: 'Needs you', body: 'Pick the tunnel\nApprove the push', options: [] });
});

test('bannerPreset false leaves the text unchanged', async () => {
  const text = ['Intro', ...BANNER].join('\n');
  const p = file('nobanner', [asst(1, text)]);
  const { messages } = await readThread(p, { bannerPreset: false });
  assert.deepStrictEqual(messages.map((m) => m.kind), ['assistant']);
  assert.strictEqual(messages[0].text, text);
});

test('A2 thread with banner still yields needs-you callout', async () => {
  const p = file('banner2', [asst(1, ['Intro', ...BANNER, '', '> [!done] Shipped', '> options: Ok | Redo'].join('\n'))]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => m.kind), ['assistant', 'callout', 'callout']);
  assert.strictEqual(messages[1].callout.type, 'needs-you');
  assert.deepStrictEqual(messages[2].callout, { type: 'done', title: 'Shipped', body: '', options: ['Ok', 'Redo'] });
  assert.strictEqual(new Set(messages.map((m) => m.id)).size, 3);
});

test('a banner with no numbered asks is not a callout', async () => {
  const p = file('bar', [asst(1, ['x', '████', 'y'].join('\n'))]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => m.kind), ['assistant']);
});

test('pages with a cursor: oldest message id, null at the start', async () => {
  const rows = [];
  for (let i = 1; i <= 10; i++) rows.push(i % 2 ? user(i, `u${i}`) : asst(i, `a${i}`));
  const p = file('pages', rows);
  const p1 = await readThread(p, { limit: 4 });
  assert.deepStrictEqual(p1.messages.map((m) => m.text), ['u7', 'a8', 'u9', 'a10']);
  assert.strictEqual(typeof p1.cursor, 'string');
  assert.notStrictEqual(p1.cursor, p1.messages[0].id);
  const p2 = await readThread(p, { limit: 4, before: p1.cursor });
  assert.deepStrictEqual(p2.messages.map((m) => m.text), ['u3', 'a4', 'u5', 'a6']);
  const p3 = await readThread(p, { limit: 4, before: p2.cursor });
  assert.deepStrictEqual(p3.messages.map((m) => m.text), ['u1', 'a2']);
  assert.strictEqual(p3.cursor, null);
  const all = await readThread(p, { limit: 80 });
  assert.strictEqual(all.messages.length, 10);
  assert.strictEqual(all.cursor, null);
});

test('paging through a small chunk size never splits or repeats a tools group', async () => {
  const rows = [];
  let n = 0;
  for (let i = 0; i < 12; i++) {
    rows.push(user(++n, `q${i}`));
    rows.push(asst(++n, [use(`t${i}a`, 'Read', { file_path: 'f' + 'x'.repeat(200) })], `m${i}`));
    rows.push(asst(++n, [use(`t${i}b`, 'Read', { file_path: 'g' + 'x'.repeat(200) })], `m${i}`));
    rows.push(user(++n, [result(`t${i}a`, 'o'), result(`t${i}b`, 'o')]));
    rows.push(asst(++n, `a${i}`));
  }
  const p = file('bigpages', rows);
  const full = await readThread(p, { limit: 500 });
  const seen = [];
  let before;
  for (let guard = 0; guard < 50; guard++) {
    const page = await readThread(p, { limit: 5, before, chunkSize: 512 });
    seen.unshift(...page.messages);
    if (!page.cursor) break;
    before = page.cursor;
  }
  assert.deepStrictEqual(seen.map((m) => m.id), full.messages.map((m) => m.id));
  assert.deepStrictEqual(seen, full.messages);
  assert.ok(seen.filter((m) => m.kind === 'tools').every((m) => m.items.length === 2 && m.items.every((i) => i.status === 'ok')));
});

test('older page keeps sibling blocks of the cursor record', async () => {
  const p = file('siblings', [
    asst(1, 'q1'),
    asst(2, 'q2'),
    user(3, [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }, { type: 'text', text: 'C' }]),
    asst(4, ['text', ...BANNER].join('\n')),
  ]);
  const p1 = await readThread(p, { limit: 2 });
  assert.deepStrictEqual(p1.messages.map((m) => m.kind), ['assistant', 'callout']);
  const p2 = await readThread(p, { limit: 2, before: p1.cursor });
  assert.deepStrictEqual(p2.messages.map((m) => m.text), ['B', 'C']);
  const p3 = await readThread(p, { limit: 2, before: p2.cursor });
  assert.deepStrictEqual(p3.messages.map((m) => m.text), ['q2', 'A']);
  const p4 = await readThread(p, { limit: 2, before: p3.cursor });
  assert.deepStrictEqual(p4.messages.map((m) => m.text), ['q1']);
  assert.strictEqual(p4.cursor, null);
});

test('bogus cursor -> bad_cursor', async () => {
  const p = file('badcursor', [user(1, 'a'), asst(2, 'b')]);
  const ok = Buffer.from(`${uid(2)}:0|${0}`).toString('base64url');
  for (const before of ['nope:0', '', '%%%', 'bm9wZQ', Buffer.from('x|abc').toString('base64url'),
    Buffer.from(`${uid(1)}:0|999999`).toString('base64url'),   // past the end
    Buffer.from(`${uid(1)}:0|5`).toString('base64url'),        // not at a line start
    Buffer.from(`${uid(2)}:0|0`).toString('base64url'),        // line start, other record
    ok]) {
    await assert.rejects(readThread(p, { before }), (e) => e instanceof BadCursorError && e.code === 'bad_cursor' && e.status === 400, JSON.stringify(before));
  }
});

test('empty and missing files', async () => {
  const e = path.join(tmp, 'empty.jsonl');
  fs.writeFileSync(e, '');
  assert.deepStrictEqual(await readThread(e), { title: '', messages: [], cursor: null });
  await assert.rejects(readThread(path.join(tmp, 'nope.jsonl')), { code: 'ENOENT' });
});

test('pages backwards with cursor and never reads whole file (60 MB, bytes read < 2 MB; cold cursor < 2 MB)', async () => {
  const p = path.join(tmp, 'big.jsonl');
  const fd = fs.openSync(p, 'w');
  const filler = 'x'.repeat(2000);
  fs.writeSync(fd, JSON.stringify({ type: 'custom-title', customTitle: 'Big one' }) + '\n');
  fs.writeSync(fd, JSON.stringify({ type: 'agent-color', agentColor: 'purple' }) + '\n');
  let size = 0;
  let n = 0;
  while (size < 60 * 1024 * 1024) {
    const rows = [];
    for (let i = 0; i < 200; i++) {
      n++;
      rows.push(JSON.stringify(n % 2 ? user(n, `question ${n} ${filler}`) : asst(n, `answer ${n} ${filler}`)));
    }
    const chunk = rows.join('\n') + '\n';
    fs.writeSync(fd, chunk);
    size += chunk.length;
  }
  fs.closeSync(fd);
  assert.ok(fs.statSync(p).size >= 60 * 1024 * 1024);

  let bytes = 0;
  const counting = { open: async (...a) => {
    const h = await fs.promises.open(...a);
    const read = h.read.bind(h);
    h.read = async (...r) => { const out = await read(...r); bytes += out.bytesRead; return out; };
    return h;
  } };
  const page = await readThread(p, { fs: counting });
  assert.strictEqual(page.messages.length, 80);
  assert.strictEqual(page.title, 'Big one');
  assert.strictEqual(page.color, 'purple');   // D130: head-chunk fallback
  assert.ok(page.cursor);
  assert.ok(bytes < 2 * 1024 * 1024, `read ${bytes} bytes`);
  assert.match(page.messages[79].text, new RegExp(`^(question|answer) ${n} `));

  bytes = 0;
  const older = await readThread(p, { fs: counting, before: page.cursor });
  assert.strictEqual(older.messages.length, 80);
  assert.ok(bytes < 2 * 1024 * 1024, `read ${bytes} bytes for the second page`);
  assert.match(older.messages[79].text, new RegExp(`^(question|answer) ${n - 80} `));
  assert.ok(older.cursor);

  // A cold cursor (a fresh process, a bogus or evicted one) is just as cheap: it names its own offset.
  bytes = 0;
  const bogus = await readThread(p, { fs: counting, before: Buffer.from('nope:0|12345678').toString('base64url') }).catch((e) => e);
  assert.ok(bogus instanceof BadCursorError);
  assert.ok(bytes < 2 * 1024 * 1024, `read ${bytes} bytes for a bogus cursor`);
  bytes = 0;
  const cold = await readThread(p, { fs: counting, before: older.cursor });
  assert.strictEqual(cold.messages.length, 80);
  assert.ok(bytes < 2 * 1024 * 1024, `read ${bytes} bytes for a cold cursor`);
});

const nextTick = (ms) => new Promise((r) => setTimeout(r, ms));
function take(it, n, ms = 4000) {
  const out = [];
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('tail timeout')), ms); });
  const run = (async () => {
    for await (const m of it) { out.push(m); if (out.length >= n) break; }
    return out;
  })();
  return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}

test('tailThread yields new messages as the file grows, running tool becomes ok under the same id', async () => {
  const p = file('tail', [user(1, 'before')]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  const it = tailThread(p, start, { signal: ac.signal, pollMs: 50 });
  const got = take(it, 3);
  await nextTick(100);
  fs.appendFileSync(p, JSON.stringify(asst(2, [use('tu', 'Bash', { command: 'ls' })])) + '\n');
  await nextTick(100);
  fs.appendFileSync(p, JSON.stringify(user(3, [result('tu', 'a\nb')])) + '\n');
  await nextTick(100);
  // a half-written line is not consumed until it is finished
  const line = JSON.stringify(asst(4, 'done'));
  fs.appendFileSync(p, line.slice(0, 20));
  await nextTick(150);
  fs.appendFileSync(p, line.slice(20) + '\n');
  const msgs = await got;
  ac.abort();
  assert.deepStrictEqual(msgs.map((m) => m.kind), ['tools', 'tools', 'assistant']);
  assert.strictEqual(msgs[0].id, msgs[1].id);
  assert.strictEqual(msgs[0].items[0].status, 'running');
  assert.strictEqual(msgs[1].items[0].status, 'ok');
  assert.strictEqual(msgs[1].items[0].lines, 2);
  assert.strictEqual(msgs[2].text, 'done');
});

test('tailThread pairs a result with a tool_use that is before fromOffset', async () => {
  const p = file('tailwarm', [asst(1, [use('tu', 'Bash', { command: 'ls' })])]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  const got = take(tailThread(p, start, { signal: ac.signal, pollMs: 50 }), 1);
  await nextTick(100);
  fs.appendFileSync(p, JSON.stringify(user(2, [result('tu', 'x')])) + '\n');
  const [m] = await got;
  ac.abort();
  assert.strictEqual(m.items[0].status, 'ok');
});

test('tailThread resets on truncation and says so', async () => {
  const p = file('tailreset', [user(1, 'old one'), user(2, 'old two')]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  let resets = 0;
  const got = take(tailThread(p, start, { signal: ac.signal, pollMs: 50, onReset: () => { resets++; } }), 1);
  await nextTick(100);
  fs.writeFileSync(p, JSON.stringify(user(9, 'fresh')) + '\n');
  const [m] = await got;
  ac.abort();
  assert.strictEqual(resets, 1);
  assert.strictEqual(m.text, 'fresh');
});

test('tailThread stops when the signal aborts', async () => {
  const p = file('tailabort', [user(1, 'a')]);
  const ac = new AbortController();
  const it = tailThread(p, fs.statSync(p).size, { signal: ac.signal, pollMs: 50 });
  const done = (async () => { for await (const _ of it) { /* none expected */ } return 'ended'; })();
  await nextTick(100);
  ac.abort();
  assert.strictEqual(await done, 'ended');
});

// D55: a message typed while a turn runs is written as an `attachment` record (queued_command), not a
// user row. Shape from a real transcript; the text here is synthetic.
const queued = (n, prompt, origin = { kind: 'human' }, extra) => ({ type: 'attachment', uuid: uid(n), timestamp: ts(n),
  parentUuid: uid(n - 1), isSidechain: false,
  attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin, humanTurn: origin.kind === 'human' || undefined, timestamp: ts(n) },
  ...extra });
const qop = (n, operation, content, reason) => ({ type: 'queue-operation', operation, timestamp: ts(n), sessionId: 's',
  ...(content != null ? { content } : {}), ...(reason ? { reason } : {}) });

test('D55 a mid-turn (queued) human message is a user message at its place; queue-operation rows are not', async () => {
  const p = file('d55-queued', [
    user(1, 'start the job'),
    asst(2, [use('tu1', 'Bash', { command: 'sleep 9' })]),
    qop(3, 'enqueue', 'also check the logs'),
    qop(4, 'remove', 'also check the logs', 'absorbed_mid_turn'),
    queued(5, 'also check the logs'),
    user(6, [result('tu1', 'ok')]),
    asst(7, 'checked the logs too'),
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.text]), [
    ['user', 'start the job'], ['tools', undefined], ['user', 'also check the logs'], ['assistant', 'checked the logs too'],
  ]);
  const q = messages[2];
  assert.strictEqual(q.id, `${uid(5)}:0`);
  assert.strictEqual(q.ts, Date.parse(ts(5)));
});

test('D55 queued rows that are not from the human are not user messages (peer is D60 `peer`; task-notification, meta, sidechain hidden)', async () => {
  const p = file('d55-skip', [
    user(1, 'hi'),
    queued(2, '<cross-session-message from="x">peer</cross-session-message>', { kind: 'peer' }, { attachment: { type: 'queued_command', prompt: 'peer text', commandMode: 'prompt', origin: { kind: 'peer' }, isMeta: true } }),
    queued(3, '<task-notification>done</task-notification>', { kind: 'task-notification' }),
    { ...queued(4, 'note'), attachment: { type: 'queued_command', prompt: 'meta note', commandMode: 'prompt', origin: { kind: 'human' }, isMeta: true } },
    { ...queued(5, 'side'), isSidechain: true },
    { type: 'attachment', uuid: uid(6), timestamp: ts(6), attachment: { type: 'hook_success', content: 'x' } },
    queued(7, '<system-reminder>x</system-reminder>'),
    queued(8, '   '),
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.text]), [['user', 'hi'], ['peer', 'peer text']]);
});

test('D55 a queued message later written again as a user row is shown once', async () => {
  const p = file('d55-dedupe', [
    user(1, 'go'),
    queued(2, 'and then deploy'),
    user(3, 'and then deploy'),
    asst(4, 'deploying'),
    user(5, 'and then deploy'),   // typed again after a reply: a new message, kept
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.text]), [
    ['user', 'go'], ['user', 'and then deploy'], ['assistant', 'deploying'], ['user', 'and then deploy'],
  ]);
});

test('D55 queued prompt with a pasted-image placeholder keeps its text', async () => {
  const p = file('d55-img', [queued(1, '￼ look at this')]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => m.text), ['look at this']);
});

test('D55 tailThread streams a queued message as it is written', async () => {
  const p = file('d55-tail', [user(1, 'before')]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  const it = tailThread(p, start, { signal: ac.signal, pollMs: 50 });
  const got = take(it, 2);
  await nextTick(100);
  fs.appendFileSync(p, [qop(2, 'enqueue', 'mid turn note'), qop(3, 'remove', 'mid turn note', 'absorbed_mid_turn'), queued(4, 'mid turn note'), asst(5, 'noted')].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const msgs = await got;
  ac.abort();
  assert.deepStrictEqual(msgs.map((m) => [m.kind, m.text]), [['user', 'mid turn note'], ['assistant', 'noted']]);
});

test('D55 a cursor can point at a queued message', async () => {
  const rows = [];
  for (let i = 1; i <= 6; i++) rows.push(i % 2 ? queued(i, `q${i}`) : asst(i, `a${i}`));
  const p = file('d55-cursor', rows);
  const first = await readThread(p, { limit: 2 });
  assert.deepStrictEqual(first.messages.map((m) => m.text), ['q5', 'a6']);
  const older = await readThread(p, { limit: 10, before: first.cursor });
  assert.deepStrictEqual(older.messages.map((m) => m.text), ['q1', 'a2', 'q3', 'a4']);
});

// D60: a message from another Claude session. Two shapes from a real transcript (names and text here are
// synthetic): a meta user row when it arrives between turns, a queued_command attachment mid-turn.
const peerWrap = (name, body) => `<cross-session-message from="uds:/tmp/socks/1.sock" from-name="${name}" from-mode="bypass">\n${body}\n</cross-session-message>\n\nThis came from another Claude session, not typed by your user.`;
const peerUser = (n, name, body, origin) => user(n, `Another Claude session sent a message:\n${peerWrap(name, body)}`,
  { isMeta: true, promptSource: 'system', origin: origin || { kind: 'peer', from: 'uds:/tmp/socks/1.sock', name, msg_id: `m${n}`, body } });
const peerQueued = (n, name, body, origin) => queued(n, peerWrap(name, body), origin || { kind: 'peer', from: 'uds:/tmp/socks/1.sock', name, msg_id: `q${n}`, body },
  { attachment: { type: 'queued_command', prompt: peerWrap(name, body), commandMode: 'prompt', isMeta: true, origin: origin || { kind: 'peer', name, body } } });

test('D60 a peer message is a `peer` message {from, text} at its place, wrapper and harness note stripped', async () => {
  const p = file('d60-peer', [
    user(1, 'start'),
    peerUser(2, 'helper-alpha', 'build is green'),
    asst(3, 'ok'),
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.text]), [['user', 'start'], ['peer', 'build is green'], ['assistant', 'ok']]);
  assert.deepStrictEqual(messages[1], { id: `${uid(2)}:0`, ts: Date.parse(ts(2)), kind: 'peer', from: 'helper-alpha', text: 'build is green' });
});

test('D60 a queued (mid-turn) peer message is a `peer` message; without origin.body the tag body is used', async () => {
  const p = file('d60-queued', [
    user(1, 'go'),
    asst(2, [use('tu1', 'Bash', { command: 'sleep 9' })]),
    peerQueued(3, 'helper-beta', 'line one\nline two', { kind: 'peer' }),
    user(4, [result('tu1', 'ok')]),
  ]);
  const { messages } = await readThread(p);
  const peer = messages.find((m) => m.kind === 'peer');
  assert.strictEqual(peer.from, 'helper-beta');
  assert.strictEqual(peer.text, 'line one\nline two');
});

test('D60 the same peer body queued and then delivered is shown once; a different sender is kept', async () => {
  const p = file('d60-dedupe', [
    user(1, 'go'),
    peerQueued(2, 'helper-alpha', 'done with step 1'),
    peerUser(3, 'helper-alpha', 'done with step 1'),
    peerUser(4, 'helper-gamma', 'done with step 1'),
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.from, m.text]), [
    ['user', undefined, 'go'], ['peer', 'helper-alpha', 'done with step 1'], ['peer', 'helper-gamma', 'done with step 1'],
  ]);
});

test('D60 a peer with no name falls back to "another session"; empty peers, task notifications and reminders stay hidden', async () => {
  const p = file('d60-fallback', [
    user(1, 'hi'),
    user(2, '<cross-session-message from="x">anon note</cross-session-message>', { isMeta: true, origin: { kind: 'peer' } }),
    user(3, '<cross-session-message from="x"> </cross-session-message>', { isMeta: true, origin: { kind: 'peer' } }),
    user(4, '<task-notification>done</task-notification>', { isMeta: true, origin: { kind: 'task-notification' } }),
    queued(5, '<task-notification>done</task-notification>', { kind: 'task-notification' }),
    user(6, '<system-reminder>x</system-reminder>', { isMeta: true }),
    { ...peerUser(7, 'helper-side', 'from a sidechain'), isSidechain: true },
  ]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.from, m.text]), [['user', undefined, 'hi'], ['peer', 'another session', 'anon note']]);
});

test('D60 a human queued message still is a user message (D55 unchanged) next to a peer one', async () => {
  const p = file('d60-d55', [user(1, 'go'), peerQueued(2, 'helper-alpha', 'fyi'), queued(3, 'and deploy'), user(4, 'and deploy')]);
  const { messages } = await readThread(p);
  assert.deepStrictEqual(messages.map((m) => [m.kind, m.text]), [['user', 'go'], ['peer', 'fyi'], ['user', 'and deploy']]);
});

test('D60 tailThread streams a peer message; a cursor can point at one', async () => {
  const p = file('d60-tail', [user(1, 'before')]);
  const start = fs.statSync(p).size;
  const ac = new AbortController();
  const it = tailThread(p, start, { signal: ac.signal, pollMs: 50 });
  const got = take(it, 2);
  await nextTick(100);
  fs.appendFileSync(p, [peerQueued(2, 'helper-alpha', 'ping'), asst(3, 'pong')].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const msgs = await got;
  ac.abort();
  assert.deepStrictEqual(msgs.map((m) => [m.kind, m.text]), [['peer', 'ping'], ['assistant', 'pong']]);

  const rows = [];
  for (let i = 1; i <= 6; i++) rows.push(i % 2 ? peerUser(i, 'helper-alpha', `p${i}`) : asst(i, `a${i}`));
  const q = file('d60-cursor', rows);
  const first = await readThread(q, { limit: 2 });
  assert.deepStrictEqual(first.messages.map((m) => m.text), ['p5', 'a6']);
  const older = await readThread(q, { limit: 10, before: first.cursor });
  assert.deepStrictEqual(older.messages.map((m) => m.text), ['p1', 'a2', 'p3', 'a4']);
});
