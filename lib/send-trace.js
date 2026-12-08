'use strict';
// HMX send trace: one positive bridge.log line per /cmux/send, so "the message sat in the input box
// unsent" (text pasted, Enter swallowed) can be told apart from "never arrived" (paste failed) and
// "arrived" from the log alone:
//   send: target=<cmux|tmux|tmux-attached> len=<n> pasted=<ok|err|skip> enter=<ok|err|skip> inputEmptyAfter=<yes|no|unknown> ms=<n>
// Never the text, never a surface or session name: length only.
//
// inputEmptyAfter: after a successful Enter, wait LIMITS.sendTrace.checkDelayMs, read the target's
// visible screen ONCE (the read the Bridge already uses: cmux read-screen / tmux capture-pane) and look
// at the input prompt line (the last line that starts with a prompt marker). Empty = yes; still holds
// the start of the typed text (or Claude's "[Pasted text" chip) = no; anything else (no prompt line,
// read failed or timed out, placeholder text) = unknown.
const { get } = require('../config/limits');

const PROMPT_RE = /^\s*(?:[│|]\s*)?[>❯›]\s?(.*?)\s*(?:[│|])?\s*$/;
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** 'yes' | 'no' | 'unknown' for one screen read and the text that was sent. */
function inputEmptyAfter(screen, text, opts) {
  if (typeof screen !== 'string') return 'unknown';
  const o = opts || {};
  const tail = Number(o.tailRows) || get('sendTrace', 'tailRows');
  const probeChars = Number(o.probeChars) || get('sendTrace', 'probeChars');
  const rows = screen.replace(/\s+$/, '').split('\n').slice(-tail);
  let line = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = PROMPT_RE.exec(rows[i]);
    if (m) { line = squash(m[1]); break; }
  }
  if (line === null) return 'unknown';
  if (line === '') return 'yes';
  const first = squash(String(text || '').split('\n').find((l) => l.trim()) || '');
  const probe = first.slice(0, probeChars);
  if ((probe && line.includes(probe)) || /\[Pasted text/i.test(line)) return 'no';
  return 'unknown';
}

/** pasted / enter outcome from the route's answer (error code only). */
function outcome(text, submit, error) {
  const hasText = !!text;
  if (!error) return { pasted: hasText ? 'ok' : 'skip', enter: submit ? 'ok' : 'skip' };
  if (error === 'submit_failed_text_inserted') return { pasted: hasText ? 'ok' : 'skip', enter: 'err' };
  if (error === 'send_failed' || error === 'text_command_unconfirmed') return { pasted: hasText ? 'err' : 'skip', enter: hasText ? 'skip' : 'err' };
  return { pasted: 'skip', enter: 'skip' };   // refused before any write (seq, bad input)
}

function formatLine(f) {
  return `send: target=${f.target} len=${f.len} pasted=${f.pasted} enter=${f.enter} inputEmptyAfter=${f.inputEmptyAfter} ms=${f.ms}`;
}

// After the route answered: maybe check the prompt, then log one line. Never throws.
// readScreen() -> Promise<string|null>; wait(ms) is injectable for tests.
async function traceSend({ target, text, submit, error, ms, readScreen, log, wait }) {
  const { pasted, enter } = outcome(text, submit, error);
  let verdict = 'unknown';
  if (text && enter === 'ok' && typeof readScreen === 'function') {
    const delay = get('sendTrace', 'checkDelayMs');
    const timeoutMs = get('sendTrace', 'readTimeoutMs');
    const sleep = wait || ((n) => new Promise((r) => setTimeout(r, n)));
    try {
      await sleep(delay);
      let timer;
      const screen = await Promise.race([
        Promise.resolve().then(readScreen),
        new Promise((r) => { timer = setTimeout(() => r(null), timeoutMs); }),
      ]);
      clearTimeout(timer);
      verdict = inputEmptyAfter(screen, text);
    } catch (_) { verdict = 'unknown'; }
  }
  const line = formatLine({ target, len: String(text || '').length, pasted, enter, inputEmptyAfter: verdict, ms });
  try { (log || console.log)(line); } catch (_) {}
  return line;
}

module.exports = { inputEmptyAfter, outcome, formatLine, traceSend };
