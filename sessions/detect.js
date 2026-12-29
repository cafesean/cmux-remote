'use strict';
// p41 session kind detection: does a pane show as a Claude chat, a Codex chat, a plain terminal or a
// browser. Two exports:
//
//   detectKind({surfaceType, foregroundCmd, transcriptPath}) -> 'claude'|'codex'|'terminal'|'browser'
//   foregroundCommand(surface, backend, deps) -> Promise<string|null>   (or EXITED, see below)
//
// Signal per backend:
//   cmux  the tree's per-surface `tty` -> `ps -t <tty>`, foreground process group only. Current cmux
//         builds report `tty: null` for every surface (bridge.js loadTree does not even carry the
//         field), so without a tty the radar hook-event log is the signal: a surface that has a Claude
//         Code hook event under 6 h old (matched on the uuid), and no SessionEnd after it, is running claude.
//         Codex fires no hooks, so on cmux it is only seen when a tty is present.
//   tmux  `#{pane_current_command}`; when that is a runtime (node, bun...) the pane tty is read too
//         and `ps` widens it to the full command line, so `node .../claude` is still claude.
//
// ps, tmux and the event log are injected (deps), so tests never touch a real process table.
const { execFile } = require('child_process');
const path = require('path');

const eventlog = require('../radar/eventlog');
const tmuxCli = require('../lib/tmux-cli');

// Interpreters that front a CLI: for these the script path (not the interpreter) names the program.
const RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno', 'npx', 'bunx', 'tsx', 'python', 'python3']);
// Shells that can lead a foreground group with an agent inside it (hmx k25, see tmuxForeground).
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'login'])   // base() drops a login dash;
const CLAUDE_RE = /^claude(-code)?(\.js|\.mjs|\.cjs)?$/;
const CODEX_RE = /^codex(\.js|\.mjs|\.cjs)?$/;
const CLAUDE_PKG = /@anthropic-ai[\\/]claude-code/;
const CODEX_PKG = /@openai[\\/]codex/;
// Where each agent keeps its transcripts: a hint only, used when the foreground command is unknown.
const CLAUDE_TRANSCRIPT = /[\\/]\.claude[\\/]projects[\\/]|[\\/]\.claude-swap-backup[\\/]sessions[\\/][^\\/]+[\\/]projects[\\/]/;
const CODEX_TRANSCRIPT = /[\\/]\.codex[\\/]sessions[\\/]/;
// p41 D287: Claude Code "Code Mode" pilot builds live under ~/.local/share/claude/pilot/<version>, so the
// program is a bare version number (no 'claude' basename). Matched on the program path from argv only
// (the process env is never read). CODE_MODE_BIN_RE overrides the pattern for other installs.
const CODE_MODE_BIN_DEFAULT = /[\\/]claude[\\/]pilot[\\/]/;
let codeModeMemo = { src: null, re: CODE_MODE_BIN_DEFAULT };
function codeModeRe() {
  const src = process.env.CODE_MODE_BIN_RE || '';
  if (src === codeModeMemo.src) return codeModeMemo.re;
  let re = CODE_MODE_BIN_DEFAULT;
  if (src) { try { re = new RegExp(src); } catch (_) { re = CODE_MODE_BIN_DEFAULT; } }
  codeModeMemo = { src, re };
  return re;
}

const PS_TIMEOUT = 3000;
const TMUX_TIMEOUT = 3000;
// A pane whose newest hook event is older than this is treated as not running claude: a crash or kill
// leaves no SessionEnd, so without a bound a dead pane would read as claude for the whole retention.
const EVENT_LIVE_MS = 6 * 60 * 60 * 1000;
const MAX_EVENT_PAGES = 20;
// D146: what foregroundCommand returns when the pane's newest hook event is a SessionEnd: claude was
// there and has exited, so the shell is in front. Not null ("unknown"): an unknown command falls back
// on the transcript, which an exited claude leaves behind, and the pane would stay a chat forever.
const EXITED = '(agent exited)';

const base = (tok) => path.basename(String(tok).replace(/^-+(?=[a-z])/i, ''));

// p41 D262 (detect any agent harness): other agent CLIs. They stay kind 'terminal' (no
// transcript reader: the terminal view IS their chat: live screen, composer, keys); the session only
// carries `harness` so the app can name it. Program basename -> harness id; npm package -> id.
const HARNESS_BINS = { pi: 'pi', gemini: 'gemini', hermes: 'hermes', opencode: 'opencode', aider: 'aider', goose: 'goose',
  qwen: 'qwen', crush: 'crush', amp: 'amp', droid: 'droid', 'cursor-agent': 'cursor', zylos: 'zylos' };
const HARNESS_PKGS = [[/@mariozechner[\\/]pi-coding-agent/, 'pi'], [/@google[\\/]gemini-cli/, 'gemini'], [/@sourcegraph[\\/]amp/, 'amp'],
  [/opencode-ai/, 'opencode'], [/@qwen-code[\\/]/, 'qwen']];
const binHarness = (tok) => {
  const b = base(tok).replace(/(\.js|\.mjs|\.cjs)$/, '');
  return Object.prototype.hasOwnProperty.call(HARNESS_BINS, b) ? HARNESS_BINS[b] : null;
};
// "node /…/bin/pi --model x" -> 'pi'. Same program rule as kindOfCommand: the first word, or for an
// interpreter its first non-flag word; `vim pi.md` is no harness.
function harnessOf(cmd) {
  const s = String(cmd == null ? '' : cmd).trim();
  if (!s) return null;
  for (const [re, id] of HARNESS_PKGS) if (re.test(s)) return id;
  const words = s.split(/\s+/);
  const first = binHarness(words[0]);
  if (first) return first;
  if (!RUNTIMES.has(base(words[0]))) return null;
  const script = words.slice(1).find((w) => !w.startsWith('-'));
  return (script && binHarness(script)) || null;
}

function programKind(tok) {
  if (codeModeRe().test(String(tok))) return 'claude';
  const b = base(tok);
  if (CLAUDE_RE.test(b)) return 'claude';
  if (CODEX_RE.test(b)) return 'codex';
  return null;
}

// "node /opt/homebrew/bin/claude --model opus" -> 'claude'. Only the program counts: the first word,
// or for an interpreter the first non-flag word after it. `vim claude.md` and `node server.js --claude`
// are terminals.
function kindOfCommand(cmd) {
  const s = String(cmd == null ? '' : cmd).trim();
  if (!s) return null;
  if (CLAUDE_PKG.test(s)) return 'claude';
  if (CODEX_PKG.test(s)) return 'codex';
  const words = s.split(/\s+/);
  const first = programKind(words[0]);
  if (first) return first;
  if (!RUNTIMES.has(base(words[0]))) return 'other';
  const script = words.slice(1).find((w) => !w.startsWith('-'));
  return (script && programKind(script)) || 'other';
}

// D287: true when the command's program (first word, or an interpreter's script) is a Code Mode build.
function isCodeMode(cmd) {
  const s = String(cmd == null ? '' : cmd).trim();
  if (!s) return false;
  const words = s.split(/\s+/);
  const re = codeModeRe();
  if (re.test(words[0])) return true;
  if (!RUNTIMES.has(base(words[0]))) return false;
  const script = words.slice(1).find((w) => !w.startsWith('-'));
  return !!(script && re.test(script));
}

function detectKind(info) {
  const o = info || {};
  if (o.surfaceType === 'browser') return 'browser';
  if (o.foregroundCmd === EXITED) return 'terminal';  // D146: claude exited; its transcript is history
  const k = kindOfCommand(o.foregroundCmd);
  if (k === 'claude' || k === 'codex') return k;
  if (k === 'other') return 'terminal';             // something else is in front: any old transcript is history
  const t = String(o.transcriptPath || '');         // command unknown: fall back on where the transcript lives
  if (CLAUDE_TRANSCRIPT.test(t)) return 'claude';
  if (CODEX_TRANSCRIPT.test(t)) return 'codex';
  return 'terminal';
}

// ---- foreground command ------------------------------------------------------------------------

function run(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 1024 * 1024, env: require('../lib/secrets-stdin').childEnv() }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}
const defaultPs = (args) => run('/bin/ps', args, PS_TIMEOUT);
const defaultTmux = (args) => require('../lib/mem-attribution').withSpawnSite('detect.foreground', () => run(tmuxCli.resolveTmuxBin(process.env.TMUX_BIN || ''),
  ['-S', process.env.TMUX_SOCKET || tmuxCli.defaultSocket(), ...args], TMUX_TIMEOUT));   // HMX216 G: static spawnsBy label

// `ps -t <tty> -o stat=,args=`: the foreground process group is the rows whose stat carries '+'.
// Claude Code shares that group with its MCP children (uv, python...), so no row position is safe:
// any row that is claude/codex wins, else the first row.
async function psForeground(ps, tty) {
  const dev = String(tty || '').replace(/^\/dev\//, '');
  if (!dev) return null;
  let out;
  try { out = await ps(['-t', dev, '-o', 'stat=,args=']); } catch (_) { return null; }
  const rows = [];
  for (const line of String(out || '').split('\n')) {
    const m = /^\s*(\S+)\s+(.*\S)\s*$/.exec(line);
    if (m && m[1].includes('+')) rows.push(m[2]);
  }
  return rows.find((r) => { const k = kindOfCommand(r); return k === 'claude' || k === 'codex'; }) || rows[0] || null;
}

// Every event from `since` on. readEvents pages ascending (MAX_PAGE rows) and flags `more`; stopping at
// the first page would drop the NEWEST events of a busy log, so follow it with since = last ts.
async function readAllEvents(readEvents, since) {
  const all = [];
  let from = since;
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const r = await readEvents({ since: from });
    const evs = (r && r.events) || [];
    all.push(...evs);
    if (!r || !r.more || !evs.length) break;
    const next = evs[evs.length - 1].ts;
    if (!(next > from)) break;                      // no progress: do not spin
    from = next;
  }
  return all;
}

// The newest hook event naming the surface that `accept` takes (default: any), within EVENT_LIVE_MS.
// Match on the uuid; a short ref (`surface:12`) is reused after a cmux restart, so it is used only when
// the surface has no uuid. Shared with sessions/join.js, which asks the same question for a transcript.
async function latestSurfaceEvent(surface, deps, accept) {
  const id = surface.id || surface.ref;
  if (!id) return null;
  const now = (deps.now || Date.now)();
  let events;
  try { events = await readAllEvents(deps.readEvents || eventlog.readEvents, now - EVENT_LIVE_MS); } catch (_) { return null; }
  let last = null;
  for (const ev of events) {
    // p41 D280: an event with no surface id matches the pane whose tmux session holds its tmux pane
    // (surface.tmuxPanes = Set of "<socket>|%N", filled by sessions/routes.js describe).
    const mine = ev.surfaceId ? ev.surfaceId === id
      : !!(surface.tmuxPanes && ev.tmuxPane && surface.tmuxPanes.has(`${ev.tmuxSocket}|${ev.tmuxPane}`));
    if (!mine || now - ev.ts > EVENT_LIVE_MS || (accept && !accept(ev))) continue;
    if (!last || ev.ts >= last.ts) last = ev;
  }
  return last;
}

// Claude Code is "live" on a surface when its newest hook event is recent and not a SessionEnd; a
// SessionEnd newest means it exited (EXITED); no recent event at all is unknown (null).
// HMX-216 pwfix: deps.eventLive (sessions/procs.js hookEventLive) false = the claude that wrote the newest event
// no longer runs: it exited as surely as with a SessionEnd. null (cannot tell) keeps the event's word.
async function eventsForeground(surface, deps) {
  const last = await latestSurfaceEvent(surface, deps);
  if (!last) return null;
  if (last.event === 'SessionEnd') return EXITED;
  if (deps && deps.eventLive) {
    let live = null;
    try { live = await deps.eventLive(last); } catch (_) { live = null; }
    if (live === false) return EXITED;
  }
  return 'claude';
}

async function tmuxForeground(surface, deps) {
  let out;
  try {
    out = await (deps.tmux || defaultTmux)(['display-message', '-p', '-t', surface.id || surface.ref,
      '#{pane_current_command}\x1f#{pane_tty}']);
  } catch (_) { return null; }
  const [cmd, tty] = String(out || '').replace(/\n$/, '').split('\x1f');
  if (!cmd) return null;
  if (RUNTIMES.has(base(cmd))) return (await psForeground(deps.ps || defaultPs, tty)) || cmd;
  if (!SHELLS.has(base(cmd))) return cmd;
  // hmx k25: tmux names only the foreground group's LEADER. A shell that ran `claude` without job control
  // (`zsh -c claude`, a tmux new-session command) keeps claude in its own group, so the pane reads "zsh"
  // while claude runs. Count an agent in that group; anything else leaves the shell's name.
  const fg = await psForeground(deps.ps || defaultPs, tty);
  const k = fg && kindOfCommand(fg);
  return k === 'claude' || k === 'codex' ? fg : cmd;
}

// surface: a loadTree tab ({id, ref, type, tty?}) on cmux, or {id: '%3'} (the pane id) on tmux.
// deps.agentFor (sessions/procs.js, injected by routes) walks tmux and wrapper processes down to a
// claude/codex descendant; when it finds one, that agent is the answer whatever is in front.
// out (optional) gets via: 'screen' (agentFor's D264 screen match), 'events' (the hook-event log), else
// 'foreground' (a process answered, or nothing did): routes names it on the pane-kind line.
async function foregroundCommand(surface, backend, deps, out) {
  const d = deps || {};
  const s = surface || {};
  const o = out || {};
  if (backend !== 'tmux' && backend !== 'cmux') throw new Error(`unknown backend ${JSON.stringify(backend)}`);
  o.via = 'foreground';
  if (d.agentFor) {
    let a = null;
    try { a = await d.agentFor(s); } catch (_) { a = null; }
    if (a && a.args) { if (a.found === 'screen') o.via = 'screen'; return a.args; }
  }
  if (backend === 'tmux') return tmuxForeground(s, d);
  if (s.tty) return psForeground(d.ps || defaultPs, s.tty);
  const ev = await eventsForeground(s, d);
  // HMX-216: an event says claude, but the pane's own process tree runs a shell or another program
  // (deps.nonAgentFront, sessions/procs.js): that program is in front and the events are history.
  if (ev === 'claude' && d.nonAgentFront) {
    let f = null;
    try { f = await d.nonAgentFront(s); } catch (_) { f = null; }
    if (f && f.args) return f.args;
  }
  if (ev != null) o.via = 'events';
  return ev;
}

module.exports = { detectKind, foregroundCommand, kindOfCommand, harnessOf, isCodeMode, latestSurfaceEvent, EXITED };
