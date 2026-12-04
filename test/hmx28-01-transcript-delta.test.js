'use strict';
// HMX28-01 — a list build reads only the bytes appended to a transcript since the last build
// (sessions/transcript-claude.js readThreadDelta, sessions/status.js contextUsageDelta, sessions/join.js
// headFrom), and answers exactly what the old full read answers. Transcripts are generated in a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readThread, readThreadDelta } = require('../sessions/transcript-claude.js');
const { contextUsage, contextUsageDelta } = require('../sessions/status.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx28-01-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const T0 = Date.parse('2026-11-04T10:00:00.000Z');
const ts = (n) => new Date(T0 + n * 1000).toISOString();
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pad = 'x'.repeat(700);
const user = (n, content) => ({ type: 'user', uuid: uid(n), timestamp: ts(n), message: { role: 'user', content } });
const asst = (n, content, usage) => ({ type: 'assistant', uuid: uid(n), timestamp: ts(n),
  message: { id: `msg_${n}`, role: 'assistant', model: 'claude-opus-4', content: Array.isArray(content) ? content : [{ type: 'text', text: content }],
    ...(usage ? { usage: { input_tokens: usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } : {}) } });
// One turn: a prompt, a tool call, its result, an answer with usage.
const turn = (n) => [
  user(n, `prompt ${n} ${pad}`),
  asst(n + 1, [{ type: 'tool_use', id: `tu${n}`, name: 'Bash', input: { command: `echo ${n}` } }]),
  user(n + 2, [{ type: 'tool_result', tool_use_id: `tu${n}`, content: `out ${n} ${pad}` }]),
  asst(n + 3, `answer ${n} ${pad}`, 1000 + n),
];
const lines = (rows) => rows.map((r) => JSON.stringify(r) + '\n').join('');
let seq = 0;
const newFile = (turns) => {
  const p = path.join(tmp, `${++seq}.jsonl`);
  let rows = [];
  for (let i = 0; i < turns; i++) rows = rows.concat(turn(i * 10 + 1));
  fs.writeFileSync(p, lines(rows));
  return p;
};

// An fs whose file handles count the bytes read (the routes pass a one-shot shim the same way).
function counting() {
  const c = { bytes: 0 };
  c.fs = { open: async (p, flags) => {
    const fh = await fs.promises.open(p, flags);
    return { stat: () => fh.stat(), close: () => fh.close(),
      read: async (buf, off, len, pos) => { const r = await fh.read(buf, off, len, pos); c.bytes += r.bytesRead; return r; } };
  } };
  return c;
}
const plain = (t) => ({ ...JSON.parse(JSON.stringify(t)), color: t.color, endOffset: t.endOffset });
const OPTS = { limit: 20, sessionId: 's1' };

test('(a) an appended transcript is read in O(appended bytes), not the 256 KB tail', async () => {
  const p = newFile(400);   // ~1 MB
  let c = counting();
  let t = await readThreadDelta(p, null, { ...OPTS, fs: c.fs });
  let u = await contextUsageDelta(p, null, { fs: c.fs });
  assert.ok(c.bytes >= 256 * 1024, `first read is a full tail read (${c.bytes})`);
  const add = lines(turn(9001));
  fs.appendFileSync(p, add);
  c = counting();
  t = await readThreadDelta(p, t.state, { ...OPTS, fs: c.fs });
  const threadBytes = c.bytes;
  c = counting();
  u = await contextUsageDelta(p, u.state, { fs: c.fs });
  const usageBytes = c.bytes;
  const slack = 64 + 1 + 4096;   // head signature, the newline check, nothing else
  assert.ok(threadBytes <= add.length + slack, `thread read ${threadBytes} B for ${add.length} B appended`);
  assert.ok(usageBytes <= add.length + slack, `usage read ${usageBytes} B for ${add.length} B appended`);
  assert.deepStrictEqual(plain(t.thread), plain(await readThread(p, OPTS)));
  assert.deepStrictEqual(u.result, await contextUsage(p));
});

// Drive the same file through a sequence of writes; after each the delta answer equals a fresh full read.
async function same(p, states, chunkSize) {
  const o = { ...OPTS, ...(chunkSize ? { chunkSize } : {}) };
  const t = await readThreadDelta(p, states.t, o);
  const u = await contextUsageDelta(p, states.u);
  assert.deepStrictEqual(plain(t.thread), plain(await readThread(p, o)));
  assert.deepStrictEqual(u.result, await contextUsage(p));
  states.t = t.state; states.u = u.state;
}

test('(b) delta equals the full read: plain append, usage line, partial last line, truncate/rewrite', async () => {
  for (const chunkSize of [undefined, 4096]) {
    const p = newFile(300);
    const s = {};
    await same(p, s, chunkSize);
    fs.appendFileSync(p, lines([user(5001, 'plain append')]));                 // plain append
    await same(p, s, chunkSize);
    fs.appendFileSync(p, lines([asst(5002, 'with usage', 77777)]));            // a usage line
    await same(p, s, chunkSize);
    const half = JSON.stringify(asst(5003, 'split across builds', 88888)) + '\n';
    fs.appendFileSync(p, half.slice(0, 40));                                   // partial last line
    await same(p, s, chunkSize);
    fs.appendFileSync(p, half.slice(40, 90));
    await same(p, s, chunkSize);
    fs.appendFileSync(p, half.slice(90));                                      // now whole
    await same(p, s, chunkSize);
    fs.appendFileSync(p, lines(turn(6001).slice(0, 2)));                       // a running tool
    await same(p, s, chunkSize);
    fs.appendFileSync(p, lines(turn(6001).slice(2)));                          // its result
    await same(p, s, chunkSize);
    fs.truncateSync(p, 0);                                                     // truncate + rewrite
    fs.writeFileSync(p, lines(turn(7001)));
    await same(p, s, chunkSize);
    fs.writeFileSync(p, lines(turn(8001).concat(turn(8011))));                 // rewrite, larger, same inode
    await same(p, s, chunkSize);
    const q = p + '.new';                                                      // replaced (new inode)
    fs.writeFileSync(q, lines(turn(9001).concat(turn(9011), turn(9021))));
    fs.renameSync(q, p);
    await same(p, s, chunkSize);
    for (let i = 0; i < 40; i++) {                                             // many small appends
      fs.appendFileSync(p, lines([i % 3 ? user(10000 + i, `n ${i}`) : asst(10000 + i, `a ${i}`, 10 + i)]));
      await same(p, s, chunkSize);
    }
    fs.appendFileSync(p, lines(Array.from({ length: 400 }, (_, i) => user(20000 + i, `burst ${i} ${pad}`))));   // > 256 KB, no usage
    await same(p, s, chunkSize);
  }
});

test('(b) a usage row that slid out of the 256 KB tail is not answered from the delta state', async () => {
  const p = newFile(10);
  const s = {};
  await same(p, s);
  fs.appendFileSync(p, lines(Array.from({ length: 450 }, (_, i) => user(30000 + i, `no usage ${i} ${pad}`))));
  await same(p, s);
  assert.strictEqual(await contextUsage(p), null);
});

test('(b) headless head: an undecided head is read from where it stopped and decides the same', async () => {
  const join = require('../sessions/join.js');
  assert.ok(join);   // the join suite (p41-join, hmx-k235) covers the decisions; here the read size
  const reads = [];
  const real = fs.promises;
  const fsx = {
    readdir: (d) => real.readdir(d), realpath: (x) => real.realpath(x), stat: (x) => real.stat(x),
    head: async (x, n) => { reads.push([0, n]); const b = fs.readFileSync(x); return b.subarray(0, n).toString('utf8'); },
    headFrom: async (x, from, n) => { reads.push([from, n]); const b = fs.readFileSync(x); return b.subarray(from, from + n).toString('utf8'); },
  };
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const cwd = '/work/proj';
  const dir = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'aaaaaaaa-0000-4000-8000-000000000001.jsonl');
  fs.writeFileSync(f, lines([{ type: 'summary', summary: 'no entrypoint yet' }]));
  const deps = { fs: fsx, home, cwdFor: async () => cwd, startedAt: async () => 0, events: async () => [], readEvents: async () => [] };
  const j1 = await join.transcriptFor('%1', deps).catch(() => null);
  const n1 = reads.length;
  fs.appendFileSync(f, lines([{ type: 'user', entrypoint: 'sdk-cli', message: { content: 'headless' } }]));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(f, later, later);
  const j2 = await join.transcriptFor('%1', deps).catch(() => null);
  const delta = reads.slice(n1);
  assert.ok(delta.length >= 1 && delta.every(([from]) => from > 0), `re-read from the start: ${JSON.stringify(delta)}`);
  const fresh = { ...fsx, headFrom: undefined };   // a new fs = a new head cache: the old full read
  const j3 = await join.transcriptFor('%1', { ...deps, fs: fresh }).catch(() => null);
  assert.deepStrictEqual(j2, j3, 'the delta head decides as a full head read does');
  assert.ok(j1 !== undefined);
});
