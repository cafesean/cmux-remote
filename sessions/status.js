'use strict';
// p41 A5 — the status square of a session (spec §3 "Where needs you comes from").
//
//   statusFor({lastMsgs, events, marker, toolRunning, surfaceId, unread = true, usage, model})
//     -> {status, preview, contextPct?}
//   contextPct(usage, model) -> 0..100 | undefined
//   contextUsage(transcriptPath, {fs}) -> Promise<{usage, model} | null>   usage of the last assistant row
//
//   lastMsgs    the newest Msgs of the thread (A2, oldest first; callouts already split out by A4)
//   events      hook events of THIS session (radar/eventlog.js: ts, event, notificationType)
//   marker      the parsed ~/.claude/needs-you/<session_id> JSON, or null
//   surfaceId   the cmux surface id of this pane; a marker for another surface is ignored
//   toolRunning true (or the running {name, target}) while a tool call has no result yet
//   unread      false once the person has opened the finished thread (finished falls back to your-turn)
//
// Precedence, first match wins:
//   needs-you  a permission_prompt / elicitation_dialog Notification newer than the last UserPromptSubmit and Stop (idle_prompt never), an unanswered
//              question (the last message), a needs-you callout in the last assistant message, or a fresh
//              marker. A marker counts only when its cmux surface is this pane AND it is newer than the
//              newest user prompt (hook event or thread message). The hook clears a marker only on the next
//              prompt or Stop, so old markers pile up (48 on one Mac): they must never raise an alert.
//   working    (idle once nothing happened for LIMITS.workingMaxMs) a tool is running, or the latest of UserPromptSubmit/Stop is a UserPromptSubmit.
//   finished   a done callout or a line starting `DONE` / `status: DONE` in the last assistant message, a
//              Stop after it, and the thread unread.
//   your-turn  the latest of UserPromptSubmit/Stop is a Stop and nothing runs.
//   idle       everything else, and any session whose newest event is a SessionEnd.
const fs = require('fs');

const PREVIEW_MAX = 120;
const USAGE_TAIL = 256 * 1024;

// Limits (LIMITS.md row needed for workingMaxMs).
const LIMITS = {
  workingMaxMs: 30 * 60 * 1000,   // working with no Stop and no activity for this long -> idle
  baseWindow: 200000,             // transcript model ids never carry [1m]: above this, infer the 1M window
  bigWindow: 1000000,
};
// Only these Notification types need the person. idle_prompt fires ~60 s after every Stop: never needs-you.
const NEEDS_YOU_NOTES = { permission_prompt: 'permission needed', elicitation_dialog: 'input needed' };

// First match wins, so the [1m] variants come before the plain names.
const CONTEXT_WINDOWS = [
  { re: /\[1m\]/i, tokens: 1000000 },
  { re: /opus/i, tokens: 200000 },
  { re: /sonnet/i, tokens: 200000 },
  { re: /haiku/i, tokens: 200000 },
];

const DONE_LINE = /^\s*(?:[Ss]tatus:\s*)?DONE\b/m;

function contextPct(usage, model) {
  if (!usage || typeof usage !== 'object') return undefined;
  const win = CONTEXT_WINDOWS.find((w) => w.re.test(String(model || '')));
  if (!win) return undefined;
  const used = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .reduce((n, k) => n + (Number(usage[k]) || 0), 0);
  const tokens = used > LIMITS.baseWindow && win.tokens === LIMITS.baseWindow ? LIMITS.bigWindow : win.tokens;
  return Math.max(0, Math.min(100, Math.round((used / tokens) * 100)));
}

// The newest assistant row with usage in the last 256 KB of the transcript. A half-written last line and
// sidechain (sub-agent) rows are skipped.
const usageOf = (row) => {
  if (!(row && row.type === 'assistant' && !row.isSidechain && row.message && row.message.usage
      && row.message.model !== '<synthetic>')) return null;
  // D145: `at` = when that model response came back (transcript timestamp). The prompt cache is warm
  // from THIS time, not from the file mtime (titles, /color, hooks and snapshots touch the file too).
  const at = Date.parse(row.timestamp);
  return { usage: row.message.usage, model: row.message.model || '', at: Number.isFinite(at) ? at : null };
};
const NL = 10;
// HMX28-01: the first bytes of the file, compared on a delta read; a different head = a rewritten file.
const HEAD_SIG = 64;

async function readRange(fh, pos, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got < len ? buf.subarray(0, got) : buf;
}

// The newest usage row among the lines of buf (file offset base), back to front: {hit, off} | null.
// `dropFirst`: buf began mid-line (the old tail rule: its first line is never read).
function lastUsage(buf, base, dropFirst) {
  let e = buf.length;
  for (;;) {
    const nl = e > 0 ? buf.lastIndexOf(NL, e - 1) : -1;
    const s = nl + 1;
    if (nl < 0 && dropFirst) return null;
    if (e > s) {
      let row = null;
      try { row = JSON.parse(buf.toString('utf8', s, e)); } catch (_) { row = null; }
      const hit = usageOf(row);
      if (hit) return { hit, off: base + s };
    }
    if (nl < 0) return null;
    e = nl;
  }
}

// HMX28-01: contextUsage with the state of the last read (`prev`), so an append-only transcript is read
// only from where the last read stopped. -> {result, state}. Same answer as a full read of the last
// USAGE_TAIL bytes: a shrunk, replaced (ino) or rewritten (head) file, or a cached row that slid out of
// the tail window, is read in full again. state: {ino, size, end, sig, hit, off}; `end` = end of the
// last whole line read (a partial last line is read again next time).
async function contextUsageDelta(file, prev, deps) {
  const f = ((deps && deps.fs) || fs.promises);
  let fh;
  try {
    fh = await f.open(file, 'r');
    const st = await fh.stat();
    const size = st.size;
    const sig = await readRange(fh, 0, Math.min(HEAD_SIG, size));
    const tailStart = Math.max(0, size - USAGE_TAIL);
    const ok = prev && prev.ino === st.ino && size >= prev.size && prev.sig && sig.length >= prev.sig.length
      && sig.subarray(0, prev.sig.length).equals(prev.sig) && (tailStart === 0 || prev.end > tailStart)
      && (!prev.hit || tailStart === 0 || prev.off > tailStart);
    const from = ok ? prev.end : tailStart;
    const dropFirst = !ok && from > 0;            // the old rule: a tail that began mid-line skips that line
    const buf = await readRange(fh, from, size - from);
    const nl = buf.lastIndexOf(NL);
    const end = nl >= 0 ? from + nl + 1 : from;
    // The unterminated last line counts now (as before) but is not kept: it is read again next time.
    let partial = null;
    if (end < from + buf.length && !(dropFirst && nl < 0)) {
      try { partial = usageOf(JSON.parse(buf.toString('utf8', end - from))); } catch (_) { partial = null; }
    }
    const whole = lastUsage(buf.subarray(0, end - from), from, dropFirst);
    const kept = whole || (ok && prev.hit ? { hit: prev.hit, off: prev.off } : null);
    const hit = partial || (kept ? kept.hit : null);
    const state = { ino: st.ino, size, end, sig: Buffer.from(sig), hit: kept ? kept.hit : null, off: kept ? kept.off : 0 };
    return { result: hit, state };
  } catch (_) { return { result: null, state: null }; } finally { if (fh) await fh.close().catch(() => {}); }
}

async function contextUsage(file, deps) {
  return (await contextUsageDelta(file, null, deps)).result;
}

const oneLine = (s, n) => {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const firstLine = (text) => {
  const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  return oneLine(line, PREVIEW_MAX);
};
const toolLine = (t) => oneLine(`${t.name || ''} ${t.target || ''}`, PREVIEW_MAX);

function newest(events, names) {
  let ts = -Infinity;
  for (const e of events) if (names.includes(e.event) && e.ts > ts) ts = e.ts;
  return ts;
}

// The assistant message that ends the thread: its text and the callouts that follow it. todo and
// attachment messages do not end it; a user or tools message after it means the agent has moved on.
function tailOf(msgs) {
  let i = msgs.length - 1;
  while (i >= 0 && (msgs[i].kind === 'todo' || msgs[i].kind === 'attachment')) i--;
  if (i < 0) return { last: null, question: null, text: null, callouts: [], ts: -Infinity };
  const last = msgs[i];
  if (last.kind === 'question') return { last, question: last.question || null, text: null, callouts: [], ts: last.ts };
  const callouts = [];
  let text = null;
  for (; i >= 0 && (msgs[i].kind === 'callout' || msgs[i].kind === 'assistant'); i--) {
    if (msgs[i].kind === 'callout') callouts.unshift(msgs[i].callout);
    else { text = msgs[i].text; break; }
  }
  const isTail = last.kind === 'callout' || last.kind === 'assistant';
  return { last, question: null, text: isTail ? text : null, callouts: isTail ? callouts : [], ts: last.ts };
}

function markerAsk(marker) {
  return oneLine(marker.ask || marker.name || '', PREVIEW_MAX);
}

function markerFresh(marker, surfaceId, lastPromptTs) {
  if (!marker || !surfaceId) return false;
  const sid = marker.cmux && marker.cmux.surface_id;
  if (!sid || String(sid).toLowerCase() !== String(surfaceId).toLowerCase()) return false;
  const ts = Number(marker.epoch) * 1000;
  return Number.isFinite(ts) && ts > lastPromptTs;
}

function needsYouPreview(reasons) {
  const r = reasons.find((x) => x.text) || reasons[0];
  return r.text ? `Needs you: ${r.text}` : 'Needs you';
}

function statusFor(input) {
  const { lastMsgs = [], events = [], marker = null, toolRunning = false, surfaceId = null, unread = true } = input || {};
  const pct = contextPct(input && input.usage, input && input.model);
  const out = (status, preview) => (pct === undefined ? { status, preview } : { status, preview, contextPct: pct });

  const tail = tailOf(lastMsgs);
  const lastAssistantText = (() => {
    for (let i = lastMsgs.length - 1; i >= 0; i--) if (lastMsgs[i].kind === 'assistant') return lastMsgs[i].text;
    return '';
  })();
  const idlePreview = firstLine(lastAssistantText);

  const lastEnd = newest(events, ['SessionEnd']);
  const lastEvent = events.reduce((m, e) => (e.ts >= m ? e.ts : m), -Infinity);
  if (lastEnd > -Infinity && lastEnd >= lastEvent) return out('idle', idlePreview);

  const lastPrompt = newest(events, ['UserPromptSubmit']);
  const lastStop = newest(events, ['Stop']);
  const lastUserMsg = lastMsgs.reduce((m, x) => (x.kind === 'user' && x.ts > m ? x.ts : m), -Infinity);

  const reasons = [];
  if (tail.question) reasons.push({ text: oneLine(tail.question.text || tail.question.header, PREVIEW_MAX) });
  for (const c of tail.callouts) {
    if (c.type !== 'needs-you') continue;
    const generic = c.title.toLowerCase() === 'needs you';
    reasons.push({ text: oneLine(generic && c.body ? c.body.split('\n')[0] : c.title, PREVIEW_MAX) });
  }
  if (markerFresh(marker, surfaceId, Math.max(lastPrompt, lastUserMsg))) reasons.push({ text: markerAsk(marker) });
  const note = events.filter((e) => e.event === 'Notification' && NEEDS_YOU_NOTES[e.notificationType]
    && e.ts > lastPrompt && e.ts > lastStop).pop();
  if (note) reasons.push({ text: NEEDS_YOU_NOTES[note.notificationType] });
  if (reasons.length) return out('needs-you', needsYouPreview(reasons));

  const lastTurn = Math.max(lastPrompt, lastStop);
  const now = Number.isFinite(input && input.now) ? input.now : Date.now();
  const lastActivity = Math.max(lastEvent, lastUserMsg, ...lastMsgs.map((m) => Number(m.ts) || -Infinity));
  const stale = now - lastActivity > LIMITS.workingMaxMs;      // no Stop ever came: crash / kill -9
  if (stale && (toolRunning || lastPrompt > lastStop)) return out('idle', idlePreview);
  if (toolRunning) {
    let running = toolRunning && typeof toolRunning === 'object' ? toolRunning : null;
    for (let i = lastMsgs.length - 1; !running && i >= 0; i--) {
      if (lastMsgs[i].kind === 'tools') running = (lastMsgs[i].items || []).filter((t) => t.status === 'running').pop() || null;
    }
    return out('working', running ? toolLine(running) : idlePreview);
  }
  if (lastPrompt > lastStop) return out('working', idlePreview);

  if (lastStop > -Infinity && lastStop === lastTurn) {
    const done = tail.callouts.some((c) => c.type === 'done') || (tail.text != null && DONE_LINE.test(tail.text));
    if (unread && done && lastStop > tail.ts) return out('finished', idlePreview);
    return out('your-turn', idlePreview);
  }
  return out('idle', idlePreview);
}

// HMX-216: stand-in hook events from the transcript, for a session with no radar hook events (hooks not
// installed on that Mac, or the session started before they were). The newest human message is the prompt,
// Claude Code's own turn_duration record (thread.turnEndTs) is the Stop. Without them every waiting row
// reads 'idle'. Only used when the event log has nothing for the session: real hook events always win.
function transcriptEvents(lastMsgs, turnEndTs, sessionId) {
  const out = [];
  if (!Number.isFinite(turnEndTs)) return out;   // no turn record (older Claude Code): keep the old answer
  let prompt = -Infinity;
  for (const m of lastMsgs || []) if ((m.kind === 'user' || m.kind === 'peer') && Number(m.ts) > prompt) prompt = Number(m.ts);
  if (prompt > -Infinity) out.push({ event: 'UserPromptSubmit', ts: prompt, sessionId, source: 'transcript' });
  out.push({ event: 'Stop', ts: turnEndTs, sessionId, source: 'transcript' });
  return out;
}

module.exports = { statusFor, transcriptEvents, tailOf, contextPct, contextUsage, contextUsageDelta, CONTEXT_WINDOWS, LIMITS, PREVIEW_MAX };
