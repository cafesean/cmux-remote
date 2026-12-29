'use strict';
// p41 BUG1 — find the agent (claude/codex) a pane is running by walking the process tree, and its
// Claude transcript from the live process itself. Two reasons the older signals miss:
//
//   tmux  A Claude worker runs cmux pane -> `tmux attach` -> (tmux server) pane shell -> claude. The
//         claude process env keeps the CMUX_SURFACE_ID of the pane that CREATED the tmux session, so
//         after a reattach every hook event names a surface that no longer exists; the tmux SESSION
//         env (update-environment) is what follows the reattach. So: surface -> tmux session whose
//         CMUX_SURFACE_ID is that surface -> its active pane pid -> descendant claude/codex.
//   wrap  A wrapper (`cswap`, `bash launch.sh`, `zsh -c ...`) is the pane's own process; claude is a
//         child. The descendant search (bounded by LIMITS) finds it whatever the wrapper is called.
//
// Claude Code writes ~/.claude/sessions/<pid>.json ({sessionId, cwd}) for every live interactive
// process, so a found claude pid gives its transcript: ~/.claude/projects/<slug(cwd)>/<sessionId>.jsonl.
// The caller still runs that path through join.js's containment check before serving it.
//
// ps, tmux and the file read are injected (deps), so tests never touch a real process table.
const { execFile, spawn } = require('child_process');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { kindOfCommand, harnessOf } = require('./detect');
const tmuxCli = require('../lib/tmux-cli');
const tmuxIds = require('../lib/tmux-ids');
const { ansiToGrid } = require('../lib/tmux-grid');
const { redactGrid } = require('../lib/redact-tokens');
const { SWAP } = require('./join');
// HMX216 Story G: static spawnsBy labels (survive the bundled app; see lib/mem-attribution.js withSpawnSite).
const { withSpawnSite: site } = require('../lib/mem-attribution');
const { tmuxAttachTarget } = require('./titles');

// Every limit this module adds (LIMITS.md rows).
const LIMITS = {
  procTreeDepth: 6,          // levels below the pane's own process searched for claude/codex
  procTreeNodes: 512,        // processes visited per search (a fork bomb cannot stall a list call)
  tmuxSessionsMax: 64,       // tmux sessions inspected per socket per request
  psTimeoutMs: 3000,
  tmuxTimeoutMs: 3000,
  sessionFileMaxBytes: 64 * 1024,
  clientAncestorDepth: 32,   // ppid hops from a tmux client up to the cmux app
  // `ps lstart` per pid is cached this long (one spawn per claude pid, not per request). HMX216 r2: config/limits.js poll.
  procStartCacheMs: require('../config/limits').get('poll', 'procStartCacheMs'),
  pidFileSkewMs: 30 * 1000,  // a pid file may predate its process start by this much (clock/rounding) before it is called stale
  tmuxSubmitSettleMs: 150,   // pause between pasted text and Enter (same paste-burst rule as cmuxSend)
  directAgentsMax: 64,       // D238: agents started straight in a cmux pane whose surface id is read per snapshot
  screenMatchCandidates: 16, // D264: env-less tmux clients compared by screen per unmatched cmux surface
  screenMatchMinLines: 3,    // D264: distinctive lines a surface must share with exactly one session
  screenMatchRetryMs: 30 * 1000,   // D264: an unmatched surface is re-read only this often while the candidate set is unchanged
  screenCacheMax: 256,       // D264: remembered surface -> session matches
  codexOpenCacheMs: 2000,    // p46: `lsof -p <codex pid>` is cached this long (one spawn per Codex pid, not per request); lsof output cut at codexOpenMaxBytes
  codexOpenMaxBytes: 256 * 1024,
  envBatchRounds: 3,         // CMUX_SURFACE_ID chains per socket per snapshot when sessions vanish mid-chain; the rest are read alone
  // HMX-216: processes under the cmux app whose env is read to find each pane's own process (nonAgentFront).
  surfaceRootsMax: require('../config/limits').get('paneKind', 'surfaceRootsMax'),
};

// The cmux app's own process (args of the main executable, not its bundled CLI helpers).
const CMUX_APP = /\/cmux\.app\/Contents\/MacOS\/cmux(\s|$)/;

const slugOf = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

function run(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024, env: require('../lib/secrets-stdin').childEnv() }, (err, stdout) => {
      if (err) { err.stdout = String(stdout || ''); return reject(err); }   // HMX216: a cut-short `;` chain keeps what it printed
      resolve(String(stdout));
    });
  });
}
const defaultPsAll = () => site('procs.snapshot.ps', () => run('/bin/ps', ['-axo', 'pid=,ppid=,args='], LIMITS.psTimeoutMs));
// The sockets a cmux-hosted bridge looks on: an explicit TMUX_SOCKET, tmux's default, and the
// cmux-remote state dir the chief-of-staff workers use.
function defaultSockets() {
  const uid = process.getuid ? process.getuid() : 0;
  const out = [process.env.TMUX_SOCKET, tmuxCli.defaultSocket(),
    path.join(os.homedir(), '.local', 'state', 'cmux-remote', `tmux-${uid}`, 'default')].filter(Boolean);
  return [...new Set(out)];
}
const defaultTmux = (socket, args) => run(tmuxCli.resolveTmuxBin(process.env.TMUX_BIN || ''), ['-S', socket, ...args], LIMITS.tmuxTimeoutMs);
const defaultReadFile = async (p) => {
  const fh = await fsp.open(p, 'r');
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(LIMITS.sessionFileMaxBytes), 0, LIMITS.sessionFileMaxBytes, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await fh.close().catch(() => {}); }
};

// ---- process table -------------------------------------------------------------------------------

function parsePs(out) {
  const byPid = new Map();
  const kids = new Map();
  for (const line of String(out || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]); const ppid = Number(m[2]);
    byPid.set(pid, { pid, ppid, args: m[3] });
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  return { byPid, kids };
}

// Breadth-first from rootPid (inclusive): the shallowest claude/codex process wins.
function findAgent(table, rootPid) {
  const root = Number(rootPid);
  if (!table || !Number.isFinite(root)) return null;
  let level = [root];
  let seen = 0;
  for (let depth = 0; depth <= LIMITS.procTreeDepth && level.length; depth++) {
    const next = [];
    for (const pid of level) {
      if (++seen > LIMITS.procTreeNodes) return null;
      const p = table.byPid.get(pid);
      if (p) {
        const k = kindOfCommand(p.args);
        if (k === 'claude' || k === 'codex') return { kind: k, pid, args: p.args };
      }
      for (const c of table.kids.get(pid) || []) next.push(c);
    }
    level = next;
  }
  return null;
}

// ---- tmux ----------------------------------------------------------------------------------------

// Printable: tmux escapes control characters (\x1f) in format output when the locale is not UTF-8,
// which a launchd-started bridge's is not.
const SEP = '|^|';
// HMX216: one tmux call for all sessions' CMUX_SURFACE_ID. Returns { done, failed }: the Set of sessions whose
// env section came back (surfaceId set on each, null when unset) and the session the chain stopped at (or null).
// Each section sits between markers carrying the session's index in `list`, never `#{session_name}`: a
// `display-message -t =NAME` (no colon) resolves no session on tmux 3.x, so the name expanded empty and the
// batch matched nothing (every session then took its own read). The target is `=NAME:` (session NAME's
// current window), so a session gone since list-panes stops the chain right at its own marker.
const ENV_MARK = `${SEP}S${SEP}`;
const ENV_END = `${SEP}E${SEP}`;
async function batchSurfaceIds(tmux, socket, list) {
  const done = new Set();
  if (!list.length) return { done, failed: null };
  const args = [];
  list.forEach((s, i) => {
    if (args.length) args.push(';');
    const t = `=${s.name}:`;
    args.push('display-message', '-p', '-t', t, `${ENV_MARK}${i}`, ';', 'show-environment', '-t', `=${s.name}`,
      ';', 'display-message', '-p', '-t', t, `${ENV_END}${i}`);
  });
  let out = '';
  let ok = true;
  try { out = String(await site('procs.snapshot.env', () => tmux(socket, args)) || ''); } catch (e) { ok = false; out = String((e && e.stdout) || ''); }
  // A section counts only once its end marker printed: a chain cut short inside it proves nothing about it.
  let cur = null;
  let id = null;
  let wid = null;
  let next = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith(ENV_MARK)) {
      const i = Number(line.slice(ENV_MARK.length));
      cur = i === next ? list[i] : null;
      id = null;
      wid = null;
      continue;
    }
    if (line.startsWith(ENV_END)) {
      if (cur && Number(line.slice(ENV_END.length)) === next) { cur.surfaceId = id; cur.workspaceId = wid; done.add(cur); next++; }
      cur = null;
      continue;
    }
    const m = cur && /^CMUX_SURFACE_ID=(\S+)/.exec(line);
    if (m) id = m[1];
    const w = cur && /^CMUX_WORKSPACE_ID=(\S+)/.exec(line);   // p57 H3: a session that had a cmux pane
    if (w) wid = w[1];
  }
  return { done, failed: ok ? null : (list[next] || null) };
}

// Per socket: name -> { created, surfaceId, at }. A session keeps its CMUX_SURFACE_ID for life in practice; it is
// re-read when the session is new or recreated (session_created changed) or the entry is older than the refresh.
const surfaceIdCache = new Map();
const resetSurfaceIdCache = () => surfaceIdCache.clear();

// Fill s.surfaceId for every session on one socket. Steady state: 0 tmux calls between refreshes. A due set is
// read in one chain; a chain cut short goes on from the session after the failing one (bounded rounds); the
// failing session is read alone once and its result (null on failure) is kept until the next refresh.
async function tmuxSurfaceIds(tmux, socket, all, now) {
  const refreshMs = require('../config/limits').get('poll', 'tmuxSurfaceIdRefreshMs');
  let cache = surfaceIdCache.get(socket);
  if (!cache) { cache = new Map(); surfaceIdCache.set(socket, cache); }
  const live = new Set(all.map((s) => s.name));
  for (const k of cache.keys()) if (!live.has(k)) cache.delete(k);
  let due = [];
  for (const s of all) {
    const c = cache.get(s.name);
    if (c && c.created === s.created && now - c.at < refreshMs) { s.surfaceId = c.surfaceId; s.workspaceId = c.workspaceId || null; }
    else due.push(s);
  }
  const keep = (s) => cache.set(s.name, { created: s.created, surfaceId: s.surfaceId || null, workspaceId: s.workspaceId || null, at: now });
  const alone = [];
  for (let round = 0; due.length && round < LIMITS.envBatchRounds; round++) {
    const { done, failed } = await batchSurfaceIds(tmux, socket, due);
    for (const s of done) keep(s);
    if (!failed) { due = due.filter((s) => !done.has(s)); break; }
    alone.push(failed);
    due = due.slice(due.indexOf(failed) + 1).filter((s) => !done.has(s));
  }
  for (const s of due) alone.push(s);   // rounds used up: these are read alone too (bounded by tmuxSessionsMax)
  await Promise.all(alone.map(async (s) => {
    try {
      const env = await site('procs.snapshot.env1', () => tmux(socket, ['show-environment', '-t', `=${s.name}`, 'CMUX_SURFACE_ID']));
      const m = /^CMUX_SURFACE_ID=(\S+)/m.exec(String(env || ''));
      s.surfaceId = m ? m[1] : null;
    } catch (_) { s.surfaceId = null; }
    keep(s);
  }));
}

// Every pane of every session on one socket, plus each session's CMUX_SURFACE_ID and attach count.
async function tmuxSocketState(tmux, socket, now) {
  let out;
  try {
    out = await site('procs.snapshot.panes', () => tmux(socket, ['list-panes', '-a', '-F',
      ['#{session_name}', '#{pane_id}', '#{pane_pid}', '#{pane_active}', '#{window_active}', '#{session_attached}', '#{start_time}', '#{pane_current_path}', '#{session_created}',
        // D188 (appended, so older fixtures still parse): window, foreground command, dead flag
        '#{window_id}', '#{pane_current_command}', '#{pane_dead}'].join(SEP)]));
  } catch (_) { return null; }
  const sessions = new Map();
  for (const line of String(out || '').split('\n')) {
    const f = line.split(SEP);
    if (f.length < 8 || !f[0]) continue;
    let s = sessions.get(f[0]);
    if (!s) {
      if (sessions.size >= LIMITS.tmuxSessionsMax) continue;
      s = { socket, name: f[0], attached: Number(f[5]) || 0, epoch: Number(f[6]) || 0, created: Number(f[8]) || 0, panes: [], surfaceId: null, clientPids: [] };
      sessions.set(f[0], s);
    }
    s.panes.push({ id: f[1], pid: Number(f[2]), active: f[3] === '1' && f[4] === '1', cwd: f[7] || null,
      window: f[9] || null, command: f[10] || null, dead: f[11] === '1' });
  }
  // Client pids per session (`tmux attach` processes): a session whose client descends from the cmux
  // app is shown by that cmux surface (cmux reports no tty, so the process tree is the signal).
  try {
    const cl = await site('procs.snapshot.clients', () => tmux(socket, ['list-clients', '-F', ['#{client_pid}', '#{session_name}'].join(SEP)]));
    for (const line of String(cl || '').split('\n')) {
      const f = line.split(SEP);
      const s = f.length >= 2 && sessions.get(f.slice(1).join(SEP));
      const pid = Number(f[0]);
      if (s && pid > 0) s.clientPids.push(pid);
    }
  } catch (_) { /* no clients / old tmux: attached count still stands */ }
  // HMX216: every session's CMUX_SURFACE_ID from a per-session cache, read in one `;` chain when due (was one
  // show-environment per session per snapshot). The env text is parsed here only, never logged.
  const all = [...sessions.values()];
  await tmuxSurfaceIds(tmux, socket, all, now);
  return all;
}

// One snapshot per request: the process table and every tmux session on every socket.
function snapshot(deps) {
  const d = deps || {};
  const psAll = d.psAll || defaultPsAll;
  const tmux = d.tmuxAt || defaultTmux;
  const sockets = d.tmuxSockets || defaultSockets();
  return Promise.all([
    psAll().then(parsePs, () => null),
    Promise.all(sockets.map((s) => tmuxSocketState(tmux, s, (d.now || Date.now)()))).then((all) => all.flat().filter(Boolean)),
  ]).then(([table, sessions]) => ({ table, sessions }));
}

// Walk ppid from pid (bounded) looking for the cmux app process. One ps table, no spawn per client.
function underCmuxApp(table, pid) {
  let cur = table && table.byPid.get(pid);
  for (let i = 0; cur && i < LIMITS.clientAncestorDepth; i++) {
    if (CMUX_APP.test(cur.args)) return true;
    cur = table.byPid.get(cur.ppid);
  }
  return false;
}

const activePane = (s) => s.panes.find((p) => p.active) || s.panes[0] || null;

// HMX25-01: a cmux surface no tmux session env names, whose own foreground is a tmux attach client
// (`tmux -S <dir>/default attach -t '=NAME'`; cmux titles the tab with that command), shows session
// NAME: a second window opened on a session another surface created. The session counts only when one of
// its clients descends from the cmux app (snapshot ps table; no new process walk) and the socket the
// command names (-S path, -L label, else any) matches. Exactly one such session, else null.
function attachedSession(snap, surface) {
  const t = surface && surface.title && tmuxAttachTarget(surface.title);
  if (!t || !snap || !snap.table) return null;
  const hits = (snap.sessions || []).filter((s) => s.name === t.name
    && (t.socket ? s.socket === t.socket : t.label ? path.basename(String(s.socket)) === t.label : true)
    && (s.clientPids || []).some((pid) => underCmuxApp(snap.table, pid)));
  return hits.length === 1 ? hits[0] : null;
}

// A detached session keeps the CMUX_SURFACE_ID of the last surface that attached it, so two sessions
// can name one surface. The one that surface shows is the attached one; among equals, the newest.
function ownerOf(sessions, surfaceId) {
  let best = null;
  for (const s of sessions || []) {
    if (s.surfaceId !== surfaceId) continue;
    const a = s.attached > 0; const b = best && best.attached > 0;
    if (!best || (a && !b) || (a === b && s.created > best.created)) best = s;
  }
  return best;
}

// HMX25-03: the one order every surface -> tmux session lookup uses (agentFor, tmuxNameFor,
// tmuxKeyTargetFor). D241: the attached client's own CMUX_SURFACE_ID first; then the session env, but not
// for a session whose every cmux-hosted client names another surface (that env is stale: a spawn script's
// pane, a pane from before a reboot); then HMX25-01 attach title. `clients` = clientOwners(snap).
function envOwner(snap, surface, clients) {
  const id = surface && surface.id;
  if (!id || !snap) return null;
  const c = clients && clients.get(String(id).toUpperCase());
  if (c) return c;
  const anon = new Set(((clients && clients.anon) || []).map((x) => x.session));
  const named = new Set(clients ? clients.values() : []);
  const live = (snap.sessions || []).filter((s) => !named.has(s) || anon.has(s));
  return ownerOf(live, id) || attachedSession(snap, surface);
}
// ... then D264's cached screen match (sync; agentFor runs the full screenOwner match itself).
async function surfaceOwner(snap, surface, deps) {
  if (!surface || !surface.id || !snap) return null;
  return envOwner(snap, surface, await clientOwners(snap, deps)) || cachedScreenOwner(snap, surface.id);
}

// ---- the agent a pane runs -----------------------------------------------------------------------

// surface: {id} — a cmux surface uuid (cmux backend) or a tmux pane id `%N` (tmux backend / a
// detached tmux session listed on cmux). -> {kind, pid, args, transcriptPath?, sessionId?} | null
async function agentFor(surface, deps) {
  const d = deps || {};
  const id = surface && surface.id;
  if (!id) return null;
  const snap = await (d.procSnapshot ? d.procSnapshot() : snapshot(d));
  if (!snap || !snap.table) return null;
  let pane = null;
  if (/^%\d+$/.test(id)) {
    for (const s of snap.sessions || []) {
      if (surface.socket && s.socket !== surface.socket) continue;
      pane = s.panes.find((p) => p.id === id) || null;
      if (pane) break;
    }
  } else {
    const owner = envOwner(snap, surface, await clientOwners(snap, d));   // HMX25-03: shared order
    pane = owner ? activePane(owner) : null;
  }
  let rootPid = pane ? pane.pid : surface.pid;
  let agent = rootPid ? findAgent(snap.table, rootPid) : null;
  // D238: no tmux session shows this cmux surface and the tree gave no pid: the agent may run straight
  // in the pane (cmux reports tty null, so ps -t cannot see it).
  if (!rootPid && !/^%\d+$/.test(id)) agent = (await directAgents(snap, d)).get(String(id).toUpperCase()) || null;
  // D264: still nothing: a tmux client with no CMUX_SURFACE_ID at all (cmux restart) may show this surface.
  if (!rootPid && !agent && !/^%\d+$/.test(id)) {
    const owner = await screenOwner(snap, id, d);
    pane = owner ? activePane(owner) : null;
    rootPid = pane ? pane.pid : null;
    agent = rootPid ? findAgent(snap.table, rootPid) : null;
    if (agent) agent = { ...agent, found: 'screen' };   // HMX-216: named on the pane-kind line
  }
  if (!agent && rootPid) agent = findHarness(snap.table, rootPid);   // D262
  if (agent && agent.kind === 'codex') {   // p46: the rollout the Codex process holds open is this pane's own
    const c = await codexTranscriptOf(agent.pid, { ...d, table: snap.table });
    return c ? { ...agent, ...c } : agent;
  }
  if (!agent || agent.kind !== 'claude') return agent;
  const t = await claudeTranscriptOf(agent.pid, d);
  if (t) return { ...agent, ...t };
  // HMX-216: a claude process can run its session in a claude child (measured on a Mac mini: the found
  // claude has no ~/.claude/sessions/<pid>.json, its claude child holds it). Without this the pane joins no
  // transcript and draws as a plain terminal (routes.js k171). The found pid stays the agent's pid.
  for (const c of claudeDescendants(snap.table, agent.pid)) {
    const tc = await claudeTranscriptOf(c, d);
    if (tc) return { ...agent, ...tc };
  }
  return agent;
}

// Claude-kind descendants of pid, breadth-first, within the same bounds as findAgent.
function claudeDescendants(table, pid) {
  const out = [];
  let level = [Number(pid)];
  let seen = 0;
  for (let depth = 1; depth <= LIMITS.procTreeDepth && level.length; depth++) {
    const next = [];
    for (const p of level) for (const c of table.kids.get(p) || []) next.push(c);
    for (const c of next) {
      if (++seen > LIMITS.procTreeNodes) return out;
      const row = table.byPid.get(c);
      if (row && kindOfCommand(row.args) === 'claude') out.push(c);
    }
    level = next;
  }
  return out;
}

// ---- tmux sessions shown by a cmux pane, named by their client (D241) ------------------------------
//
// After a power loss the workers came back in tmux and cmux re-attached them from new
// panes. The tmux SESSION env still held the CMUX_SURFACE_ID of a pane from before the reboot (0 of 20
// matched a live pane), so every pane showed as a plain terminal. The `tmux attach` client runs inside the
// live pane, so its own env carries that pane's id. Only clients under the cmux app are read; one env read
// per shared snapshot; only that one variable is kept, nothing is logged.
const clientCache = new WeakMap();
function clientOwners(snap, deps) {
  let p = clientCache.get(snap);
  if (!p) {
    p = scanClientOwners(snap, deps || {}).catch(() => new Map());
    clientCache.set(snap, p);
  }
  return p;
}

async function scanClientOwners(snap, d) {
  const out = new Map();
  const table = snap && snap.table;
  if (!table) return out;
  const bySession = new Map();
  for (const s of snap.sessions || []) {
    for (const pid of s.clientPids || []) {
      if (bySession.size >= LIMITS.directAgentsMax) break;
      if (underCmuxApp(table, pid)) bySession.set(pid, s);
    }
  }
  if (!bySession.size) return out;
  const text = await (d.psEnv || defaultPsEnv)([...bySession.keys()]);
  // D264: a client under the cmux app whose env carries NO surface id (cmux restarted and its re-attach
  // shell lost CMUX_SURFACE_ID / CMUX_PANEL_ID) names no pane; screenOwner matches it by screen instead.
  const anon = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s/.exec(line);
    const s = m && bySession.get(Number(m[1]));
    if (!s) continue;
    const e = SURFACE_ENV.exec(line);
    if (e) out.set(e[1].toUpperCase(), s);
    else anon.push({ clientPid: Number(m[1]), session: s });
  }
  out.anon = anon;
  return out;
}

// ---- tmux sessions shown by a cmux pane, matched by screen (D264) ---------------------------------
//
// A chief SIGTERMed a hung cmux.app and re-attached every tmux worker from new panes.
// Those clients carried CMUX_TAB_ID / CMUX_WORKSPACE_ID but no CMUX_SURFACE_ID, so neither the session
// env (update-environment unset it) nor the client env (D241) named a pane, cmux's own process
// attribution is env-based too, and every worker pane fell back to the narrow Terminal view.
// What still ties a cmux surface to its tmux session is what it SHOWS: the attach client paints that
// session's active pane. So, only for a cmux surface nothing else claims and only against clients with
// no surface id, compare the surface's screen with each candidate's `capture-pane` (visible rows,
// read-only). A line counts only when it is distinctive (has a letter or digit, >= 4 chars) and appears
// in exactly ONE candidate's capture; the match needs LIMITS.screenMatchMinLines such lines and no
// rival with a third as many. The match is remembered for as long as that client pid stays attached
// (one screen read per surface), and a miss is retried only when the candidate set changes or after
// LIMITS.screenMatchRetryMs. No match -> null: the surface stays a terminal, as before.
const screenCache = new Map();   // SURFACE (upper) -> {socket, name, clientPid}
const screenMiss = new Map();    // SURFACE (upper) -> {sig, until}
const distinctive = (line) => {
  const t = String(line || '').trim();
  return t.length >= 4 && /[A-Za-z0-9]/.test(t) ? t : null;
};
function lineSet(lines) {
  const out = new Set();
  for (const l of lines || []) { const t = distinctive(l); if (t) out.add(t); }
  return out;
}
// surface lines vs candidate captures (arrays of lines) -> index of the single matching capture, or -1.
function matchScreen(surfaceLines, captures, minLines) {
  const min = minLines || LIMITS.screenMatchMinLines;
  const sets = captures.map(lineSet);
  const score = sets.map(() => 0);
  for (const t of lineSet(surfaceLines)) {
    let hit = -1; let n = 0;
    for (let i = 0; i < sets.length; i++) if (sets[i].has(t)) { hit = i; n++; }
    if (n === 1) score[hit]++;
  }
  let best = -1; let second = 0;
  for (let i = 0; i < score.length; i++) {
    if (best < 0 || score[i] > score[best]) { if (best >= 0) second = Math.max(second, score[best]); best = i; }
    else second = Math.max(second, score[i]);
  }
  if (best < 0 || score[best] < min || score[best] < 3 * second) return -1;
  return best;
}
// A render_grid (cmux row_spans or the bridge's spans) -> one string per row, spans placed at their column.
function gridLines(grid) {
  const spans = (grid && (grid.row_spans || grid.spans)) || [];
  const rows = new Map();
  for (const sp of spans) {
    const text = String((sp && sp.text) || '');
    let cells = rows.get(sp.row);
    if (!cells) { cells = []; rows.set(sp.row, cells); }
    const col = Number(sp.column) || 0;
    for (let i = 0; i < text.length; i++) cells[col + i] = text[i];
  }
  return [...rows.keys()].sort((a, b) => a - b).map((r) => Array.from(rows.get(r), (c) => (c === undefined ? ' ' : c)).join(''));
}
async function paneText(tmux, s) {
  const p = activePane(s);
  if (!p) return [];
  try { return String(await site('procs.paneText', () => tmux(s.socket, ['capture-pane', '-p', '-t', p.id])) || '').split('\n'); } catch (_) { return []; }
}
// The cached match for a surface when its client is still attached to that session (sync: snapshot only).
function cachedScreenOwner(snap, id) {
  const hit = screenCache.get(String(id).toUpperCase());
  if (!hit || !snap) return null;
  return (snap.sessions || []).find((s) => s.socket === hit.socket && s.name === hit.name && (s.clientPids || []).includes(hit.clientPid)) || null;
}
async function screenOwner(snap, id, d) {
  if (!d || !d.surfaceLines || !snap || !snap.table) return null;
  const key = String(id).toUpperCase();
  const anon = (await clientOwners(snap, d)).anon || [];
  // HMX-216: a pane whose own process tree runs a shell or another program (no tmux client) shows no tmux
  // session, whatever lines its screen shares with one (a Password: pane matched a claude session).
  if (anon.length && await frontIn(snap, key, d)) { screenCache.delete(key); return null; }
  const hit = screenCache.get(key);
  if (hit) {
    const a = anon.find((x) => x.clientPid === hit.clientPid && x.session.name === hit.name && x.session.socket === hit.socket);
    if (a) return a.session;
    screenCache.delete(key);
  }
  if (!anon.length) return null;
  const claimed = new Set();
  for (const [k, v] of screenCache) if (k !== key) claimed.add(v.clientPid);
  const cands = anon.filter((a) => !claimed.has(a.clientPid)).slice(0, LIMITS.screenMatchCandidates);
  if (!cands.length) return null;
  const sig = cands.map((a) => a.clientPid).sort((x, y) => x - y).join(',');
  const now = Date.now();
  const miss = screenMiss.get(key);
  if (miss && miss.sig === sig && miss.until > now) return null;
  let lines = null;
  try { lines = await d.surfaceLines(id); } catch (_) { lines = null; }
  const tmux = d.tmuxAt || defaultTmux;
  const caps = lines && lines.length ? await Promise.all(cands.map((a) => paneText(tmux, a.session))) : [];
  const i = caps.length ? matchScreen(lines, caps) : -1;
  if (screenMiss.size > LIMITS.screenCacheMax) screenMiss.clear();
  if (i < 0) { screenMiss.set(key, { sig, until: now + LIMITS.screenMatchRetryMs }); return null; }
  screenMiss.delete(key);
  if (screenCache.size >= LIMITS.screenCacheMax) screenCache.clear();
  const a = cands[i];
  screenCache.set(key, { socket: a.session.socket, name: a.session.name, clientPid: a.clientPid });
  return a.session;
}
const resetScreenCache = () => { screenCache.clear(); screenMiss.clear(); };

// ---- what a cmux pane's own process runs (HMX-216) -----------------------------------------------
//
// A pane waiting at a shell's Password: prompt flipped between the terminal view and a Claude thread: a hook
// event under 6 h old (detect.js), the D279 hold (routes.js) and a D264 screen match each said "claude"
// while no claude ran in it, because cmux reports tty null and none of them saw the pane itself. Each cmux
// pane is a process under the cmux app (login -> shell) whose env carries that pane's CMUX_SURFACE_ID, and
// its process tree says what runs there. No claude/codex and no tmux client anywhere in that tree = a shell
// or another program is in front: nonAgentFront returns it, and the pane is a terminal. A tree with an agent
// or a tmux client (it shows a pane elsewhere), a tree past the bounds, or a pane whose process is not found
// (D264: env lost after a cmux restart) = null: the older rules decide, unchanged. Asked only where one of
// those rules would say claude; one env read per shared snapshot; only that variable is kept, nothing logged.
const TMUX_CLIENT = (args) => path.basename(String(args).trim().split(/\s+/)[0] || '') === 'tmux';
const rootCache = new WeakMap();
function surfaceRoots(snap, deps) {
  let p = rootCache.get(snap);
  if (!p) {
    p = scanSurfaceRoots(snap, deps || {}).catch(() => new Map());
    rootCache.set(snap, p);
  }
  return p;
}
async function scanSurfaceRoots(snap, d) {
  const out = new Map();
  const table = snap && snap.table;
  if (!table || !table.byPid) return out;
  const depth = new Map();   // pid -> 1 (child of the cmux app) | 2 (its child)
  for (const [pid, p] of table.byPid) {
    if (!CMUX_APP.test(p.args)) continue;
    for (const c of table.kids.get(pid) || []) {
      depth.set(c, 1);
      for (const g of table.kids.get(c) || []) if (!depth.has(g)) depth.set(g, 2);
    }
  }
  const pids = [...depth.keys()].slice(0, LIMITS.surfaceRootsMax);
  if (!pids.length) return out;
  const text = await (d.psEnv || defaultPsEnv)(pids);
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s/.exec(line);
    const e = m && depth.has(Number(m[1])) && SURFACE_ENV.exec(line);
    if (!e) continue;
    const id = e[1].toUpperCase(); const pid = Number(m[1]);
    if (!out.has(id) || depth.get(pid) < depth.get(out.get(id))) out.set(id, pid);
  }
  return out;
}
// The pane's own tree from root (bounded): null when an agent or a tmux client is in it, else its deepest process.
function frontOf(table, root) {
  let front = null;
  let level = [root];
  let seen = 0;
  for (let depth = 0; level.length; depth++) {
    if (depth > LIMITS.procTreeDepth) return null;
    const next = [];
    let first = true;
    for (const pid of level) {
      if (++seen > LIMITS.procTreeNodes) return null;
      const p = table.byPid.get(pid);
      if (!p) continue;
      const k = kindOfCommand(p.args);
      if (k === 'claude' || k === 'codex' || TMUX_CLIENT(p.args)) return null;
      if (first) { front = p; first = false; }
      for (const c of table.kids.get(pid) || []) next.push(c);
    }
    level = next;
  }
  return front ? { pid: front.pid, args: front.args } : null;
}
async function frontIn(snap, key, d) {
  const table = snap && snap.table;
  if (!table || !table.byPid) return null;
  const root = (await surfaceRoots(snap, d)).get(key);
  return root ? frontOf(table, root) : null;
}
// surface: {id} a cmux surface uuid -> {pid, args} of the program in front when no agent runs in the pane, else null.
async function nonAgentFront(surface, deps) {
  const d = deps || {};
  const id = surface && surface.id;
  if (!id || /^%\d+$/.test(id)) return null;
  const snap = await (d.procSnapshot ? d.procSnapshot() : snapshot(d));
  return frontIn(snap, String(id).toUpperCase(), d);
}

// ---- does the claude that wrote a hook event still run (HMX-216 pwfix) -----------------------------
//
// nonAgentFront needs the pane's own env, and macOS hides the env of login -> -zsh panes from ps -E, so on a
// real Mac it never answers and an old hook event kept a shell at a Password: prompt a 'claude' pane. Without
// reading any env: an event that names its claude (claudePid, radar/hook-receiver.js) counts while that pid
// runs a claude/codex; an older event without it counts while a live claude's ~/.claude/sessions/<pid>.json
// (or a cswap account's) holds its session. true / false, or null when the snapshot or the pid files cannot be
// read (the event rule stays as it was). One pid-file scan per shared snapshot.
const liveSessionCache = new WeakMap();
const isAgentProc = (p) => { const k = p && kindOfCommand(p.args); return k === 'claude' || k === 'codex'; };
function liveSessionIds(snap, d) {
  let p = liveSessionCache.get(snap);
  if (!p) {
    p = scanLiveSessionIds(snap, d).catch(() => null);
    liveSessionCache.set(snap, p);
  }
  return p;
}
async function scanLiveSessionIds(snap, d) {
  const home = d.home || os.homedir();
  const rd = d.readdir || ((p) => fsp.readdir(p));
  const dirs = [path.join(home, '.claude', 'sessions')];
  try {
    const base = path.join(home, ...SWAP.dir);
    for (const n of (await rd(base)).slice(0, SWAP.maxAccounts)) dirs.push(path.join(base, n, 'sessions'));
  } catch (_) { /* no swap dirs */ }
  const ids = new Set();
  let readable = false;
  for (const dir of dirs) {
    let names;
    try { names = await rd(dir); readable = true; } catch (_) { continue; }
    for (const n of names) {
      const m = /^(\d+)\.json$/.exec(n);
      if (!m || !isAgentProc(snap.table.byPid.get(Number(m[1])))) continue;
      let j;
      try { j = JSON.parse(await (d.readFile || defaultReadFile)(path.join(dir, n))); } catch (_) { continue; }
      if (j && Number(j.pid) === Number(m[1]) && typeof j.sessionId === 'string') ids.add(j.sessionId);
    }
  }
  return readable ? ids : null;
}
async function hookEventLive(ev, deps) {
  const d = deps || {};
  if (!ev) return null;
  const snap = await (d.procSnapshot ? d.procSnapshot() : snapshot(d));
  const table = snap && snap.table;
  if (!table || !table.byPid || !table.byPid.size) return null;
  const pid = Number(ev.claudePid);
  if (Number.isInteger(pid) && pid > 1) return isAgentProc(table.byPid.get(pid));
  if (typeof ev.sessionId !== 'string') return null;
  const ids = await liveSessionIds(snap, d);
  return ids ? ids.has(ev.sessionId) : null;
}

// ---- agents started straight in a cmux pane (D238) -----------------------------------------------
//
// p41 D262: no claude/codex under rootPid -> the shallowest other agent CLI (pi, gemini, hermes…), same walk.
function findHarness(table, rootPid) {
  const root = Number(rootPid);
  if (!table || !Number.isFinite(root)) return null;
  let level = [root];
  let seen = 0;
  for (let depth = 0; depth <= LIMITS.procTreeDepth && level.length; depth++) {
    const next = [];
    for (const pid of level) {
      if (++seen > LIMITS.procTreeNodes) return null;
      const p = table.byPid.get(pid);
      const h = p && harnessOf(p.args);
      if (h) return { kind: 'terminal', harness: h, pid, args: p.args };
      for (const c of table.kids.get(pid) || []) next.push(c);
    }
    level = next;
  }
  return null;
}

// A chief started directly in a cmux pane (no tmux) showed as a plain terminal. cmux
// reports tty null for every surface and a session without the radar hooks fires no hook events, so
// neither older signal sees it. The agent process itself carries the CMUX_SURFACE_ID cmux exported into
// that pane. Only agents whose parent chain reaches the cmux app qualify: a tmux-hosted agent (parent =
// tmux server) keeps the surface id of the pane that CREATED its session, stale after a reattach (BUG1).
// The process env is read in memory; only that one variable is kept and nothing is logged.
const SURFACE_ENV = /(?:^|\s)CMUX_SURFACE_ID=([0-9A-Fa-f-]{36})(?=\s|$)/;
const defaultPsEnv = (pids) => run('/bin/ps', ['-E', '-ww', '-o', 'pid=,command=', '-p', pids.join(',')], LIMITS.psTimeoutMs);

function agentAbove(table, ppid) {
  let cur = table.byPid.get(ppid);
  for (let i = 0; cur && i < LIMITS.clientAncestorDepth; i++) {
    const k = kindOfCommand(cur.args);
    if (k === 'claude' || k === 'codex') return true;
    cur = table.byPid.get(cur.ppid);
  }
  return false;
}

// One scan per snapshot (routes share a snapshot for LIMITS.procSnapshotTtlMs): surface id -> agent.
const directCache = new WeakMap();
function directAgents(snap, deps) {
  let p = directCache.get(snap);
  if (!p) {
    p = scanDirectAgents(snap, deps || {}).catch(() => new Map());
    directCache.set(snap, p);
  }
  return p;
}

async function scanDirectAgents(snap, d) {
  const out = new Map();
  const table = snap && snap.table;
  if (!table) return out;
  const cands = new Map();
  for (const [pid, p] of table.byPid) {
    if (cands.size >= LIMITS.directAgentsMax) break;
    const kind = kindOfCommand(p.args);
    if (kind !== 'claude' && kind !== 'codex') continue;
    if (agentAbove(table, p.ppid) || !underCmuxApp(table, pid)) continue;   // a child agent, or tmux-hosted
    cands.set(pid, { kind, pid, args: p.args });
  }
  if (!cands.size) return out;
  const text = await (d.psEnv || defaultPsEnv)([...cands.keys()]);
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s/.exec(line);
    const c = m && cands.get(Number(m[1]));
    const s = c && SURFACE_ENV.exec(line);
    if (!s) continue;
    const key = s[1].toUpperCase();
    const prev = out.get(key);
    if (!prev || c.pid > prev.pid) out.set(key, c);
  }
  return out;
}

// ~/.claude/sessions/<pid>.json -> {sessionId, transcriptPath}. The file names the pid it was written
// for; a mismatch (a recycled pid's stale file) is ignored.
async function claudeTranscriptOf(pid, deps) {
  const d = deps || {};
  const home = d.home || os.homedir();
  // ~/.claude plus each `cswap run` account dir (its CLAUDE_CONFIG_DIR); the process env is never read.
  // Config: join.SWAP (dir, maxAccounts). The pid file is validated and the newest valid one wins, so a
  // stale file left by a recycled pid in some other config dir cannot bind the wrong transcript.
  const configDirs = [path.join(home, '.claude')];
  try {
    const base = path.join(home, ...SWAP.dir);
    for (const n of (await (d.readdir || ((p) => fsp.readdir(p)))(base)).slice(0, SWAP.maxAccounts)) configDirs.push(path.join(base, n));
  } catch (_) { /* no swap dirs */ }
  let procStart = null;
  try { procStart = await (d.procStartMs || defaultProcStartMs)(pid); } catch (_) { procStart = null; }
  let best = null;
  for (const cfg of configDirs) {
    let j;
    try { j = JSON.parse(await (d.readFile || defaultReadFile)(path.join(cfg, 'sessions', `${Number(pid)}.json`))); } catch (_) { continue; }
    if (!j || Number(j.pid) !== Number(pid) || typeof j.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(j.sessionId) || typeof j.cwd !== 'string') continue;
    const at = Number(j.startedAt) || 0;
    if (procStart && at && at < procStart - LIMITS.pidFileSkewMs) continue;   // written before this process began: a recycled pid's leftover
    if (!best || at > best.at) best = { at, sessionId: j.sessionId, transcriptPath: path.join(cfg, 'projects', slugOf(j.cwd), `${j.sessionId}.jsonl`) };
  }
  return best ? { sessionId: best.sessionId, transcriptPath: best.transcriptPath } : null;
}
// p46: a Codex process keeps its session rollout open for the life of the session (measured on Mac x, Codex
// 0.154: `lsof -p <pid>` lists ~/.codex/sessions/YYYY/MM/DD/rollout-<start>-<uuid>.jsonl open read/write).
// That open file is the pane's own rollout, with no working-directory guess. Only names under the real
// ~/.codex/sessions are accepted; the newest name wins when a process holds several (a resumed session).
// -> {sessionId, transcriptPath} | null (not open yet, lsof refused, or a name that is not a rollout).
const ROLLOUT_NAME = /(?:^|\/)rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const codexOpenCache = new Map();
function defaultCodexOpenFiles(pids) {
  // lsof exits 1 when it could not stat some descriptor; its stdout is still the answer, so keep it on error.
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-nP', '-p', [].concat(pids).map((x) => String(Number(x))).join(','), '-Fn'], { timeout: LIMITS.psTimeoutMs, maxBuffer: 4 * 1024 * 1024, env: require('../lib/secrets-stdin').childEnv() },
      (_err, stdout) => resolve(String(stdout || '').slice(0, LIMITS.codexOpenMaxBytes).split('\n').filter((l) => l[0] === 'n').map((l) => l.slice(1))));
  });
}
// The agent a pane runs is often the `codex` node wrapper; the Rust binary under it holds the rollout. So the
// wrapper and its codex-kind descendants are asked together (one lsof, bounded by procTreeDepth/Nodes).
function codexFamily(table, pid) {
  const out = [Number(pid)];
  if (!table) return out;
  let level = [Number(pid)];
  let seen = 0;
  for (let depth = 0; depth < LIMITS.procTreeDepth && level.length; depth++) {
    const next = [];
    for (const q of level) for (const c of table.kids.get(q) || []) {
      if (++seen > LIMITS.procTreeNodes) return out;
      const p = table.byPid.get(c);
      if (p && kindOfCommand(p.args) === 'codex') out.push(c);
      next.push(c);
    }
    level = next;
  }
  return out;
}
async function codexTranscriptOf(pid, deps) {
  const d = deps || {};
  const home = d.home || os.homedir();
  const key = Number(pid);
  const hit = d.codexOpenFiles ? null : codexOpenCache.get(key);
  if (hit && Date.now() - hit.at < LIMITS.codexOpenCacheMs) return hit.v;
  let names = [];
  try { names = await (d.codexOpenFiles || defaultCodexOpenFiles)(codexFamily(d.table, key)); } catch (_) { names = []; }
  const root = path.join(home, '.codex', 'sessions') + path.sep;
  let best = null;
  for (const n of names) {
    if (typeof n !== 'string' || !path.isAbsolute(n) || !n.startsWith(root) || n.includes('..')) continue;
    const m = ROLLOUT_NAME.exec(n);
    if (m && (!best || path.basename(n) > path.basename(best.transcriptPath))) best = { sessionId: m[1], transcriptPath: n };
  }
  if (!d.codexOpenFiles) {
    if (codexOpenCache.size > 256) codexOpenCache.clear();
    codexOpenCache.set(key, { at: Date.now(), v: best });
  }
  return best;
}
// `ps -o lstart=` of the live pid -> epoch ms (null when unknown: the check then does not apply).
const startCache = new Map();
async function defaultProcStartMs(pid) {
  const hit = startCache.get(pid);
  if (hit && Date.now() - hit.at < LIMITS.procStartCacheMs) return hit.ms;
  if (startCache.size > 256) startCache.clear();
  const ms = await psStartMs(pid);
  startCache.set(pid, { at: Date.now(), ms });
  return ms;
}
async function psStartMs(pid) {
  const out = await run('/bin/ps', ['-o', 'lstart=', '-p', String(Number(pid))], LIMITS.psTimeoutMs);
  const t = Date.parse(String(out).trim());
  return Number.isFinite(t) ? t : null;
}

// The tmux session name a surface lives in: a pane id `%N`, or a cmux surface id (its attached
// owner session). null when not tmux-hosted.
// HMX25-03: async; same order as agentFor (surfaceOwner). deps: {psEnv} as agentFor (one env read per snapshot).
async function tmuxNameFor(snap, surface, deps) {
  const id = surface && surface.id;
  if (!id || !snap || !snap.sessions) return null;
  if (/^%\d+$/.test(id)) {
    for (const s of snap.sessions) {
      if (surface.socket && s.socket !== surface.socket) continue;
      if (s.panes.some((p) => p.id === id)) return s.name;
    }
    return null;
  }
  const o = await surfaceOwner(snap, surface, deps);
  return o ? o.name : null;
}

// tmux sessions running an agent that no cmux surface in `liveIds` shows (detached, or whose cmux
// pane was closed): a cmux host lists them too, so a worker or chief living only in tmux is not lost.
async function orphanTmuxTabs(liveIds, deps) {
  const snap = await (deps && deps.procSnapshot ? deps.procSnapshot() : snapshot(deps));
  if (!snap || !snap.table) return [];
  const out = [];
  for (const s of snap.sessions || []) {
    if (s.surfaceId && liveIds.has(s.surfaceId) && ownerOf(snap.sessions, s.surfaceId) === s) continue;   // shown by that cmux pane
    // Attached by a cmux surface (a client process descends from the cmux app): that surface is the row.
    if ((s.clientPids || []).some((pid) => underCmuxApp(snap.table, pid))) continue;
    const p = activePane(s);
    if (!p || !findAgent(snap.table, p.pid)) continue;
    const n = Number(String(p.id).slice(1));
    out.push({ id: tmuxIds.mint('surface', s.epoch, n), ref: p.id, title: s.name, type: 'terminal', tmuxPane: p.id, tmuxSocket: s.socket });
  }
  return out;
}

// ---- p57 H3: the health `panes` check and its auto re-link -----------------------------------------
//
// After a cmux restart the re-attached tmux clients carry no CMUX_SURFACE_ID, and the session env still names
// the dead pane, so every Claude pane draws as a terminal. unlinkedPanes finds the tmux sessions that run
// claude, are shown by a cmux-app client, and that no live surface links to (neither the session env nor a
// client env names a live surface). For each, the live surface that shows it (attach title, or the D264
// screen match) is its re-link target. live = [{ id, title, workspace }] (the cmux tree tabs).
// -> [{ socket, name, hadPane, surface: id|null, workspace: id|null }]
const up = (x) => String(x || '').toUpperCase();
async function unlinkedPanes(live, deps) {
  const d = deps || {};
  const snap = await (d.procSnapshot ? d.procSnapshot() : snapshot(d));
  if (!snap || !snap.table) return [];
  const tabs = (live || []).filter((t) => t && t.id);
  const liveIds = new Set(tabs.map((t) => up(t.id)));
  let clients;
  try { clients = await clientOwners(snap, d); } catch (_) { clients = new Map(); }
  const linked = new Set();
  const claimed = new Set();   // live surfaces some session already answers to
  for (const s of snap.sessions || []) {
    if (s.surfaceId && liveIds.has(up(s.surfaceId)) && ownerOf(snap.sessions, s.surfaceId) === s) { linked.add(s); claimed.add(up(s.surfaceId)); }
  }
  for (const [k, s] of clients) if (liveIds.has(up(k))) { linked.add(s); claimed.add(up(k)); }
  const found = [];
  for (const s of snap.sessions || []) {
    if (linked.has(s)) continue;
    if (!(s.clientPids || []).some((pid) => underCmuxApp(snap.table, pid))) continue;   // detached: a tmux-only row, not a lost link
    const p = activePane(s);
    const a = p ? findAgent(snap.table, p.pid) : null;
    if (!a || a.kind !== 'claude') continue;
    found.push({ socket: s.socket, name: s.name, hadPane: !!(s.surfaceId || s.workspaceId), surface: null, workspace: null, session: s });
  }
  if (!found.length) return [];
  // The live surface that shows each one: unclaimed tabs only, attach title first, then the screen match.
  for (const t of tabs) {
    if (claimed.has(up(t.id))) continue;
    let owner = attachedSession(snap, t);
    if (!owner) { try { owner = await screenOwner(snap, t.id, d); } catch (_) { owner = null; } }
    const f = owner && found.find((x) => x.session === owner && !x.surface);
    if (f) { f.surface = t.id; f.workspace = t.workspace || null; }
  }
  return found.map(({ session, ...rest }) => rest);
}

// Re-link: write the live pane's ids into the tmux session env (Bridge-owned state, D3), all four as the tools:cmux
// reattach rule does: CMUX_SURFACE_ID and CMUX_PANEL_ID = the live surface, CMUX_TAB_ID and CMUX_WORKSPACE_ID = its
// workspace (cmux exports panel = surface and tab = workspace into a pane). Only sessions that HAD a pane and whose live
// pane was found; never opens or closes a cmux pane, never sends keys. One log line per fix.
// -> number of sessions re-linked.
async function relinkPanes(found, deps) {
  const d = deps || {};
  const tmux = d.tmuxAt || defaultTmux;
  const log = d.log || (() => {});
  let n = 0;
  for (const f of found || []) {
    if (!f || !f.hadPane || !f.surface || !f.socket || !f.name) continue;
    const t = `=${f.name}`;   // exact-name target; passed as one argv entry (no shell), so no zsh EQUALS expansion
    const ids = [['CMUX_SURFACE_ID', f.surface], ['CMUX_PANEL_ID', f.surface], ['CMUX_TAB_ID', f.workspace], ['CMUX_WORKSPACE_ID', f.workspace]];
    if (!f.workspace) continue;   // all four ids or none: a half-written identity routes hooks wrong
    const args = [];
    for (const [k, v] of ids) { if (args.length) args.push(';'); args.push('set-environment', '-t', t, k, String(v)); }
    try {
      await site('procs.relink', () => tmux(f.socket, args));
      const c = surfaceIdCache.get(f.socket);
      if (c) c.delete(f.name);   // next snapshot re-reads this session's env
      n++;
      log(`health panes relink session=${f.name} ok`);
    } catch (_) { log(`health panes relink session=${f.name} fail`); }
  }
  return n;
}

// A minted tmux-only surface id (orphanTmuxTabs) -> {socket, pane} when that pane still exists on a
// server with the id's epoch; anything else (a cmux uuid, a stale id) -> null.
async function tmuxTargetFor(surfaceId, deps) {
  const p = tmuxIds.parse(surfaceId);
  if (!p || p.kind !== 4) return null;
  const snap = await (deps && deps.procSnapshot ? deps.procSnapshot() : snapshot(deps));
  for (const s of (snap && snap.sessions) || []) {
    if (!tmuxIds.sameEpoch(p.epoch, s.epoch)) continue;
    const pane = s.panes.find((x) => x.id === `%${p.n}`);
    if (pane) return { socket: s.socket, pane: pane.id, session: s.name };
  }
  return null;
}

// p41 D140 (tapping allow did not work: Claude got a REJECT): a cmux pane that shows an ATTACHED tmux
// session gets keys through cmux -> terminal -> `tmux attach`, where an arrow is ESC [ B. With tmux escape-time
// 10 ms, a busy Mac writes those bytes >10 ms apart and tmux delivers a lone Escape = Claude's "No". KEYS for such
// a pane go straight to that session's active pane with `tmux send-keys <Name>` (one atomic key). Text is not
// routed here (its path is unchanged). Minted tmux-only ids keep tmuxTargetFor.
async function tmuxKeyTargetFor(surfaceId, deps, title) {
  const minted = await tmuxTargetFor(surfaceId, deps);
  if (minted) return minted;
  if (!surfaceId || /^%\d+$/.test(surfaceId)) return null;
  const snap = await (deps && deps.procSnapshot ? deps.procSnapshot() : snapshot(deps));
  const o = await surfaceOwner(snap, { id: surfaceId, title }, deps);   // HMX25-03: same order as agentFor
  if (!o || !(o.attached > 0)) return null;
  const pane = activePane(o);
  return pane ? { socket: o.socket, pane: pane.id, session: o.name } : null;
}

// Type into a tmux pane the way lib/tmux-cli.js verbSend does (load-buffer + paste-buffer, bracketed
// for multi-line or long text, D163), then Enter after a settle; or press one KEYMAP key. argv only, no shell.
function tmuxRun(socket, args, input) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(tmuxCli.resolveTmuxBin(process.env.TMUX_BIN || ''), ['-S', socket, ...args], { stdio: ['pipe', 'ignore', 'pipe'], env: require('../lib/secrets-stdin').childEnv() }); } catch (e) { return resolve({ code: -1, dispatched: false, detail: String(e.message) }); }
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), LIMITS.tmuxTimeoutMs);
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, dispatched: child.pid !== undefined, detail: String(e.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, dispatched: true, detail: err.slice(0, 200) }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}
// opts: {text, submit} or {press: '<KEYMAP name>'}
async function tmuxSend(target, opts, deps) {
  const run = (deps && deps.tmuxRun) || tmuxRun;
  const o = opts || {};
  if (o.press) {
    const mapped = tmuxCli.KEYMAP[String(o.press).toLowerCase()];
    if (!mapped) return { error: 'bad_key' };
    const r = await run(target.socket, ['send-keys', '-t', target.pane, mapped]);
    return r.code === 0 ? { ok: true } : { error: 'tmux_failed', detail: r.detail };
  }
  if (o.text) {
    const buf = `cmuxr-${process.pid}-${Date.now().toString(36)}`;
    const r = await run(target.socket, ['load-buffer', '-b', buf, '-', ';', 'paste-buffer', '-d',
      ...(tmuxCli.wantsBracket(o.text) ? ['-p'] : []), '-b', buf, '-t', target.pane], o.text);
    if (r.code !== 0) return { error: r.dispatched ? 'text_command_unconfirmed' : 'send_failed', detail: r.detail };
  }
  if (o.submit) {
    if (o.text) await new Promise((res) => setTimeout(res, (deps && deps.settleMs != null) ? deps.settleMs : LIMITS.tmuxSubmitSettleMs));
    const r = await run(target.socket, ['send-keys', '-t', target.pane, 'Enter']);
    if (r.code !== 0) return { error: 'submit_failed_text_inserted', detail: r.detail };
  }
  return { ok: true };
}

// Send trace (lib/send-trace.js): the target pane's visible screen as plain text, one capture-pane
// (read-only). null on any failure.
async function tmuxScreenText(target, deps) {
  if (!target || !target.socket || !/^%\d+$/.test(String(target.pane || ''))) return null;
  const exec = (deps && deps.run) || ((args) => run(tmuxCli.resolveTmuxBin(process.env.TMUX_BIN || ''), args, LIMITS.tmuxTimeoutMs));
  try { return String(await site('procs.tmuxScreenText', () => exec(['-S', target.socket, 'capture-pane', '-p', '-t', target.pane])) || ''); } catch (_) { return null; }
}

// p41 D179 (option menus did not show in the app): a tmux-only session (a cos worker no cmux pane shows)
// had NO screen for the live-menu parser, so its permission prompt / selector never became answer buttons.
// Its current screen as a cmux render_grid: one `display` + `capture-pane -e` (visible rows only, read-only),
// rebuilt by lib/tmux-grid.js exactly like the tmux backend's terminal.replay. `seq` changes exactly when the
// screen or cursor changes (the choose readback only compares it for "a newer frame"). null on any failure.
async function tmuxGrid(target, deps) {
  if (!target || !target.socket || !/^%\d+$/.test(String(target.pane || ''))) return null;
  const exec = (deps && deps.run) || ((args) => run(tmuxCli.resolveTmuxBin(process.env.TMUX_BIN || ''), args, LIMITS.tmuxTimeoutMs));
  let out;
  try {
    out = await site('procs.tmuxGrid', () => exec(['-S', target.socket, 'display', '-p', '-t', target.pane, tmuxCli.HDR_FMT, ';',
      'capture-pane', '-p', '-e', '-N', '-t', target.pane]));
  } catch (_) { return null; }
  out = String(out || '');
  const nl = out.indexOf('\n');
  const hdr = out.slice(0, nl < 0 ? undefined : nl).split('\x1f');
  if (hdr[0] !== 'CMUXR1' || hdr.length !== 9) return null;
  const [, , w, h, cx, cy, cflag, alt] = hdr;
  const capture = nl < 0 ? '' : out.slice(nl + 1);
  const grid = ansiToGrid(capture, { columns: Number(w), rows: Number(h), alt: alt === '1',
    cursor: { column: Number(cx), row: Number(cy), visible: cflag === '1' } });
  const seq = parseInt(require('crypto').createHash('md5').update(`${capture}\x1f${cx},${cy},${cflag},${alt}`).digest('hex').slice(0, 12), 16);
  return { seq, grid: redactGrid(grid) };
}

module.exports = { nonAgentFront, hookEventLive, resetSurfaceIdCache, attachedSession, envOwner, surfaceOwner, screenOwner, matchScreen, gridLines, resetScreenCache, clientOwners, directAgents, underCmuxApp, tmuxNameFor, agentFor, orphanTmuxTabs, unlinkedPanes, relinkPanes, tmuxTargetFor, tmuxKeyTargetFor, tmuxSend, tmuxScreenText, tmuxGrid, snapshot, findAgent, findHarness, parsePs, claudeTranscriptOf, codexTranscriptOf, defaultSockets, ownerOf, LIMITS };
