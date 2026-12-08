'use strict';
// lib/send-trace.js: the one `send:` bridge.log line per /cmux/send and its prompt check, against fake
// panes (screen text) and a fake tmux capture. The route wiring is covered in p9-bridge-send.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { inputEmptyAfter, outcome, traceSend } = require('../lib/send-trace');
const { LIMITS } = require('../config/limits');
const procs = require('../sessions/procs');

const TEXT = 'please run the suite again';
const CLAUDE = (prompt) => `⏺ Done.\n\n────────────────\n${prompt}\n────────────────\n  ? for shortcuts\n`;

test('limits: the send trace values live in config/limits.js', () => {
  assert.deepEqual({ ...LIMITS.sendTrace }, { checkDelayMs: 400, readTimeoutMs: 1500, tailRows: 12, probeChars: 24 });
});

test('inputEmptyAfter: leftover text on the prompt line is no; an empty prompt is yes', () => {
  assert.equal(inputEmptyAfter(CLAUDE('> ' + TEXT), TEXT), 'no');
  assert.equal(inputEmptyAfter(CLAUDE('❯ ' + TEXT + 'next message glued'), TEXT), 'no');
  assert.equal(inputEmptyAfter(CLAUDE('> [Pasted text #1 +12 lines]'), 'x\n'.repeat(12)), 'no');
  assert.equal(inputEmptyAfter(CLAUDE('> '), TEXT), 'yes');
  assert.equal(inputEmptyAfter(CLAUDE('│ >                │'), TEXT), 'yes');
});

test('inputEmptyAfter: no prompt line, a failed read or other prompt text is unknown', () => {
  assert.equal(inputEmptyAfter('$ ls\nfile\n', TEXT), 'unknown');
  assert.equal(inputEmptyAfter(null, TEXT), 'unknown');
  assert.equal(inputEmptyAfter(CLAUDE('> Try "fix lint errors"'), TEXT), 'unknown');
});

test('outcome: pasted / enter from the answer code', () => {
  assert.deepEqual(outcome(TEXT, true, null), { pasted: 'ok', enter: 'ok' });
  assert.deepEqual(outcome(TEXT, true, 'submit_failed_text_inserted'), { pasted: 'ok', enter: 'err' });
  assert.deepEqual(outcome(TEXT, true, 'send_failed'), { pasted: 'err', enter: 'skip' });
  assert.deepEqual(outcome('', true, 'send_failed'), { pasted: 'skip', enter: 'err' });
  assert.deepEqual(outcome(TEXT, true, 'seq_changed'), { pasted: 'skip', enter: 'skip' });
});

test('traceSend: tmux fake pane with leftover text logs inputEmptyAfter=no, no text, one read', async () => {
  const lines = []; let reads = 0; let waited = null;
  const pane = { socket: '/tmp/fake.sock', pane: '%3' };
  const run = async (args) => { reads++; assert.deepEqual(args, ['-S', pane.socket, 'capture-pane', '-p', '-t', '%3']); return CLAUDE('> ' + TEXT); };
  const line = await traceSend({ target: 'tmux', text: TEXT, submit: true, error: null, ms: 160,
    readScreen: () => procs.tmuxScreenText(pane, { run }), log: (l) => lines.push(l), wait: async (n) => { waited = n; } });
  assert.equal(line, `send: target=tmux len=${TEXT.length} pasted=ok enter=ok inputEmptyAfter=no ms=160`);
  assert.deepEqual(lines, [line]);
  assert.equal(reads, 1);
  assert.equal(waited, LIMITS.sendTrace.checkDelayMs);
  assert.ok(!line.includes(TEXT));
});

test('traceSend: submitted (empty prompt) logs yes; a failed or skipped Enter does not read', async () => {
  const yes = await traceSend({ target: 'cmux', text: TEXT, submit: true, error: null, ms: 5,
    readScreen: async () => CLAUDE('> '), log: () => {}, wait: async () => {} });
  assert.match(yes, /inputEmptyAfter=yes /);
  let reads = 0;
  const err = await traceSend({ target: 'cmux', text: TEXT, submit: true, error: 'submit_failed_text_inserted', ms: 5,
    readScreen: async () => { reads++; return ''; }, log: () => {}, wait: async () => {} });
  assert.match(err, /pasted=ok enter=err inputEmptyAfter=unknown/);
  const noSubmit = await traceSend({ target: 'cmux', text: TEXT, submit: false, error: null, ms: 5,
    readScreen: async () => { reads++; return ''; }, log: () => {}, wait: async () => {} });
  assert.match(noSubmit, /pasted=ok enter=skip inputEmptyAfter=unknown/);
  assert.equal(reads, 0);
});

test('traceSend: a read that throws or fails is unknown', async () => {
  const thrown = await traceSend({ target: 'tmux', text: TEXT, submit: true, error: null, ms: 1,
    readScreen: async () => { throw new Error('gone'); }, log: () => {}, wait: async () => {} });
  assert.match(thrown, /inputEmptyAfter=unknown/);
  const fail = await procs.tmuxScreenText({ socket: '/tmp/x', pane: '%1' }, { run: async () => { throw new Error('no server'); } });
  assert.equal(fail, null);
});
