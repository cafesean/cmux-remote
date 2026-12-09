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
  assert.deepEqual({ ...LIMITS.sendTrace }, { checkDelayMs: 400, readTimeoutMs: 1500, tailRows: 12, probeChars: 24, enterRetries: 4, retryDelayMs: 400, pasteSeenMaxMs: 2000, pasteSeenPollMs: 150 });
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

// A fake pane: pasted text sits on the prompt line after `lag` reads (Claude takes a paste in
// asynchronously; an image path turns into an "[Image #1]" chip when `image`); each Enter is swallowed
// while the paste has not shown yet or while `swallow` > 0, otherwise it submits (the prompt line
// empties). Records every op in order.
function fakePane(swallow, o) {
  const opt = o || {};
  const st = { input: '', ops: [], swallow, lag: opt.lag || 0, shown: '', pending: null };
  return {
    st,
    typeText: async () => { st.ops.push('paste'); st.pending = opt.image ? TEXT.split(' ')[0] + ' [Image #1]' : TEXT; if (!st.lag) { st.shown = st.pending; st.pending = null; } return { ok: true }; },
    pressEnter: async () => {
      st.ops.push('enter');
      if (st.pending != null) return { ok: true };   // paste not consumed yet: Enter swallowed
      if (st.swallow > 0) st.swallow--; else st.shown = '';
      return { ok: true };
    },
    readScreen: async () => {
      st.ops.push('read');
      if (st.pending != null && --st.lag <= 0) { st.shown = st.pending; st.pending = null; }
      return CLAUDE('> ' + st.shown);
    },
  };
}
const run = (pane, extra) => sendChecked({ text: TEXT, submit: true, settleMs: 150, wait: async () => {}, ...pane, ...extra });
const enters = (p) => p.st.ops.filter((x) => x === 'enter').length;

test('sendChecked: submitted on the first Enter -> box checked, paste seen, one Enter, yes', async () => {
  const p = fakePane(0);
  const r = await run(p);
  assert.deepEqual(r, { ok: true, enterTries: 1, inputEmptyAfter: 'yes', pasteSeen: 'yes' });
  assert.deepEqual(p.st.ops, ['read', 'paste', 'read', 'enter', 'read']);
});

test('sendChecked k115: paste shows late (image conversion) -> Enter waits for it, one Enter submits', async () => {
  const p = fakePane(0, { lag: 4, image: true });
  const waits = [];
  const r = await run(p, { wait: async (n) => { waits.push(n); } });
  assert.deepEqual(r, { ok: true, enterTries: 1, inputEmptyAfter: 'yes', pasteSeen: 'yes' });
  assert.equal(enters(p), 1);
  assert.ok(p.st.ops.indexOf('enter') > p.st.ops.lastIndexOf('paste') + 4, 'no Enter before the paste showed');
  assert.deepEqual(waits.slice(0, 3), [LIMITS.sendTrace.pasteSeenPollMs, LIMITS.sendTrace.pasteSeenPollMs, LIMITS.sendTrace.pasteSeenPollMs]);
});

test('sendChecked k115: the old flow (Enter right after paste) is what lost the send', async () => {
  // Same lagging pane, Enter pressed without the paste wait: swallowed, the text stays in the box.
  const p = fakePane(0, { lag: 4, image: true });
  await p.typeText(); await p.pressEnter();
  for (let i = 0; i < 4; i++) await p.readScreen();
  assert.equal(p.st.shown, TEXT.split(' ')[0] + ' [Image #1]');
});

test('sendChecked k115: paste never shows -> Enter goes anyway after pasteSeenMaxMs, pasteSeen=unknown/no', async () => {
  const p = fakePane(0);
  const r = await run(p, { typeText: async () => ({ ok: true }) });   // nothing lands on the prompt line
  assert.equal(r.pasteSeen, 'no');
  const reads = p.st.ops.filter((x) => x === 'read').length;
  assert.equal(reads, 1 + 1 + Math.ceil(LIMITS.sendTrace.pasteSeenMaxMs / LIMITS.sendTrace.pasteSeenPollMs) + 1);
});

test('sendChecked: first Enter swallowed -> a second Enter submits, yes, enterTries=2', async () => {
  const p = fakePane(1);
  const waits = [];
  const r = await run(p, { wait: async (n) => { waits.push(n); } });
  assert.deepEqual(r, { ok: true, enterTries: 2, inputEmptyAfter: 'yes', pasteSeen: 'yes' });
  assert.deepEqual(p.st.ops, ['read', 'paste', 'read', 'enter', 'read', 'enter', 'read']);
  assert.deepEqual(waits, [150, LIMITS.sendTrace.checkDelayMs, LIMITS.sendTrace.retryDelayMs]);
});

test('sendChecked: text never clears -> send_not_submitted, no, 1 + enterRetries Enters with back-off', async () => {
  const p = fakePane(Infinity);
  const waits = [];
  const r = await run(p, { wait: async (n) => { waits.push(n); } });
  const tries = 1 + LIMITS.sendTrace.enterRetries;
  assert.deepEqual(r, { error: 'send_not_submitted', enterTries: tries, inputEmptyAfter: 'no', pasteSeen: 'yes' });
  assert.equal(enters(p), tries);
  const d = LIMITS.sendTrace.retryDelayMs;
  assert.deepEqual(waits.slice(-LIMITS.sendTrace.enterRetries), [d, 2 * d, 3 * d, 4 * d]);
});

test('sendChecked k115: the same text already in the box is not pasted again, only submitted', async () => {
  const p = fakePane(0);
  p.st.shown = TEXT;   // an earlier attempt's Enter was swallowed
  const r = await run(p);
  assert.deepEqual(r, { ok: true, enterTries: 1, inputEmptyAfter: 'yes', pasteSeen: 'reused' });
  assert.ok(!p.st.ops.includes('paste'));
  const chip = fakePane(0);
  chip.st.shown = 'other draft [Image #1]';   // someone else's draft with a chip: never reused, never submitted blind
  const r2 = await run(chip);
  assert.equal(r2.pasteSeen, 'yes');
  assert.ok(chip.st.ops.includes('paste'));
});

test('sendChecked k115 enterOnly: presses Enter only while the box holds the text, never pastes', async () => {
  const p = fakePane(0);
  p.st.shown = TEXT;
  assert.deepEqual(await run(p, { enterOnly: true }), { ok: true, enterTries: 1, inputEmptyAfter: 'yes', pasteSeen: 'reused' });
  const empty = fakePane(0);
  assert.deepEqual(await run(empty, { enterOnly: true }), { error: 'send_not_submitted', enterTries: 0, inputEmptyAfter: 'yes', pasteSeen: 'unknown' });
  assert.deepEqual(empty.st.ops, ['read']);
});

test('sendChecked: no blind Enter — an unknown read (no prompt, failed read) never re-presses', async () => {
  for (const readScreen of [async () => '$ ls\n', async () => null, async () => { throw new Error('gone'); }]) {
    const p = fakePane(Infinity);
    const r = await run(p, { readScreen });
    assert.deepEqual(r, { ok: true, enterTries: 1, inputEmptyAfter: 'unknown', pasteSeen: 'unknown' });
    assert.equal(enters(p), 1);
  }
});

test('sendChecked: a failed paste presses no Enter; a refused Enter is submit_failed_text_inserted; no submit reads nothing', async () => {
  const p = fakePane(0);
  const bad = await run(p, { typeText: async () => ({ error: 'send_failed', detail: 'x' }) });
  assert.deepEqual(bad, { error: 'send_failed', detail: 'x', enterTries: 0, inputEmptyAfter: 'unknown', pasteSeen: 'unknown' });
  assert.deepEqual(p.st.ops, ['read']);
  const refused = await run(fakePane(0), { pressEnter: async () => ({ error: 'tmux_failed' }) });
  assert.equal(refused.error, 'submit_failed_text_inserted');
  assert.equal(refused.enterTries, 1);
  const q = fakePane(0);
  assert.deepEqual(await run(q, { submit: false }), { ok: true, enterTries: 0, inputEmptyAfter: 'unknown', pasteSeen: 'unknown' });
  assert.deepEqual(q.st.ops, ['paste']);
});

test('sendChecked: a tmux fake capture with leftover text reads through tmuxScreenText', async () => {
  const pane = { socket: '/tmp/fake.sock', pane: '%3' };
  let reads = 0;
  const exec = async (args) => { reads++; assert.deepEqual(args, ['-S', pane.socket, 'capture-pane', '-p', '-t', '%3']); return CLAUDE('> ' + TEXT); };
  const r = await run(fakePane(0), { readScreen: () => procs.tmuxScreenText(pane, { run: exec }) });
  assert.equal(r.error, 'send_not_submitted');
  assert.equal(r.pasteSeen, 'reused');   // the capture already shows the text: never pasted on top
  assert.equal(reads, 1 + 1 + LIMITS.sendTrace.enterRetries);
});

test('inputEmptyAfter k115: an [Image #N] chip left on the prompt line is no (strict needs the text)', () => {
  assert.equal(inputEmptyAfter(CLAUDE('> [Image #1]'), '/Users/u/cmux-uploads/x.png'), 'no');
  assert.equal(inputEmptyAfter(CLAUDE('> [Image #1]'), 'look /Users/u/cmux-uploads/x.png', { strict: true }), 'unknown');
});

test('traceSend: logs enterTries and the check verdict, never the text; reads nothing', () => {
  const lines = [];
  const line = traceSend({ target: 'tmux', text: TEXT, submit: true, error: null, ms: 160, enterTries: 2, inputEmptyAfter: 'yes', log: (l) => lines.push(l) });
  assert.equal(line, `send: target=tmux len=${TEXT.length} pasted=ok enter=ok enterTries=2 inputEmptyAfter=yes pasteSeen=unknown ms=160`);
  const reused = traceSend({ target: 'tmux-attached', text: TEXT, submit: true, error: null, ms: 9, enterTries: 1, inputEmptyAfter: 'yes', pasteSeen: 'reused', log: () => {} });
  assert.match(reused, /pasted=reused enter=ok enterTries=1 inputEmptyAfter=yes pasteSeen=reused /);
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
