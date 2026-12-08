'use strict';
// lib/send-trace.js: the one `send:` bridge.log line per /cmux/send and its prompt check, against fake
// panes (screen text) and a fake tmux capture. The route wiring is covered in p9-bridge-send.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { inputEmptyAfter, outcome, traceSend, sendChecked } = require('../lib/send-trace');
const { LIMITS } = require('../config/limits');
const procs = require('../sessions/procs');

const TEXT = 'please run the suite again';
const CLAUDE = (prompt) => `⏺ Done.\n\n────────────────\n${prompt}\n────────────────\n  ? for shortcuts\n`;

test('limits: the send trace values live in config/limits.js', () => {
  assert.deepEqual({ ...LIMITS.sendTrace }, { checkDelayMs: 400, readTimeoutMs: 1500, tailRows: 12, probeChars: 24, enterRetries: 2, retryDelayMs: 400 });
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
  assert.deepEqual(outcome(TEXT, true, 'send_not_submitted'), { pasted: 'ok', enter: 'ok' });
});

// A fake pane: pasted text sits on the prompt line; each Enter is swallowed while `swallow` > 0,
// otherwise it submits (the prompt line empties). Records every op in order.
function fakePane(swallow) {
  const st = { input: '', ops: [], swallow };
  return {
    st,
    typeText: async () => { st.ops.push('paste'); st.input = TEXT; return { ok: true }; },
    pressEnter: async () => {
      st.ops.push('enter');
      if (st.swallow > 0) st.swallow--; else st.input = '';
      return { ok: true };
    },
    readScreen: async () => { st.ops.push('read'); return CLAUDE('> ' + st.input); },
  };
}
const run = (pane, extra) => sendChecked({ text: TEXT, submit: true, settleMs: 150, wait: async () => {}, ...pane, ...extra });

test('sendChecked: submitted on the first Enter -> one Enter only, yes', async () => {
  const p = fakePane(0);
  const r = await run(p);
  assert.deepEqual(r, { ok: true, enterTries: 1, inputEmptyAfter: 'yes' });
  assert.deepEqual(p.st.ops, ['paste', 'enter', 'read']);
});

test('sendChecked: first Enter swallowed -> a second Enter submits, yes, enterTries=2', async () => {
  const p = fakePane(1);
  const waits = [];
  const r = await run(p, { wait: async (n) => { waits.push(n); } });
  assert.deepEqual(r, { ok: true, enterTries: 2, inputEmptyAfter: 'yes' });
  assert.deepEqual(p.st.ops, ['paste', 'enter', 'read', 'enter', 'read']);
  assert.deepEqual(waits, [150, LIMITS.sendTrace.checkDelayMs, LIMITS.sendTrace.retryDelayMs]);
});

test('sendChecked: text never clears -> send_not_submitted, no, 1 + enterRetries Enters', async () => {
  const p = fakePane(Infinity);
  const r = await run(p);
  const tries = 1 + LIMITS.sendTrace.enterRetries;
  assert.deepEqual(r, { error: 'send_not_submitted', enterTries: tries, inputEmptyAfter: 'no' });
  assert.equal(p.st.ops.filter((o) => o === 'enter').length, tries);
});

test('sendChecked: no blind Enter — an unknown read (no prompt, failed read) never re-presses', async () => {
  for (const readScreen of [async () => '$ ls\n', async () => null, async () => { throw new Error('gone'); }]) {
    const p = fakePane(Infinity);
    const r = await run(p, { readScreen });
    assert.deepEqual(r, { ok: true, enterTries: 1, inputEmptyAfter: 'unknown' });
    assert.equal(p.st.ops.filter((o) => o === 'enter').length, 1);
  }
});

test('sendChecked: a failed paste presses no Enter; a refused Enter is submit_failed_text_inserted; no submit reads nothing', async () => {
  const p = fakePane(0);
  const bad = await run(p, { typeText: async () => ({ error: 'send_failed', detail: 'x' }) });
  assert.deepEqual(bad, { error: 'send_failed', detail: 'x', enterTries: 0, inputEmptyAfter: 'unknown' });
  assert.deepEqual(p.st.ops, []);
  const refused = await run(fakePane(0), { pressEnter: async () => ({ error: 'tmux_failed' }) });
  assert.equal(refused.error, 'submit_failed_text_inserted');
  assert.equal(refused.enterTries, 1);
  const q = fakePane(0);
  assert.deepEqual(await run(q, { submit: false }), { ok: true, enterTries: 0, inputEmptyAfter: 'unknown' });
  assert.deepEqual(q.st.ops, ['paste']);
});

test('sendChecked: a tmux fake capture with leftover text reads through tmuxScreenText', async () => {
  const pane = { socket: '/tmp/fake.sock', pane: '%3' };
  let reads = 0;
  const exec = async (args) => { reads++; assert.deepEqual(args, ['-S', pane.socket, 'capture-pane', '-p', '-t', '%3']); return CLAUDE('> ' + TEXT); };
  const r = await run(fakePane(0), { readScreen: () => procs.tmuxScreenText(pane, { run: exec }) });
  assert.equal(r.error, 'send_not_submitted');
  assert.equal(reads, 1 + LIMITS.sendTrace.enterRetries);
});

test('traceSend: logs enterTries and the check verdict, never the text; reads nothing', () => {
  const lines = [];
  const line = traceSend({ target: 'tmux', text: TEXT, submit: true, error: null, ms: 160, enterTries: 2, inputEmptyAfter: 'yes', log: (l) => lines.push(l) });
  assert.equal(line, `send: target=tmux len=${TEXT.length} pasted=ok enter=ok enterTries=2 inputEmptyAfter=yes ms=160`);
  assert.deepEqual(lines, [line]);
  assert.ok(!line.includes(TEXT));
  const no = traceSend({ target: 'cmux', text: TEXT, submit: true, error: 'send_not_submitted', ms: 5, enterTries: 3, inputEmptyAfter: 'no', log: () => {} });
  assert.match(no, /pasted=ok enter=ok enterTries=3 inputEmptyAfter=no /);
  const err = traceSend({ target: 'cmux', text: TEXT, submit: true, error: 'send_failed', ms: 5, log: () => {} });
  assert.match(err, /pasted=err enter=skip enterTries=0 inputEmptyAfter=unknown /);
});

test('tmuxScreenText: a failed capture is null', async () => {
  const fail = await procs.tmuxScreenText({ socket: '/tmp/x', pane: '%1' }, { run: async () => { throw new Error('no server'); } });
  assert.equal(fail, null);
});
