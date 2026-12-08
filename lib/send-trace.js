'use strict';
// HMX send trace: one positive bridge.log line per /cmux/send, so "the message sat in the input box
// unsent" (text pasted, Enter swallowed) can be told apart from "never arrived" (paste failed) and
// "arrived" from the log alone:
//   send: target=<cmux|tmux|tmux-attached> len=<n> pasted=<ok|err|skip> enter=<ok|err|skip> enterTries=<n> inputEmptyAfter=<yes|no|unknown> ms=<n>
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
  if (error === 'send_not_submitted') return { pasted: 'ok', enter: 'ok' };
  if (error === 'send_failed' || error === 'text_command_unconfirmed') return { pasted: hasText ? 'err' : 'skip', enter: hasText ? 'skip' : 'err' };
  return { pasted: 'skip', enter: 'skip' };   // refused before any write (seq, bad input)
}

function formatLine(f) {
  return `send: target=${f.target} len=${f.len} pasted=${f.pasted} enter=${f.enter} enterTries=${f.enterTries || 0} inputEmptyAfter=${f.inputEmptyAfter} ms=${f.ms}`;
}

const defaultSleep = (n) => new Promise((r) => setTimeout(r, n));

// One screen read, bounded by readTimeoutMs, judged by inputEmptyAfter. Never throws.
async function checkOnce(readScreen, text) {
  if (typeof readScreen !== 'function') return 'unknown';
  let timer;
  try {
    const screen = await Promise.race([
      Promise.resolve().then(readScreen),
      new Promise((r) => { timer = setTimeout(() => r(null), get('sendTrace', 'readTimeoutMs')); }),
    ]);
    return inputEmptyAfter(screen, text);
  } catch (_) { return 'unknown'; } finally { clearTimeout(timer); }
}

// Paste (typeText), settle, Enter (pressEnter), then the self-check above. All I/O injected:
//   typeText() / pressEnter() -> Promise<{ok:true} | {error, detail}>; readScreen() -> Promise<string|null>.
// Returns {ok:true} or {error, detail}, always with enterTries (Enter presses made) and inputEmptyAfter.
async function sendChecked({ text, submit, typeText, pressEnter, settleMs, readScreen, wait }) {
  const sleep = wait || defaultSleep;
  const res = (r, enterTries, verdict) => ({ ...r, enterTries, inputEmptyAfter: verdict });
  if (text) {
    const r = await typeText();
    if (!r || !r.ok) return res({ error: (r && r.error) || 'send_failed', detail: r && r.detail }, 0, 'unknown');
  }
  if (!submit) return res({ ok: true }, 0, 'unknown');
  // Enter fired right on the heels of the text lands inside the TUI's paste-burst window and is read
  // as a newline, not a submit: let the text settle first (only when there was text).
  if (text && settleMs > 0) await sleep(settleMs);
  const enter = async () => { const r = await pressEnter(); return !!(r && r.ok) ? null : { error: 'submit_failed_text_inserted', detail: r && r.detail }; };
  let tries = 1;
  let failed = await enter();
  if (failed) return res(failed, tries, 'unknown');
  if (!text) return res({ ok: true }, tries, 'unknown');   // a bare Enter has nothing to look for
  const retries = Math.max(0, Number(get('sendTrace', 'enterRetries')) || 0);
  await sleep(get('sendTrace', 'checkDelayMs'));
  let verdict = await checkOnce(readScreen, text);
  while (verdict === 'no' && tries <= retries) {
    tries++;
    failed = await enter();
    if (failed) return res(failed, tries, 'no');
    await sleep(get('sendTrace', 'retryDelayMs'));
    verdict = await checkOnce(readScreen, text);
  }
  if (verdict === 'no') return res({ error: 'send_not_submitted' }, tries, 'no');
  return res({ ok: true }, tries, verdict);
}

// After the route answered: log one line from the send's own self-check (enterTries, inputEmptyAfter
// from sendChecked; a send that never reached Enter logs 0 / unknown). Never throws, never reads.
function traceSend({ target, text, submit, error, ms, enterTries, inputEmptyAfter: verdict, log }) {
  const { pasted, enter } = outcome(text, submit, error);
  const line = formatLine({ target, len: String(text || '').length, pasted, enter,
    enterTries: Number(enterTries) || 0, inputEmptyAfter: verdict || 'unknown', ms });
  try { (log || console.log)(line); } catch (_) {}
  return line;
}

module.exports = { inputEmptyAfter, outcome, formatLine, traceSend, sendChecked };
