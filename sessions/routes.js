'use strict';
// p41 A6 — the bridge routes that expose sessions (spec §4.1, sessions/CONTRACT.md "Routes"):
//
//   GET  /cmux/sessions                          -> {machineId, sessions: Session[], screen?}  (D189 screen: Remote Desktop setup)
//   GET  /cmux/sessions/:id/thread?before=&limit= -> {title, messages, cursor}
//   GET  /cmux/sessions/:id/thread-stream        -> SSE of Stream events (msg | status | reset)
//   GET  /cmux/sessions-stream                   -> SSE: snapshot {seq, machineId, sessions, ...} on open + on change (HMXL-004)
//   GET  /cmux/sessions/:id/attachment/:n        -> image bytes
//   GET  /cmux/sessions/:id/upload/:rel          -> an uploaded image's bytes (D57, sessions/uploads.js)
//   GET  /cmux/sessions/:id/subagents            -> {subagents: Subagent[], total}       (A10)
//   GET  /cmux/sessions/:id/subagents/:agentId/thread?before=&limit= -> Thread       (A10)
//   GET  /cmux/sessions/:id/subagents/:agentId/thread-stream        -> SSE msg | reset | gone (A10)
//
// createSessionRoutes(deps).handle(req, res, url) returns true when it answered. bridge.js calls it
// AFTER its own secret check, so every route here is auth-gated exactly like the rest of /cmux/*.
//
// Transcript reads are defended at open time: the joined path is checked with isAllowedTranscriptPath,
// opened, and the fd fstat'ed as a regular file; the reader then gets THAT fd (a one-shot fs shim), so
// a swap between check and read cannot redirect it. A refusal is "no transcript", never served.
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const cfgLimits = require('../config/limits');
const { redactTokens } = require('../lib/redact-tokens');
const path = require('path');

const { detectKind, foregroundCommand, harnessOf, isCodeMode, latestSurfaceEvent, kindOfCommand } = require('./detect');
const { readThread, readThreadDelta, tailThread, readAttachment, uploadRefs, BadCursorError } = require('./transcript-claude');
const codexT = require('./transcript-codex');
const uploads = require('./uploads');
const thumbs = require('./thumbs');
const { transcriptFor, watchJoin, isAllowedTranscriptPath, WATCH_POLL_MS } = require('./join');
const { statusFor, transcriptEvents, contextUsageDelta } = require('./status');
const eventlog = require('../radar/eventlog');
const tmuxIds = require('../lib/tmux-ids');
const procs = require('./procs');
const subagents = require('./subagents');
const { pickTitle } = require('./titles');
const crypto = require('crypto');
const statusline = require('./statusline');
const choice = require('./choice');
const names = require('./names');
const { createRowCache } = require('./rowcache');
const codexActivity = require('./codex-activity');

// Every limit this module adds (LIMITS.md rows).
const LIMITS = {
  pageMax: 500,                       // thread page size cap (readThread clamps to the same value); default 80
  statusTailMsgs: 20,                 // newest messages read per session to derive its status
  listConcurrency: 8,                 // sessions resolved at once in one list call
  maxStreams: 32,                     // open thread-streams per bridge; more -> 429
  streamStatusMs: WATCH_POLL_MS,      // how often a stream re-derives status
  streamHeartbeatMs: 25000,           // SSE comment keep-alive
  listStreamsMax: cfgLimits.get('listStream', 'max'),            // HMXL-004: open list streams per bridge (inside maxStreams); more -> 429
  listStreamGoneMs: cfgLimits.get('listStream', 'goneCheckMs'),  // HMXL-004: how often a list stream checks its client is still there
  attachmentMaxBytes: 20 * 1024 * 1024,
  eventWindowMs: 6 * 60 * 60 * 1000,  // hook events read for a session's status (= detect.js EVENT_LIVE_MS)
  eventMaxPages: 20,                  // event-log pages followed per read (= detect.js MAX_EVENT_PAGES)
  markerIdMax: 128,
  procSnapshotTtlMs: cfgLimits.get('poll', 'procSnapshotTtlMs'),   // HMX216: one ps+tmux snapshot is shared for this long (list, describe, streams)
  lineageMs: 1500,                   // p45 D16: a build waits at most this long for task-file lineage, then publishes without outline fields
  listSnapshotMs: cfgLimits.get('listBuild', 'freshMs'),   // D272/HMX24-07: the list is rebuilt at most this often, however many clients poll
  listSnapshotMaxAgeMs: 300000,      // D296: an older snapshot still answers at once, flagged stale: true (a rebuild runs behind it)
  listBuildStuckMs: 120000,          // D296: a build in flight longer than this no longer blocks a new one
  listIdleStopMs: 30000,             // D272/D278: no client asked for this long = idle; the loop slows to listIdleRefreshMs
  listIdleRefreshMs: cfgLimits.get('poll', 'listIdleRefreshMs'),   // D278/HMX216: while idle the list is still rebuilt this often, so a new client gets it at once
  listWarmStartMs: 3000,             // D278: the first build runs this long after the bridge starts (not on the first GET)
  kindStickyMs: 120000,              // D279: an inconclusive probe keeps a pane's last agent kind (and transcript) this long
  claimsWaitMs: 4000,                // D299: a single-row read with a cwd-guessed join and no list build yet waits this long for one
  attachmentIndexDigits: 6,           // longest attachment index accepted in /attachment/:n
  ...statusline.LIMITS,               // A12 status-line limits (sessions/statusline.js)
  ...choice.LIMITS,                   // A14 answer-choice limits (sessions/choice.js)
  ...names.LIMITS,                    // A16 session-name limits (sessions/names.js)
  ...codexActivity.LIMITS,            // HMXL-010 Codex row activity limits (sessions/codex-activity.js)
  ...subagents.LIMITS,                // A10 sub-agent limits (sessions/subagents.js)
  ...uploads.LIMITS,                  // D57 inline upload images (sessions/uploads.js)
  ...thumbs.LIMITS,                   // D65 upload thumbnails (sessions/thumbs.js)
};
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(redactTokens(JSON.stringify(obj)));   // S2r
}

// p41 S2d: transcript tail -> 'revoked' | 'auth_failed' | null. Keys on Claude Code's STRUCTURED
// API-error entry (the reader carries `apiError` from isApiErrorMessage / error), never on prose: an
// answer that merely quotes the phrase sets nothing. A real revoked token is written as
// {type:"assistant", isApiErrorMessage:true, error:"authentication_failed",
//  text:"Failed to authenticate: OAuth token revoked. Please log in again…"} (seen in a real transcript).
// Only the NEWEST assistant entry counts: a later answer clears it.
const AUTH_FAIL_TEXT_RE = /^\s*(API Error: )?Failed to authenticate/i;   // fallback when the code is absent
const REVOKED_RE = /OAuth token revoked/i;
function accountErrorOf(lastMsgs) {
  for (let i = (lastMsgs || []).length - 1; i >= 0; i--) {
    const m = lastMsgs[i];
    if (!m || m.kind !== 'assistant') continue;
    if (!m.apiError) return null;
    const text = String(m.text || '');
    const auth = m.apiError.code === 'authentication_failed' || AUTH_FAIL_TEXT_RE.test(text);
    if (!auth) return null;
    return REVOKED_RE.test(text) ? 'revoked' : 'auth_failed';
  }
  return null;
}

// p57 H3: a list build's Claude-row counts -> 'terminal' when EVERY Claude row is drawn as terminal (spec 2.1), else null.
// "Every row idle" is not a symptom (lead ruling: normal at night; status reads the transcript).
function symptomOf(pn) {
  if (!pn || !(pn.claude > 0)) return null;
  return pn.terminal === pn.claude ? 'terminal' : null;
}

function createSessionRoutes(deps) {
  const machineId = deps.machineId;
  const backend = deps.backend;
  const home = deps.home || os.homedir();
  // HMXL-001: cumulative count of cmux tree reads (every loadTree call), logged on the list-build line.
  const loadTreeRaw = deps.loadTree;
  let treeReads = 0;
  const loadTree = loadTreeRaw ? (...a) => { treeReads++; return loadTreeRaw(...a); } : loadTreeRaw;
  // D57: the bridge's upload directory (a getter: bridge.js defines it after this module is built).
  const thumbStore = thumbs.createThumbs({ resize: deps.thumbResize, limits: deps.thumbLimits });   // D65
  const uploadRoot = () => { try { return (typeof deps.uploadRoot === 'function' ? deps.uploadRoot() : deps.uploadRoot) || null; } catch (_) { return null; } };
  // p41 S2p: (refs) -> Promise<(ref) -> 'private' | 'unavailable' | null>. A private (or unproven)
  // surface is never listed; its thread/stream/attachment/subagents/rename answer 423 `private`
  // (503 `gate_unavailable` when the gate could not decide).
  const privateCheck = deps.privateCheck || (async () => () => false);
  const unreadBySurface = deps.unreadBySurface || (async () => null);
  const sseHead = deps.sseHead;
  const joinPollMs = deps.joinPollMs || WATCH_POLL_MS;
  const statusPollMs = deps.statusPollMs || LIMITS.streamStatusMs;
  const readEventsRaw = deps.readEvents || eventlog.readEvents;
  // A14: the surface's current screen (bridge gridPayload) for the live-menu choice source.
  // D179: a tmux-only session (minted tmux id, no cmux pane) is read with tmux capture-pane instead.
  const readGridCmux = deps.readGrid || null;
  const tmuxGridOf = deps.tmuxGrid || procs.tmuxGrid;
  const choices = choice.createChoiceReader({ readGrid: async (surface) => {
    const t = await tmuxTarget(surface);
    if (t) return tmuxGridOf(t);
    return readGridCmux ? readGridCmux(surface) : null;
  } });
  // Process/tmux snapshot for the agent probe (sessions/procs.js). On tmux only the bridge's own
  // socket is looked at, so a pane id never matches another server's pane. Tests inject procSnapshot.
  const procOpts = { home };
  if (backend === 'tmux') procOpts.tmuxSockets = [procs.defaultSockets()[0]];   // TMUX_SOCKET, else tmux's default
  const procSnapshotRaw = deps.procSnapshot || (() => procs.snapshot(procOpts));
  // ONE snapshot shared by list, describe, findTab and every stream tick for LIMITS.procSnapshotTtlMs:
  // each snapshot is a ps plus tmux calls, and 32 streams polling must not each spawn their own.
  let snapCache = null;
  const sharedSnapshot = () => {
    const now = Date.now();
    if (!snapCache || now - snapCache.at >= LIMITS.procSnapshotTtlMs) {
      snapCache = { at: now, p: Promise.resolve().then(procSnapshotRaw).catch(() => null) };
    }
    return snapCache.p;
  };
  let streams = 0;
  let threadStreams = 0;   // HMXL-001 (D38): open THREAD streams only (subagentStream is not counted)
  const listClients = new Set();   // HMXL-004: open GET /cmux/sessions-stream responses
  // D264: a cmux surface's screen as text rows, for matching it to a tmux client that lost its
  // CMUX_SURFACE_ID (procs.screenOwner). Only read for a surface nothing else claims.
  const surfaceLines = backend === 'cmux' && readGridCmux
    ? async (id) => { const g = await readGridCmux(id); return g && g.grid ? procs.gridLines(g.grid) : null; }
    : null;
  const withAgent = (base) => {
    base.procSnapshot = sharedSnapshot;
    base.agentFor = (s) => procs.agentFor(s, { home, procSnapshot: sharedSnapshot, surfaceLines, codexOpenFiles: deps.codexOpenFiles, psEnv: deps.psEnv });
    base.nonAgentFront = (s) => procs.nonAgentFront(s, { procSnapshot: sharedSnapshot, psEnv: deps.psEnv });   // HMX-216
    base.eventLive = (ev) => procs.hookEventLive(ev, { home, procSnapshot: sharedSnapshot });   // HMX-216 pwfix
    return base;
  };

  // One event-log read per request: the join, detect and status lookups all ask the same log.
  function requestDeps() {
    const now = Date.now();
    const cache = new Map();
    const readEvents = (q) => {
      const k = JSON.stringify(q || {});
      if (!cache.has(k)) cache.set(k, readEventsRaw(q));
      return cache.get(k);
    };
    const base = withAgent({ home, now: () => now, readEvents });
    // The pane's OWN cwd. On cmux the tree carries none and the workspace cwd may belong to another
    // pane, so the cwd is the one the pane's own hooks recorded; no cwd -> no fallback join.
    if (backend === 'cmux') {
      base.cwdFor = async (id) => {
        const ev = await latestSurfaceEvent({ id }, base, (e) => !!e.cwd);
        return ev ? ev.cwd : null;
      };
    }
    return base;
  }
  const liveDeps = () => {   // for long-lived watchers: a fresh clock and log on every tick
    const d = withAgent({ home, readEvents: readEventsRaw });
    if (backend === 'cmux') d.cwdFor = async (id) => { const ev = await latestSurfaceEvent({ id }, d, (e) => !!e.cwd); return ev ? ev.cwd : null; };
    return d;
  };

  // A loadTree tab as the join/detect modules address it: on tmux the minted surface id names pane %N.
  function joinSurface(tab) {
    if (tab.tmuxPane) return { id: tab.tmuxPane, socket: tab.tmuxSocket };   // a tmux session no cmux pane shows
    if (backend === 'tmux') {
      const p = tmuxIds.parse(tab.id);
      return { id: p ? `%${p.n}` : tab.id };
    }
    return { id: tab.id, ref: tab.ref, type: tab.type, tty: tab.tty, title: tab.title };   // HMX25-01: title names a tmux attach target
  }

  // Open-time defense: allowed path, regular file, then hand the reader this fd and nothing else.
  async function safeOpen(p) {
    if (!p || !(await isAllowedTranscriptPath(p, { home }))) return null;
    let fh;
    try {
      fh = await fsp.open(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));   // p is already real
      const st = await fh.stat();
      if (!st.isFile()) { await fh.close(); return null; }
      return { fh, st };
    } catch (_) { if (fh) await fh.close().catch(() => {}); return null; }
  }
  const shim = (fh) => ({ open: async () => fh });
  // For readers that open again and again (tailThread): every open re-runs the check.
  const guardedFs = { async open(p) { const o = await safeOpen(p); if (!o) { const e = new Error('refused'); e.code = 'ENOENT'; throw e; } return o.fh; } };

  // HMX25-01: surface id -> cmux tab title, as of the newest tree read (replaced whole each read, so it
  // never outgrows the tree). A key target needs the title: a tab running `tmux attach -t '=NAME'` names its session.
  let tabTitles = new Map();
  const rememberTitles = (ws) => {
    const m = new Map();
    for (const w of ws || []) for (const t of w.tabs || []) if (t && t.id) m.set(t.id, t.title || '');
    tabTitles = m;
  };
  async function treeTabs(snap) {
    const ws = await loadTree();
    if (!ws) return null;
    rememberTitles(ws);
    const out = [];
    for (const w of ws) for (const t of w.tabs || []) {
      if (backend === 'tmux' && t.type === 'browser') continue;
      out.push({ ws: w, tab: t });
    }
    // cmux host: tmux sessions running claude/codex that no cmux pane shows (detached, or their cmux
    // pane closed) are listed too, under a `tmux` workspace, so they never silently drop off the list.
    if (backend === 'cmux') {
      let orphans = [];
      try { orphans = await procs.orphanTmuxTabs(new Set(out.map((x) => x.tab.id)), { home, procSnapshot: sharedSnapshot }); } catch (_) { orphans = []; }
      const tw = { ref: 'tmux', id: 'tmux', title: 'tmux', tabs: orphans };
      for (const t of orphans) out.push({ ws: tw, tab: t });
    }
    return out;
  }
  async function findTab(id) {
    const prefix = `${machineId}:`;
    if (typeof id !== 'string' || !id.startsWith(prefix)) return undefined;
    const sf = id.slice(prefix.length);
    const tabs = await treeTabs();
    if (!tabs) return null;
    return tabs.find((x) => x.tab.id === sf);
  }
  // S2p: true when the 423 was sent.
  async function refusePrivate(res, entry) {
    const v = (await privateCheck([entry.tab.id]))(entry.tab.id);
    if (!v) return false;
    if (v === 'private') send(res, 423, { error: 'private' });
    else send(res, 503, { error: 'gate_unavailable' });
    return true;
  }

  async function sessionEvents(d, sessionId) {
    if (!sessionId) return [];
    const all = [];
    let since = d.now() - LIMITS.eventWindowMs;
    for (let i = 0; i < LIMITS.eventMaxPages; i++) {
      let r;
      try { r = await d.readEvents({ since }); } catch (_) { break; }
      const evs = (r && r.events) || [];
      all.push(...evs);
      if (!r.more || !evs.length || !(evs[evs.length - 1].ts > since)) break;
      since = evs[evs.length - 1].ts;
    }
    return all.filter((e) => e.sessionId === sessionId);
  }
  async function readMarker(sessionId) {
    if (!sessionId || sessionId.length > LIMITS.markerIdMax || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
    try { return JSON.parse(await fsp.readFile(path.join(home, '.claude', 'needs-you', sessionId), 'utf8')); } catch (_) { return null; }
  }

  // D299: sessionId -> tab id, for every session a pane holds by its own process or hook event, from the
  // newest list build. A single-row read (thread, stream, rename...) excludes the sessions OTHER panes hold
  // from its cwd guess, so opening a pane never shows another pane's transcript in the same cwd.
  let lastClaims = null;
  // p46 D5: Codex rollout ids that two or more panes resolve by the cwd guess alone (nothing ties either pane
  // to its own rollout), as of the newest list build; null until the first build. Such panes answer
  // `unsupported: 'codex-ambiguous'` instead of showing one thread to both.
  let lastAmbiguous = null;
  function codexAmbiguous(j) {
    if (!j || j.kind !== 'codex' || j.via !== 'cwd') return false;   // process/event joins are the pane's own
    return lastAmbiguous === null ? true : lastAmbiguous.has(j.sessionId);   // no build yet: cannot tell one pane from two
  }
  function excludeFor(tabId) {
    if (!lastClaims) return null;
    const s = new Set();
    for (const [sid, t] of lastClaims) if (t !== tabId) s.add(sid);
    return s.size ? s : null;
  }
  function withExclude(d, tabId) {
    const x = excludeFor(tabId);
    if (x) d.excludeSessionIds = x; else delete d.excludeSessionIds;
    return d;
  }
  // No build yet: start one (or join the one in flight) and wait at most claimsWaitMs for it.
  async function ensureClaims() {
    if (lastClaims) return;
    let t = null;
    await Promise.race([rebuildList().catch(() => {}), new Promise((ok) => { t = setTimeout(ok, LIMITS.claimsWaitMs); })]);
    clearTimeout(t);
  }
  // describe() for one row outside a list build.
  async function describeRow(entry, d, unread) {
    let r = await describe(entry, withExclude(d, entry.tab.id), unread);
    if (r.join && r.join.via === 'cwd' && !lastClaims) {
      await ensureClaims();
      const x = excludeFor(entry.tab.id);
      if (x && x.has(r.join.sessionId)) r = await describe(entry, withExclude(d, entry.tab.id), unread);
    }
    return r;
  }
  async function joinRow(entry, d) {
    let j = await transcriptFor(joinSurface(entry.tab), withExclude(d, entry.tab.id));
    if (j && j.via === 'cwd' && !lastClaims) {
      await ensureClaims();
      const x = excludeFor(entry.tab.id);
      if (x && x.has(j.sessionId)) j = await transcriptFor(joinSurface(entry.tab), withExclude(d, entry.tab.id));
    }
    return j;
  }

  // D279: surface id -> { kind, join, at } of the last conclusive agent answer (see describe).
  const kindMemo = new Map();
  // HMX-216 (a Password: pane flipped between terminal and Claude format): one bridge.log line when a pane's
  // kind changes, `pane-kind: <surface ref> <old> -> <new> reason=events|hold|screen|foreground`, at most one per
  // pane per paneKind.kindLogEveryMs; changes in between are counted on the next line (unlogged=N).
  const kindSeen = new Map();   // tab id -> { kind, logAt, quiet }
  // p65 S1: session.paneMenu = {v: 1, source, since} while the pane shows the agent's own menu (CONTRACT.md).
  // A numbered menu that already has answer buttons (choice.source 'menu') is not flagged: the buttons cover it.
  const paneMenuOn = new Map();   // surface -> {source, since}
  function applyPaneMenu(s) {
    if (!s || (s.kind !== 'claude' && s.kind !== 'codex') || !s.surface) return;
    let pm = null;
    try { pm = choices.paneMenuPeek(s.surface); } catch (_) { pm = null; }
    if (s.choice && s.choice.source === 'menu') pm = null;
    const prev = paneMenuOn.get(s.surface);
    if (pm) {
      const cur = prev && prev.source === pm.source ? prev : { source: pm.source, since: prev ? prev.since : Date.now() };
      if (!prev || prev.source !== pm.source) { try { log(`pane-menu: surface=${s.surface} on source=${pm.source}`); } catch (_) { /* never fails a row */ } }
      paneMenuOn.set(s.surface, cur);
      while (paneMenuOn.size > LIMITS.choiceCacheMax) paneMenuOn.delete(paneMenuOn.keys().next().value);
      s.paneMenu = { v: 1, source: cur.source, since: cur.since };
    } else if (prev) {
      paneMenuOn.delete(s.surface);
      try { log(`pane-menu: surface=${s.surface} off ms=${Date.now() - prev.since}`); } catch (_) { /* never fails a row */ }
    }
  }
  function noteKind(tab, kind, reason) {
    const prev = kindSeen.get(tab.id);
    if (!prev) { kindSeen.set(tab.id, { kind, logAt: -Infinity, quiet: 0 }); return; }
    if (prev.kind === kind) return;
    const old = prev.kind;
    prev.kind = kind;
    const now = kindNow();
    if (now - prev.logAt < cfgLimits.get('paneKind', 'kindLogEveryMs')) { prev.quiet++; return; }
    const ref = /^surface:\d+$/.test(String(tab.ref || '')) ? tab.ref : String(tab.id);
    try { log(`pane-kind: ${ref} ${old} -> ${kind} reason=${reason}${prev.quiet ? ` unlogged=${prev.quiet}` : ''}`); } catch (_) { /* logging never fails a row */ }
    prev.logAt = now;
    prev.quiet = 0;
  }
  // HMX24-07: transcript tail + context usage per (path, mtime, size), across builds (sessions/rowcache.js).
  const rowCache = createRowCache({ max: deps.rowCacheMax ?? cfgLimits.get('listBuild', 'rowCacheMax') });
  const kindNow = deps.now || Date.now;
  // HMXL-002: per-row immutable pre-enrichment data by tab id (bounded by the live tree: pruned each build) and
  // the row ids explicitly dirtied (rename, choose) until their next successful describe.
  const rowRecs = new Map();
  let lastStatusSource = null;   // p57 H1: set at the end of each successful list build
  const dirtyRows = new Set();
  let lastCalls = { initial: 0, redo: 0 };
  // The full Session (CONTRACT.md) for one tab, plus its join for the caller.
  // p45 S2: the row's task-file key candidates, in order tmuxName, userName, title (internal, never serialized).
  async function describe(entry, d, unread) {
    const k = {};
    const r = await describeInner(entry, d, unread, k);
    return { ...r, keys: [k.tmuxName, k.userName, r.session.title].filter((x) => typeof x === 'string' && x) };
  }
  async function describeInner(entry, d, unread, keys) {
    const { ws, tab } = entry;
    const id = `${machineId}:${tab.id}`;
    const s = { id, machine: machineId, workspace: ws.title || ws.ref, surface: tab.id, kind: 'terminal',
      title: tab.title || tab.ref || tab.id, status: 'idle', preview: '', lastActivity: 0,
      reach: tab.tmuxPane || backend === 'tmux' ? 'tmux' : 'cmux' };
    if (tab.type === 'browser') { s.kind = 'browser'; rowRecs.delete(id); return { session: s, join: null }; }
    const js = joinSurface(tab);
    const be = tab.tmuxPane ? 'tmux' : backend;
    // A11: title never comes from a process/wrapper name (cswap, zsh...); see sessions/titles.js.
    let tmuxName = tab.tmuxPane ? tab.title : null;
    if (!tmuxName && d.procSnapshot) { try { tmuxName = await procs.tmuxNameFor(await timed(d, 'rows.snap', () => d.procSnapshot()), js, d); } catch (_) { tmuxName = null; } }
    keys.tmuxName = tmuxName;
    // D280: the tmux panes of the session this tab shows, so hook events with no surface id find it.
    if (tmuxName && d.procSnapshot) {
      try {
        const snap = await timed(d, 'rows.snap', () => d.procSnapshot());
        const sess = ((snap && snap.sessions) || []).filter((x) => x.name === tmuxName && (!tab.tmuxSocket || x.socket === tab.tmuxSocket));
        if (sess.length === 1) js.tmuxPanes = new Set(sess[0].panes.map((p) => `${sess[0].socket}|${p.id}`));
      } catch (_) { /* no snapshot: events with a surface id still match */ }
    }
    let userName = '';
    const titleOf = (customTitle, preferTab) => pickTitle({ customTitle, tmuxName, preferTab, userName,
      workspaceTitle: ws.title || ws.ref, surfaceRef: tab.ref || tab.id, tabTitle: tab.title });
    s.title = titleOf('', true);
    let join = null;
    try { join = await timed(d, 'rows.join', () => transcriptFor(js, d)); } catch (_) { join = null; }
    let fg = null;
    const fgOut = {};
    try { fg = await timed(d, 'rows.fg', () => foregroundCommand(js, be, d, fgOut)); } catch (_) { fg = null; }
    let via = fgOut.via || 'foreground';   // HMX-216: why the kind is what it is (pane-kind line)
    s.kind = detectKind({ surfaceType: tab.type, foregroundCmd: fg, transcriptPath: join && join.path });
    if (d.claudeFg && kindOfCommand(fg) === 'claude') d.claudeFg.add(id);   // p57 H3: claude in front (counted per build)
    // D279 (panes flipped between terminal format and agent format): on a slow cmux the
    // agent probe can come back empty (no process match, no recent hook event, no transcript join). That is
    // "unknown", not "terminal", so the pane keeps the agent kind it had within kindStickyMs. A real answer
    // (another command in front, or SessionEnd) still turns it into a terminal at once.
    const memo = kindMemo.get(tab.id);
    const memoFresh = !!memo && kindNow() - memo.at < LIMITS.kindStickyMs;
    const heldElsewhere = (j) => !!(j && d.excludeSessionIds && d.excludeSessionIds.has(j.sessionId));
    // HMX-216: the hold is for an empty probe only; a pane whose own process tree runs a shell or another
    // program (procs.nonAgentFront) has a real answer, so it is a terminal at once.
    let front = null;
    if (s.kind === 'terminal' && fg == null && !join && memoFresh && d.nonAgentFront) {
      try { front = await d.nonAgentFront(js); } catch (_) { front = null; }
      if (front && front.args) fg = front.args;
    }
    if (s.kind === 'terminal' && fg == null && !join && memoFresh) {
      // D299: a remembered join another pane holds is not this pane's: keep the kind, drop the join.
      s.kind = memo.kind;
      join = heldElsewhere(memo.join) ? null : memo.join;
      via = 'hold';
    } else if (s.kind === 'claude' && !join) {
      // k171 (Sean: "starting claude session in the pane, the pane suddenly goes blank"): Claude is in
      // front but no transcript joins yet. A fresh `claude` writes its transcript only at the first
      // prompt, so the row would be a chat with nothing in it, and the app draws an empty thread where
      // the terminal was. Until a transcript joins, the pane stays a terminal and shows Claude's own
      // screen. A pane that had a chat a moment ago (a /clear before its new file exists) keeps that
      // chat for kindStickyMs, as D279 does for an empty probe.
      if (memoFresh && memo.join && !heldElsewhere(memo.join)) { join = memo.join; via = 'hold'; }
      else { s.kind = 'terminal'; kindMemo.delete(tab.id); }
    } else if (s.kind !== 'terminal') kindMemo.set(tab.id, { kind: s.kind, join, at: kindNow() });
    else kindMemo.delete(tab.id);
    // A Codex transcript is never parsed with the Claude reader (p46: sessions/transcript-codex.js reads it): kind only here.
    if (s.kind !== 'terminal' && join && join.kind === 'codex') s.kind = 'codex';
    noteKind(tab, s.kind, via);
    if (s.kind === 'claude' && isCodeMode(fg)) s.codeMode = true;                    // D287: Code Mode pilot build in front
    if (s.kind === 'terminal') { const h = harnessOf(fg); if (h) s.harness = h; }   // D262: pi, gemini, hermes… (terminal view)
    userName = nameStore.get(nameKey(join, tab));
    keys.userName = userName;
    if (userName) s.userNamed = true;
    s.title = titleOf('', s.kind === 'terminal');
    if (s.kind === 'codex' && join) {
      // HMXL-010: activity from the joined rollout (file reads only); a failed open leaves the 0/idle defaults.
      rowRecs.delete(id);
      const co = await timed(d, 'rows.open', () => safeOpen(join.path));
      if (co) {
        try { Object.assign(s, await codexActivity.codexActivity(co, d.now(), LIMITS)); } catch (_) { /* keep defaults */ }
        await co.fh.close().catch(() => {});
      }
      return { session: s, join };
    }
    if (s.kind !== 'claude' || !join) { rowRecs.delete(id); return { session: s, join: null }; }
    const o = await timed(d, 'rows.open', () => safeOpen(join.path));
    if (!o) { rowRecs.delete(id); return { session: s, join: null }; }   // D17: a failed read leaves the row dirty until a successful describe
    s.lastActivity = Math.floor(o.st.mtimeMs);
    // HMXL-002: every input of the rest of this function goes in the row signature; an unchanged signature
    // reuses the cached immutable pre-enrichment data and skips the heavy stage (thread read, usage, title, tail).
    const unreadV = unread == null ? true : unread;
    const events = await timed(d, 'rows.events', () => sessionEvents(d, join.sessionId));
    const marker = await timed(d, 'rows.marker', () => readMarker(join.sessionId));
    const sub = await timed(d, 'rows.subagents', () => subagents.countSubagents(join.path, { home, now: d.now() }));
    let sig = null;
    if (d.rowReuse) {
      let sl = null;
      try {
        sl = await statusline.readSidecar(join.sessionId, { home });
        if (!sl) sl = { git: await gitInfo(await cwdOf(tab, d)) };
      } catch (_) { sl = null; }
      sig = crypto.createHash('sha1').update(JSON.stringify([id, tab, ws.title, ws.ref, unreadV, userName, tmuxName, fg, s.kind, s.codeMode, s.harness,
        join.path, join.sessionId, join.via, join.kind, o.st.mtimeMs, o.st.size, events, marker, sub, sl])).digest('hex');
      const cached = rowRecs.get(id);
      if (cached && cached.sig === sig && !d.forceDescribe && !dirtyRows.has(id)) {
        await o.fh.close().catch(() => {});
        if (d.rowKeys) for (const k of cached.rowKeys) d.rowKeys.add(k);
        return { session: await finishRow(cached, d, tab, join, sub, false), join };
      }
    }
    if (d.counter) d.counter.n++;
    const mine = [];
    // HMX24-07: an unchanged transcript (same mtime + size) is not read or parsed again; a failed read
    // (null / throw) is never cached, so it stays unknown and the next build reads again.
    const tKey = `thread\0${id}\0${join.path}`;
    mine.push(tKey);
    if (d.rowKeys) d.rowKeys.add(tKey);
    // HMX28-01: a changed transcript is read from where the last build stopped (readThreadDelta / contextUsageDelta
    // keep their state in the same row-cache entry), not 256 KB again: the busy-Mac native-memory growth.
    const tPrev = rowCache.prev(tKey);
    const tHit = rowCache.get(tKey, o.st) || null;
    let thread = tHit && tHit.thread;
    if (thread) await o.fh.close().catch(() => {});
    else {
      let r = null;
      try { r = await timed(d, 'rows.thread', () => readThreadDelta(join.path, tPrev && tPrev.state, { limit: LIMITS.statusTailMsgs, sessionId: id, fs: shim(o.fh) })); } catch (_) { r = null; }
      thread = r && r.thread;
      if (thread) rowCache.set(tKey, join.path, o.st, r);
    }
    const o2 = await timed(d, 'rows.open', () => safeOpen(join.path));
    let cu = null;
    if (o2) {
      const uKey = `usage\0${join.path}`;
      mine.push(uKey);
      if (d.rowKeys) d.rowKeys.add(uKey);
      const uPrev = rowCache.prev(uKey);
      const uHit = rowCache.get(uKey, o2.st) || null;
      cu = uHit ? uHit.result : null;
      if (uHit) await o2.fh.close().catch(() => {});
      else {
        const r = await timed(d, 'rows.usage', () => contextUsageDelta(join.path, uPrev && uPrev.state, { fs: shim(o2.fh) }));
        cu = r && r.result;
        if (r && (cu || r.state)) rowCache.set(uKey, join.path, o2.st, r);
      }
    }
    s.title = titleOf(thread && thread.title, false);
    if (thread && thread.color) s.color = thread.color;   // D130: Claude Code /color; omitted when none
    // HMX-216 k230: a draft a Stop hook blocked is not the session's last reply (status, preview, choice, account error).
    const lastMsgs = thread ? thread.messages.filter((m) => !m.superseded) : [];
    const tail = lastMsgs[lastMsgs.length - 1];
    const running = tail && tail.kind === 'tools' ? (tail.items || []).filter((t) => t.status === 'running').pop() : null;
    // p41 S2d: 'revoked' | 'auth_failed' from Claude Code's API-error entry (accountErrorOf)
    const accountError = accountErrorOf(lastMsgs);
    if (accountError) s.accountError = accountError;
    if (cu && cu.model) s.model = cu.model;
    if (cu && cu.at) s.modelAt = cu.at;   // D145: last model response (prompt-cache age); lastActivity stays file mtime
    // HMX-216: no hook event for this session (radar hooks missing on this Mac): the transcript's turn records stand in.
    const rowEvents = events.length ? events : transcriptEvents(lastMsgs, thread && thread.turnEndTs, join.sessionId);
    const rec = { sig, base: s, lastMsgs, events: rowEvents, marker, running: running || false, cu, unread: unreadV, rowKeys: mine, statusLine: undefined };
    const session = await finishRow(rec, d, tab, join, sub, true);
    // Cached only after a complete read: a failed thread/usage read leaves the row dirty (re-described next build).
    if (d.rowReuse && sig && thread && o2) { rowRecs.set(id, rec); dirtyRows.delete(id); } else rowRecs.delete(id);
    return { session, join };
  }
  // HMXL-002: the time-dependent stage, run for EVERY claude row each build (reused or not) from the retained
  // inputs: statusFor(now), subagent counts, the waiting row's live choice. Builds a FRESH session object.
  async function finishRow(rec, d, tab, join, sub, computeStatusLine) {
    const s = { ...rec.base };
    const st = statusFor({
      lastMsgs: rec.lastMsgs, events: rec.events, marker: rec.marker,
      toolRunning: rec.running, surfaceId: tab.id, unread: rec.unread,
      usage: rec.cu && rec.cu.usage, model: rec.cu && rec.cu.model, now: d.now(),
    });
    s.status = st.status;
    s.preview = st.preview || '';
    if (st.contextPct !== undefined) s.contextPct = st.contextPct;
    s.subagents = sub;
    if (d.statusSrc) d.statusSrc.set(s.id, statusSourceOf(rec.events));   // p57 H1: health status-source counts
    if (computeStatusLine) { await timed(d, 'rows.statusline', () => addStatusLine(s, join, tab, d)); rec.statusLine = s.statusLine; }
    else if (rec.statusLine) s.statusLine = { ...rec.statusLine };
    if (choice.WAITING.has(s.status)) {
      try {
        const c = await timed(d, 'rows.choice', () => choices.choiceFor({ status: s.status, lastMsgs: rec.lastMsgs, surface: tab.id, screen: d.choicePeek ? 'peek' : true, fresh: !!d.freshChoice, stamp: rowStamp(s.status, rec) }));
        if (c) s.choice = c;
      } catch (_) { /* optional */ }
    }
    return s;
  }
  // HMX216 r3: what a waiting row's screen read depends on: status + newest hook event + newest message.
  function rowStamp(status, rec) {
    let ev = 0; for (const e of rec.events || []) if (Number(e.ts) > ev) ev = Number(e.ts);
    const msgs = rec.lastMsgs || []; const last = msgs[msgs.length - 1];
    return `${status}|${ev}|${msgs.length}|${last ? Number(last.ts) || 0 : 0}`;
  }
  // k263b: run fn over items, at most `limit` at once; a free slot takes the next item at once, so a slow
  // item holds only its own slot (batches of Promise.all held the whole batch). Results keep item order.
  async function pool(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }
  // k254: per-build step timing. d.steps exists only inside a list build; single-row reads time nothing.
  async function timed(d, name, fn) {
    if (!d || !d.steps) return fn();
    const t = Date.now();
    try { return await fn(); } finally { d.steps[name] = (d.steps[name] || 0) + (Date.now() - t); }
  }
  const nameStore = deps.nameStore || names.createNameStore({ home, limits: LIMITS });
  const nameKey = (join, tab) => (join && join.sessionId) || tab.id;
  const gitInfo = deps.gitInfo || statusline.createGitInfo({ git: deps.git });
  async function cwdOf(tab, d) {
    let cwd = null;
    try { if (d.cwdFor) cwd = await d.cwdFor(joinSurface(tab).id); } catch (_) { cwd = null; }
    return cwd || tab.cwd || null;
  }
  async function addStatusLine(s, join, tab, d) {
    const cwd = await cwdOf(tab, d);
    try { s.statusLine = await statusline.statusLineFor({ sessionId: join.sessionId, home, session: s, cwd, gitInfo }); } catch (_) { /* optional */ }
  }
  async function unreadFor(tab) {
    let by = null;
    try { by = await unreadBySurface(); } catch (_) { by = null; }
    if (!by) return null;
    return by.has(String(tab.id).toUpperCase());
  }

  // p41 D272: the sessions list is a local heartbeat. The bridge builds it on its own loop (one build per
  // listSnapshotMs, however many devices poll) and every GET answers the newest snapshot at once, in one
  // response, with snapshotAt = when it was built. deps.listSnapshotMs = 0 turns it off (every GET builds).
  // D278 (loading all the sessions took about 30 seconds): on a slow cmux a build can
  // take 10-30 s, so a client must never be the one that waits for it. The loop never stops: idle (no GET for
  // listIdleStopMs) it rebuilds every listIdleRefreshMs instead of every listSnapshotMs, the first build runs
  // listWarmStartMs after start (deps.listWarm), a snapshot up to listSnapshotMaxAgeMs old answers at once
  // while one rebuild runs, and a write marks the snapshot stale (rebuild now) instead of dropping it.
  // D296 ("slow to answer" while /healthz answers): once a good snapshot exists a GET never waits on a
  // build. A failed build (cmux tree read null/timeout, or a throw) keeps the last good snapshot instead
  // of replacing it with a 502 that made the next GET wait a whole rebuild (up to 2 x 12 s tree reads);
  // a snapshot older than listSnapshotMaxAgeMs answers flagged stale; every answer carries snapshotAge.
  const listSnapshotMs = deps.listSnapshotMs ?? LIMITS.listSnapshotMs;
  const listNow = deps.now || Date.now;
  let listSnap = null;   // { at, code, body }
  let listBuild = null;  // the one build in flight (concurrent asks share it)
  let listBuildAt = 0;   // D296: when it started
  let listGen = 0;       // D296: build generation; a late, older build never overwrites a newer snapshot
  let listSnapGen = 0;
  let listAskedAt = 0;
  let listTimer = null;
  let listTimerMs = 0;   // HMXL-003: the period the pending timer was armed with
  let listDirty = false; // HMXL-003: an invalidation landed while a build was in flight
  // HMXL-001 (D16): in-process subscribers, called where an accepted successful build replaces listSnap.
  // Each call is isolated: a throwing subscriber never fails publication or starves the others.
  const snapSubs = new Set();
  function publishSnap(snap, gen) {
    for (const fn of [...snapSubs]) { try { fn(snap, gen); } catch (_) { /* isolated */ } }
  }
  const goodSnap = () => (listSnap && listSnap.code === 200 ? listSnap : null);
  function rebuildList() {
    if (!listBuild || listNow() - listBuildAt > LIMITS.listBuildStuckMs) {
      const gen = ++listGen;
      listBuildAt = listNow();
      listDirty = false;
      const p = buildList()
        .then((r) => {
          if (gen < listSnapGen) return goodSnap() || { at: listNow(), ...r };
          if (r.code === 200 || !goodSnap()) {
            listSnap = { at: listNow(), ...r }; listSnapGen = gen;
            if (listDirty && r.code === 200) listSnap.stale = true;   // HMXL-003: a write landed mid-build; the next tick rebuilds
            if (r.code === 200) publishSnap(listSnap, gen);   // HMXL-001: only an accepted successful build notifies
          }
          return goodSnap() || listSnap;   // D296: a failed build answers the last good snapshot
        }, (e) => { const g = goodSnap(); if (g) return g; throw e; })
        .finally(() => { if (listBuild === p) listBuild = null; });
      listBuild = p;
    }
    return listBuild;
  }
  // D272/D278: a write that changes what the list shows (rename, new/closed surface) starts a rebuild now;
  // the old snapshot still answers until it lands, so no client waits a full build after a write.
  // HMXL-003: opts.ifRead (hook-append trigger) marks the snapshot due but starts a build only while a list
  // reader is live; with no reader the idle refresh picks it up. Coalesces into the one build in flight.
  const listReaderLive = () => threadStreams > 0 || listClients.size > 0 || listNow() - listAskedAt <= LIMITS.listIdleStopMs;
  function invalidateList(opts) {
    if (!(opts && opts.ifRead)) snapCache = null;   // HMX216: a write that adds or removes a tab needs a fresh ps+tmux read
    if (!listSnapshotMs) { listSnap = null; return; }
    if (listSnap) listSnap.stale = true;   // still answers; a rebuild is due at once
    if (listBuild) listDirty = true;
    if (opts && opts.ifRead && !listReaderLive()) return;
    rebuildList().catch(() => {});
  }
  function listAge() { return listSnap ? listNow() - listSnap.at : Infinity; }
  const listDue = (every) => !listSnap || listSnap.stale || listAge() >= every;
  // HMXL-003: the 2 s (listSnapshotMs) timer runs only while a list reader is live (an open thread stream, or
  // a GET within listIdleStopMs). With no reader a single listIdleRefreshMs timer keeps the snapshot warm;
  // a reader arriving re-arms the fast one at once.
  function armListLoop() {
    if (!listSnapshotMs) return;
    const live = listReaderLive();
    const ms = live ? listSnapshotMs : LIMITS.listIdleRefreshMs;
    if (listTimer) {
      if (!(live && listTimerMs > ms)) return;
      clearTimeout(listTimer); listTimer = null;
    }
    listTimerMs = ms;
    listTimer = setTimeout(() => {
      listTimer = null;
      // HMX216: due at half the period. The snapshot is stamped when its build ENDS, so a full-period check
      // missed every other tick (a 2 s loop built every ~3.5 s, a 10 s loop would build every ~20 s). The
      // timer still bounds builds to one per period.
      if (listDue((listReaderLive() ? listSnapshotMs : LIMITS.listIdleRefreshMs) / 2)) rebuildList().catch(() => {});
      armListLoop();
    }, ms);
    if (listTimer.unref) listTimer.unref();
  }
  if (deps.listWarm && listSnapshotMs) {
    const t = setTimeout(() => { rebuildList().catch(() => {}); armListLoop(); }, deps.listWarmStartMs ?? LIMITS.listWarmStartMs);
    if (t.unref) t.unref();
  }
  async function list(res) {
    listAskedAt = listNow();
    let snap = goodSnap();
    if (!listSnapshotMs) snap = await rebuildList();
    else if (!snap) {
      // HMX21-04 (BJ-02): a cold Bridge (no good list yet) never holds a GET past coldAnswerMs, which is under
      // the app's read timeout: it answers warming: true (reachable, no rows yet) and the build finishes behind it.
      const build = rebuildList();
      let timer;
      const cold = new Promise((r) => { timer = setTimeout(r, deps.listColdAnswerMs ?? cfgLimits.get('listBuild', 'coldAnswerMs'), null); });
      snap = await Promise.race([build, cold]).finally(() => clearTimeout(timer));
      if (!snap) { build.catch(() => {}); armListLoop(); return send(res, 200, { machineId, sessions: [], warming: true, snapshotAge: 0 }); }
    } else if (listDue(listSnapshotMs)) rebuildList().catch(() => {});
    armListLoop();
    if (snap.code !== 200) return send(res, snap.code, snap.body);
    const age = Math.max(0, listNow() - snap.at);
    send(res, 200, { ...snap.body, snapshotAt: snap.at, snapshotAge: age, ...(age > LIMITS.listSnapshotMaxAgeMs ? { stale: true } : {}) });
  }

  // HMXL-004 (p49 A2.4) GET /cmux/sessions-stream: SSE of the list. One `snapshot` frame
  // {type:'snapshot', seq, machineId, sessions, snapshotAt, screen?} on open (once a good list exists) and again
  // only when an accepted build changed what the list shows (snapshotAt alone is not a change). seq = the build
  // generation (listGen), increasing. The frame is serialised once per publication and written to every client;
  // ': hb' every streamHeartbeatMs. Builds stay on the one shared loop: an open list stream counts as a live
  // reader (listReaderLive) and never starts a build per client. GET /cmux/sessions is unchanged for old apps.
  let listFrame = null;   // { gen, sig, text } of the newest accepted snapshot
  function frameFor(snap, gen) {
    if (listFrame && listFrame.gen >= gen) return listFrame;
    const { snapshotAt: _a, snapshotAge: _b, stale: _c, ...body } = snap.body || {};
    const sig = JSON.stringify(body);
    listFrame = { gen, sig, text: `data: ${JSON.stringify({ type: 'snapshot', seq: gen, ...body, snapshotAt: snap.at })}\n\n`, prev: listFrame ? listFrame.sig : null };
    return listFrame;
  }
  function onListSnap(snap, gen) {
    const f = frameFor(snap, gen);
    if (f.gen !== gen || f.prev === f.sig) return;   // older publication, or the same rows: no frame
    for (const c of [...listClients]) c.send(f.text);
  }
  function listStream(req, res) {
    if (listClients.size >= LIMITS.listStreamsMax) return send(res, 429, { error: 'too_many_list_streams' });
    if (streams >= LIMITS.maxStreams) return send(res, 429, { error: 'too_many_streams' });
    streams++;
    let closed = false;
    let hb = null;
    let gone = null;
    const done = () => {
      if (closed) return;
      closed = true;
      streams--;
      listClients.delete(c);
      if (!listClients.size) snapSubs.delete(onListSnap);
      clearInterval(hb);
      clearInterval(gone);
    };
    const c = {
      send(text) {
        if (closed) return;
        try { res.write(text); } catch (_) { done(); }
      },
    };
    req.on('close', done);
    res.on('close', done);
    // Bun trap (lib/front-door.js D303): 'close' may never fire for a client that left; check the sockets too.
    gone = setInterval(() => {
      if ((req.destroyed && req.complete === false) || res.destroyed || (res.socket && res.socket.destroyed)) done();
    }, LIMITS.listStreamGoneMs);
    if (gone.unref) gone.unref();
    sseHead(res);
    hb = setInterval(() => c.send(': hb\n\n'), LIMITS.streamHeartbeatMs);
    if (hb.unref) hb.unref();
    listClients.add(c);
    snapSubs.add(onListSnap);
    const snap = goodSnap();
    if (snap) c.send(frameFor(snap, listSnapGen).text);
    if (!snap || listDue(listSnapshotMs)) rebuildList().catch(() => {});
    armListLoop();
  }

  // p45 S2 / D16 (+k176 lead / lane, +p53 parent / line): stamp taskName / spawnedBy / continues from deps.lineage (lib/tasks.js lineage). At most one
  // call outstanding (a build while one is out skips enrichment); a call that does not settle within
  // lineageMs is abandoned (signal.aborted, so its late results never write the reader's cache) and the
  // build publishes without fields. The slot frees when the underlying call settles. Never throws.
  let lineageBusy = false;
  const lineageMs = deps.lineageMs ?? LIMITS.lineageMs;
  async function enrichLineage(rows) {
    if (typeof deps.lineage !== 'function' || lineageBusy) return;
    const want = [...new Set(rows.flatMap((r) => r.keys || []))];
    if (!want.length) return;
    const signal = { aborted: false };
    let call;
    try { call = Promise.resolve(deps.lineage(want, { signal })); } catch (_) { return; }
    lineageBusy = true;
    call.then(() => {}, () => {}).then(() => { lineageBusy = false; });
    const TIMEOUT = {};
    let timer;
    const late = new Promise((res) => { timer = setTimeout(() => res(TIMEOUT), lineageMs); });
    let map = null;
    try { map = await Promise.race([call, late]); } catch (_) { map = null; } finally { clearTimeout(timer); }
    if (map === TIMEOUT) { signal.aborted = true; return; }
    if (!(map instanceof Map)) return;
    for (const r of rows) {
      const keys = r.keys || [];
      // k176: a key with its own task file wins; else a key resolved through its line file (lead/lane only).
      const name = keys.find((k) => map.has(k) && !(map.get(k) || {}).viaLine) || keys.find((k) => map.has(k));
      if (!name) continue;
      const v = map.get(name) || {};
      if (!v.viaLine) r.session.taskName = name;
      if (!v.viaLine && typeof v.spawnedBy === 'string') r.session.spawnedBy = v.spawnedBy;
      if (!v.viaLine && typeof v.continues === 'string') r.session.continues = v.continues;
      if (typeof v.lead === 'string') r.session.lead = v.lead;
      if (typeof v.lane === 'string') r.session.lane = v.lane;
      // p53 S1: the declared parent as read; a line-resolved row also names its line (the key minus one trailing
      // -N, the same rule lib/tasks.js lineage() resolved it by), so a parent can name a line.
      if (typeof v.parent === 'string') r.session.parent = v.parent;
      if (v.viaLine) r.session.line = name.replace(/-\d+$/, '');
    }
  }

  // k254: ONE bridge log line per build: `list-build ms=<total> steps=<name:ms,...> sessions=<n> ok|fail`.
  // tree/private/unread/describe/redo/lineage/screen are wall time; rows.* are summed over every row
  // (rows run listConcurrency at once, so a rows.* sum can exceed the build's total).
  const log = deps.log || ((line) => console.log(line));
  async function buildList() {
    const t0 = Date.now();
    const steps = {};
    let r = null;
    try { r = await buildListTimed(steps); return r; } finally {
      const n = r && r.body && Array.isArray(r.body.sessions) ? r.body.sessions.length : 0;
      const list = Object.entries(steps).map(([k, v]) => `${k}:${v}`).join(',');
      try { log(`list-build ms=${Date.now() - t0} steps=${list} sessions=${n} ${r && r.code === 200 ? 'ok' : 'fail'} mem=${memMb()} treeReads=${treeReads} threadStreams=${threadStreams}`); } catch (_) { /* logging never fails a build */ }
    }
  }
  // HMX28-01: process memory at the end of a build (MB): the device proof of the native-buffer growth.
  function memMb() {
    const m = process.memoryUsage();
    const mb = (b) => Math.round((b || 0) / 1048576);
    return `rss:${mb(m.rss)},heap:${mb(m.heapUsed)},ab:${mb(m.arrayBuffers)},ext:${mb(m.external)}`;
  }
  async function buildListTimed(steps) {
    const d = requestDeps();
    d.steps = steps;
    // k254b: one listing per transcript dir per build, shared by every pane's cwd join (sessions/join.js
    // buildMemo). This build only: single-row reads keep reading the dir themselves.
    d.dirListing = new Map();
    d.rowReuse = true;       // HMXL-002
    const counter = { n: 0 };
    d.counter = counter;
    d.rowKeys = new Set();   // HMX24-07: the row-cache keys this build used (rowCache.retain)
    d.statusSrc = new Map(); // p57 H1: row id -> 'hook' | 'transcript' | 'none' (finishRow), counted below
    d.claudeFg = new Set();  // p57 H3: row ids with a claude process in front (describeInner)
    // k254c: a waiting row's live menu comes from the last completed screen read (never awaited here).
    d.choicePeek = require('../config/limits').get('listBuild', 'choicePeek');
    // k254c: unread does not depend on the tree; both run at once. Keys seeded so the log line keeps its order.
    Object.assign(steps, { tree: 0, private: 0, unread: 0 });
    const unreadP = timed(d, 'unread', () => unreadBySurface()).catch(() => null);
    const all = await timed(d, 'tree', () => treeTabs(d.procSnapshot));
    if (!all) { delete steps.private; await unreadP; return { code: 502, body: { error: 'cmux_failed' } }; }
    const isPriv = await timed(d, 'private', () => privateCheck(all.map((e) => e.tab.id)));
    const tabs = all.filter((e) => !isPriv(e.tab.id));
    const by = await unreadP;
    // HMX24-07 (RSS growth on a busy Mac): kindMemo dropped a pane only when it was described as a terminal,
    // so every closed pane (tmux worker panes come and go all day, each with a new minted id) kept its entry
    // and its join for the life of the Bridge. A pane not in this build's tree is gone: drop it.
    const live = new Set(all.map((e) => e.tab.id));
    for (const k of kindMemo.keys()) if (!live.has(k)) kindMemo.delete(k);
    for (const k of kindSeen.keys()) if (!live.has(k)) kindSeen.delete(k);
    for (const k of [...rowRecs.keys()]) if (!tabs.some((e) => `${machineId}:${e.tab.id}` === k)) rowRecs.delete(k);
    for (const k of [...dirtyRows]) if (!tabs.some((e) => `${machineId}:${e.tab.id}` === k)) dirtyRows.delete(k);
    const memoBefore = new Map(kindMemo);   // D299: what each pane remembered before this build
    const unreadOf = (e) => (by ? by.has(String(e.tab.id).toUpperCase()) : null);
    const results = [];
    steps.describe = 0;
    await timed(d, 'describe', async () => {
      results.push(...await pool(tabs, LIMITS.listConcurrency, (e) => describe(e, d, unreadOf(e))));
    });
    // D299 (Bridge 0.3.4, mini: a worker row vanished for 4-40 s, folded into the CHIEF pane in the same
    // cwd): a cwd-fallback join is the newest transcript in the cwd's project dir, which with two claude
    // panes there can be the OTHER pane's session. A session a pane holds by its own process or hook event
    // is that pane's; any other pane whose cwd guess landed on it is described again with every such
    // session excluded (it then finds its own transcript, or keeps its kind without a join).
    const claimed = new Map();   // sessionId -> the row that holds it by process/event
    results.forEach((r, i) => { if (r.join && r.join.via !== 'cwd' && !claimed.has(r.join.sessionId)) claimed.set(r.join.sessionId, i); });
    const redo = [];
    results.forEach((r, i) => {
      if (r.join && r.join.via === 'cwd' && claimed.has(r.join.sessionId) && claimed.get(r.join.sessionId) !== i) redo.push(i);
    });
    if (redo.length) {
      const t = Date.now();
      const redoCounter = { n: 0 };
      const dx = { ...d, excludeSessionIds: new Set(claimed.keys()), forceDescribe: true, counter: redoCounter };
      await pool(redo, LIMITS.listConcurrency, async (ri) => {
        const e = tabs[ri];
        const prev = memoBefore.get(e.tab.id);   // this build's first pass remembered the stolen join
        if (prev) kindMemo.set(e.tab.id, prev); else kindMemo.delete(e.tab.id);
        results[ri] = await describe(e, dx, unreadOf(e));
      });
      steps.redo = Date.now() - t;
      lastCalls = { initial: counter.n, redo: redoCounter.n };
    } else lastCalls = { initial: counter.n, redo: 0 };
    // A11: one claude transcript session is one list row. A tmux session shown by a cmux surface
    // (attach client) can also surface as a tmux-only orphan; it folds into the cmux surface entry (it
    // takes input best), else into the first. Keyed by the transcript sessionId, never by surface/title.
    // D299: two live cmux panes are two rows even when they resolve to one sessionId; only rows that are
    // not cmux surfaces fold.
    const groups = new Map();
    const keyOf = (r) => (r.session.kind === 'claude' || r.session.kind === 'codex') && r.join && `${r.session.kind}:${r.join.sessionId}`;   // p46: a Codex cmux pane and its tmux orphan are one session too
    for (const r of results) {
      const k = keyOf(r);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    // The survivor lists the ids it replaced (aliases), so the app can move pins and unread to it.
    const folded = new Set();
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const w = g.find((r) => r.session.reach === 'cmux') || g[0];
      for (const r of g) {
        if (r === w || r.session.reach === 'cmux') continue;
        (w.session.aliases = w.session.aliases || []).push(r.session.id);
        folded.add(r);
      }
    }
    const kept = results.filter((r) => !folded.has(r));
    rowCache.retain(d.rowKeys);   // HMX24-07: entries this build did not use (closed panes, gone transcripts) leave
    await timed(d, 'lineage', () => enrichLineage(kept));
    const sessions = kept.map((r) => r.session);
    // p65 S1: an agent's own menu open in a Thread row's pane (no screen read unless a "/" send or an open menu).
    for (const s of sessions) applyPaneMenu(s);
    const claims = new Map();
    results.forEach((r, i) => { if (r.join && r.join.via !== 'cwd' && !claims.has(r.join.sessionId)) claims.set(r.join.sessionId, tabs[i].tab.id); });
    lastClaims = claims;
    const codexByRollout = new Map();
    kept.forEach((r) => { if (r.join && r.join.kind === 'codex' && r.join.via === 'cwd') codexByRollout.set(r.join.sessionId, (codexByRollout.get(r.join.sessionId) || 0) + 1); });   // after the fold: one session = one pane
    lastAmbiguous = new Set([...codexByRollout].filter(([, n]) => n > 1).map(([sid]) => sid));
    // p41 D189 (additive): Remote Desktop TCC setup status, so the app can say "needs setup on this Mac".
    let screen = null;
    if (deps.screenStatus) { try { screen = await timed(d, 'screen', () => deps.screenStatus()); } catch (_) { screen = null; } }
    // HMXL-001: row id (and each folded alias) -> { session, join }; the join stays internal, never serialized.
    const rows = new Map();
    for (const r of kept) {
      const ent = { session: r.session, join: r.join || null };
      rows.set(r.session.id, ent);
      for (const a of r.session.aliases || []) if (!rows.has(a)) rows.set(a, ent);
    }
    // p57 H1: per build, how many Claude rows have hook events, only transcript turn records, or neither.
    const src = { claude: 0, hook: 0, transcript: 0, none: 0, at: d.now() };
    for (const s of sessions) { const k = d.statusSrc.get(s.id); if (k) { src.claude++; src[k]++; } }
    lastStatusSource = src;
    // p57 H3: Claude rows (claude in front, or drawn as claude) and how many are drawn as terminal. Every Claude row
    // terminal is the symptom of lost pane links: bridge.js runs health once (debounced).
    const pn = { claude: 0, terminal: 0, at: d.now() };
    for (const s of sessions) {
      if (s.kind !== 'claude' && !d.claudeFg.has(s.id)) continue;
      pn.claude++;
      if (s.kind === 'terminal') pn.terminal++;
    }
    if (deps.onSymptom && symptomOf(pn)) { try { deps.onSymptom(symptomOf(pn)); } catch (_) { /* never fails a build */ } }
    return { code: 200, body: { machineId, sessions, ...(screen ? { screen } : {}) }, rows };
  }
  // p57 H1: where a row's status events came from (rec.events: hook events, else sessions/status.js transcriptEvents).
  function statusSourceOf(events) {
    if (!events || !events.length) return 'none';
    return events.some((e) => e && e.source !== 'transcript') ? 'hook' : 'transcript';
  }

  async function thread(res, entry, u) {
    const d = requestDeps();
    const { session, join } = await describeRow(entry, d, await unreadFor(entry.tab));
    if (session.kind === 'codex') return codexThread(res, session, join, u);
    const o = join && await safeOpen(join.path);
    if (!o) return send(res, 200, { title: session.title, messages: [], cursor: null });
    let amap = new Map();
    try { amap = await subagents.agentIdMap(join.path); } catch (_) { amap = new Map(); }
    return page(res, u, join.path, o, { sessionId: session.id, agentIdFor: (tu) => amap.get(tu), uploadRoot: uploadRoot() }, session.title);
  }

  // p46: a Codex pane's Thread. `unsupported` only when no thread can be shown honestly: no readable rollout
  // ('codex'), an old-format rollout ('codex', from the reader), or a pane that shares its rollout guess with
  // another pane ('codex-ambiguous'). The path goes through safeOpen like every transcript read.
  async function codexThread(res, session, join, u) {
    const none = (unsupported) => send(res, 200, { title: session.title, messages: [], cursor: null, unsupported });
    if (!join || join.kind !== 'codex') return none('codex');
    if (codexAmbiguous(join)) return none('codex-ambiguous');
    const o = await safeOpen(join.path);
    if (!o) return none('codex');
    const before = u.searchParams.get('before');
    const lim = Number(u.searchParams.get('limit'));
    try {
      const t = await codexT.readThread(join.path, { before: before == null || before === '' ? undefined : before,
        limit: Number.isFinite(lim) && lim > 0 ? Math.min(lim, LIMITS.pageMax) : undefined, fs: shim(o.fh) });
      if (t.unsupported) return none(t.unsupported);
      send(res, 200, { title: t.title || session.title, messages: t.messages, cursor: t.cursor });
    } catch (e) {
      if (e instanceof codexT.BadCursorError || (e && e.code === 'bad_cursor')) return send(res, 400, { error: 'bad_cursor' });
      send(res, 500, { error: 'thread_failed' });
    }
  }

  // One Thread page of an open transcript (main or sub-agent): the cursor is the reader's own.
  async function page(res, u, p, o, ro, fallbackTitle) {
    const before = u.searchParams.get('before');
    const lim = Number(u.searchParams.get('limit'));
    try {
      const t = await readThread(p, { ...ro, before: before == null || before === '' ? undefined : before,
        limit: Number.isFinite(lim) && lim > 0 ? Math.min(lim, LIMITS.pageMax) : undefined, fs: shim(o.fh) });
      send(res, 200, { title: t.title || fallbackTitle, messages: t.messages, cursor: t.cursor });
    } catch (e) {
      if (e instanceof BadCursorError || (e && e.code === 'bad_cursor')) return send(res, 400, { error: 'bad_cursor' });
      send(res, 500, { error: 'thread_failed' });
    }
  }

  async function attachment(res, entry, nRaw) {
    if (!/^\d+$/.test(nRaw) || nRaw.length > LIMITS.attachmentIndexDigits) return send(res, 400, { error: 'bad_index' });
    const { session, join } = await describeRow(entry, requestDeps(), null);
    const o = join && session.kind === 'claude' && await safeOpen(join.path);
    if (!o) return send(res, 404, { error: 'not_found' });
    let a = null;
    try { a = await readAttachment(join.path, Number(nRaw), { fs: shim(o.fh) }); } catch (_) { a = null; }
    if (!a) return send(res, 404, { error: 'not_found' });
    if (!IMAGE_MIME.test(a.mime)) return send(res, 415, { error: 'unsupported_media' });
    if (a.data.length > LIMITS.attachmentMaxBytes) return send(res, 413, { error: 'too_large' });
    res.writeHead(200, { 'content-type': a.mime, 'content-length': a.data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(a.data);
  }

  // M1: transcript path -> {root, dev, ino, size, mtimeMs, end, rels}. LRU, LIMITS.uploadRefsCacheMax
  // entries. Same file grown: only the appended lines are scanned; replaced/shrunk/touched-in-place or a
  // new root: rescanned. Takes ownership of o.fh (uploadRefs closes it).
  const refsCache = new Map();
  async function referencedUploads(p, o, root) {
    const st = o.st;
    let c = refsCache.get(p);
    if (c) refsCache.delete(p);
    const same = c && c.root === root && c.dev === st.dev && c.ino === st.ino;
    if (same && c.size === st.size && c.mtimeMs === st.mtimeMs) { await o.fh.close().catch(() => {}); refsCache.set(p, c); return c.rels; }
    const from = same && st.size > c.size ? c.end : 0;
    const r = await uploadRefs(p, { uploadRoot: root, from, fs: shim(o.fh) });
    const rels = from ? c.rels : new Set();
    for (const x of r.rels) if (rels.size < LIMITS.uploadRefsPerSession) rels.add(x);
    c = { root, dev: st.dev, ino: st.ino, size: r.size, mtimeMs: st.mtimeMs, end: r.end, rels };
    refsCache.set(p, c);
    while (refsCache.size > LIMITS.uploadRefsCacheMax) refsCache.delete(refsCache.keys().next().value);
    return rels;
  }

  // D57 GET /cmux/sessions/:id/upload/:rel — an uploaded image the thread shows inline. Only a file whose
  // real path is inside the upload directory, with an image extension, under the size cap.
  // M1: and only a rel THIS session's transcript (human messages) references; a rel another session
  // (a private one included) typed is 404 here.
  // D65: the default (?size=thumb) is a JPEG thumbnail (sessions/thumbs.js), immutable-cached; ?size=full
  // is the original. Same session binding and containment for both.
  async function upload(res, entry, relRaw, u) {
    let rel;
    try { rel = decodeURIComponent(relRaw); } catch (_) { return send(res, 400, { error: 'bad_path' }); }
    const size = (u && u.searchParams.get('size')) || 'thumb';
    if (size !== 'thumb' && size !== 'full') return send(res, 400, { error: 'bad_size' });
    const root = uploadRoot();
    const { session, join } = await describeRow(entry, requestDeps(), null);
    const o = root && join && session.kind === 'claude' && await safeOpen(join.path);
    if (!o) return send(res, 404, { error: 'not_found' });
    let refs = null;
    try { refs = await referencedUploads(join.path, o, root); } catch (_) { refs = null; }
    if (!refs || !refs.has(rel)) return send(res, 404, { error: 'not_found' });
    if (size === 'thumb') {
      const read = (r, rt, o2) => uploads.readUpload(r, rt, { ...(o2 || {}), maxBytes: LIMITS.uploadMaxBytes });
      const t = await thumbStore.get(rel, root, read);
      if (!t) return send(res, 404, { error: 'not_found' });
      if (t.kind === 'error') return send(res, t.status, { error: t.code });
      const thumb = t.kind === 'thumb';
      res.writeHead(200, { 'content-type': thumb ? 'image/jpeg' : t.mime, 'content-length': t.data.length,
        'cache-control': thumb ? 'private, max-age=31536000, immutable' : 'no-store', 'x-content-type-options': 'nosniff',
        'x-cmux-thumb': thumb ? (t.cached ? 'hit' : 'miss') : 'fallback' });
      return res.end(t.data);
    }
    const a = await uploads.readUpload(rel, root, { maxBytes: LIMITS.uploadMaxBytes });
    if (!a) return send(res, 404, { error: 'not_found' });
    if (a.tooLarge) return send(res, 413, { error: 'too_large' });
    res.writeHead(200, { 'content-type': a.mime, 'content-length': a.data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(a.data);
  }

  // A codex pane tails its rollout with the Codex reader, or gets one `unsupported` event when it has no readable
  // rollout or shares its guess with another pane (p46). Every
  // status poll re-reads the tree; a pane that is gone gets a `gone` event and the response ends.
  async function stream(req, res, entry) {
    if (streams >= LIMITS.maxStreams) return send(res, 429, { error: 'too_many_streams' });
    streams++;
    threadStreams++;
    const id = `${machineId}:${entry.tab.id}`;
    let closed = false;
    let tailAbort = null;
    let path0 = null;
    let lastStatus = null;
    let stopJoin = () => {};
    let codexState = null;   // p46: 'tail' | 'ambiguous' | 'unreadable' for a Codex pane, else null
    let codexPath = null;
    let st = null;
    const emit = (ev) => { if (!closed) res.write(`data: ${redactTokens(JSON.stringify({ ...ev, session: id }))}\n\n`); };
    const done = () => {
      if (closed) return;
      closed = true;
      streams--;
      threadStreams--;
      snapSubs.delete(onSnap);
      stopJoin();
      if (tailAbort) tailAbort.abort();
      if (st) clearInterval(st);
      clearInterval(hb);
    };
    req.on('close', done);
    res.on('close', done);
    sseHead(res);
    const hb = setInterval(() => { if (!closed) res.write(': hb\n\n'); }, LIMITS.streamHeartbeatMs);
    let first;
    try { first = await describeRow(entry, requestDeps(), await unreadFor(entry.tab)); } catch (_) { first = null; }
    if (closed) return;
    // p46: a Codex pane with no readable rollout yet says so once; the join watcher binds it when one appears.
    if (first && first.session.kind === 'codex' && !(first.join && first.join.kind === 'codex')) { codexState = 'unreadable'; emit({ type: 'unsupported', unsupported: 'codex' }); }
    if (first) lastStatus = first.session.status;
    const startTail = (p) => {
      if (tailAbort) tailAbort.abort();
      const ac = new AbortController();
      tailAbort = ac;
      const agentIdFor = subagents.agentIdLookup(p);   // cached per session; never re-read on a status tick
      (async () => {
        try {
          for await (const msg of tailThread(p, null, { signal: ac.signal, sessionId: id, fs: guardedFs, agentIdFor, uploadRoot: uploadRoot(), onReset: () => emit({ type: 'reset' }) })) {
            if (ac.signal.aborted) break;
            emit({ type: 'msg', msg });
          }
        } catch (_) { /* a broken tail ends quietly; the join watcher may start another */ }
      })();
    };
    // p46: tail a Codex rollout with the Codex reader (never the Claude one). Re-run by the join watcher on a
    // path change and by every status tick, so a second pane opening in the same cwd flips this one to
    // 'ambiguous' (one `unsupported` event, tail stopped) and back to 'tail' (`reset`, then the tail) when it
    // stops being ambiguous.
    const applyCodex = (j) => {
      if (closed) return;
      const want = codexAmbiguous(j) ? 'ambiguous' : 'tail';
      if (want === codexState && j.path === codexPath) return;
      const was = codexState;
      codexState = want;
      codexPath = j.path;
      if (tailAbort) { tailAbort.abort(); tailAbort = null; }
      if (want === 'ambiguous') { emit({ type: 'unsupported', unsupported: 'codex-ambiguous' }); return; }
      if (was === 'ambiguous' || was === 'unreadable') emit({ type: 'reset' });
      const ac = new AbortController();
      tailAbort = ac;
      (async () => {
        try {
          for await (const msg of codexT.tailThread(j.path, null, { signal: ac.signal, fs: guardedFs, onReset: () => emit({ type: 'reset' }) })) {
            if (ac.signal.aborted) break;
            emit({ type: 'msg', msg });
          }
          // The generator ends without an abort only for an old-format rollout: nothing to tail.
          if (!ac.signal.aborted) emit({ type: 'unsupported', unsupported: 'codex' });
        } catch (_) { /* a broken tail ends quietly; the join watcher may start another */ }
      })();
    };
    const every = (fn) => setInterval(fn, joinPollMs);
    // D299: every poll excludes the sessions other panes hold, as of the newest list build.
    const joinDeps = { ...liveDeps(), setInterval: every };
    Object.defineProperty(joinDeps, 'excludeSessionIds', { enumerable: true, get: () => excludeFor(entry.tab.id) || undefined });
    stopJoin = watchJoin(joinSurface(entry.tab), (j) => {
      if (closed) return;
      if (path0 != null && j.path !== path0) emit({ type: 'reset' });
      path0 = j.path;
      // The join moved to a Codex rollout: never tail it with the Claude reader.
      if (j.kind === 'codex') { applyCodex(j); return; }
      codexState = null;
      codexPath = null;
      startTail(j.path);
    }, joinDeps);
    // Freshness: a status change reaches an open stream one build cycle after the change (freshMs scheduler wait
    // plus that build's duration); a stalled or failed build keeps the last good status. No absolute 2 s promise.
    // HMXL-001: status and gone come from accepted list-snapshot PUBLICATION, not from a per-stream tree read.
    // gone = the row is absent from 2 consecutive accepted builds (counted per build generation, reset on
    // presence; failed builds publish nothing, and a repeated read of one snapshot is ignored).
    let seenGen = -1;
    let absent = 0;
    function onSnap(snap, gen, initial) {
      if (closed || !snap || !snap.rows) return;
      if (!initial) { if (gen === seenGen) return; seenGen = gen; }
      const ent = snap.rows.get(id);
      if (!ent) {
        if (initial) return;   // not seen yet is not a build without the row
        if (++absent >= 2) { emit({ type: 'gone' }); res.end(); done(); }
        return;
      }
      absent = 0;
      if (initial) seenGen = gen;
      const { session, join: nowJoin } = ent;
      if (session.kind === 'codex' && nowJoin && nowJoin.kind === 'codex') {
        if (path0 != null && nowJoin.path !== path0) emit({ type: 'reset' });   // same rule as the join watcher; it then sees path0 already moved
        path0 = nowJoin.path;
        applyCodex(nowJoin);
      }
      if (!closed && session.status !== lastStatus) {
        emit({ type: 'status', status: session.status });
        lastStatus = session.status;
      }
    }
    snapSubs.add(onSnap);
    listAskedAt = listNow();
    if (listSnapshotMs) {
      armListLoop();
      const g = goodSnap();
      if (g) { try { onSnap(g, listSnapGen, true); } catch (_) { /* isolated */ } }
      else rebuildList().catch(() => {});
    } else {
      // listSnapshotMs 0 (no list loop; every GET builds): the stream asks for a shared build itself.
      st = setInterval(() => { rebuildList().catch(() => {}); }, statusPollMs);
    }
  }

  // ---- A10 sub-agents ----------------------------------------------------------------------------
  // The session's main transcript, real and checked, or null (not claude / no join / refused).
  async function mainTranscript(entry) {
    const { session, join } = await describeRow(entry, requestDeps(), null);
    if (session.kind !== 'claude' || !join) return { session, path: null };
    const o = await safeOpen(join.path);
    if (!o) return { session, path: null };
    await o.fh.close().catch(() => {});
    return { session, path: join.path };
  }

  async function subagentList(res, entry) {
    const { path: tp } = await mainTranscript(entry);
    if (!tp) return send(res, 200, { subagents: [], total: 0 });
    const r = await subagents.listSubagents(tp, { home, now: Date.now() });
    send(res, 200, { subagents: r.subagents, total: r.total });
  }

  async function subagentThread(res, entry, agentId, u) {
    const { session, path: tp } = await mainTranscript(entry);
    const o = tp && await subagents.openSubagent(tp, agentId, { home });
    if (!o) return send(res, 404, { error: 'not_found' });
    const meta = await subagents.subagentMeta(tp, agentId);
    return page(res, u, o.path, o, { sessionId: session.id, sidechain: true }, (meta && typeof meta.description === 'string' && meta.description) || session.title);
  }

  async function subagentStream(req, res, entry, agentId) {
    const { session, path: tp } = await mainTranscript(entry);
    const probe = tp && await subagents.openSubagent(tp, agentId, { home });
    if (!probe) return send(res, 404, { error: 'not_found' });
    await probe.fh.close().catch(() => {});
    if (streams >= LIMITS.maxStreams) return send(res, 429, { error: 'too_many_streams' });
    streams++;
    const id = session.id;
    let closed = false;
    const ac = new AbortController();
    const emit = (ev) => { if (!closed) res.write(`data: ${redactTokens(JSON.stringify({ ...ev, session: id, agentId }))}\n\n`); };
    const done = () => {
      if (closed) return;
      closed = true;
      streams--;
      ac.abort();
      clearInterval(hb); clearInterval(st);
    };
    req.on('close', done);
    res.on('close', done);
    sseHead(res);
    const hb = setInterval(() => { if (!closed) res.write(': hb\n\n'); }, LIMITS.streamHeartbeatMs);
    // Every open re-runs the full sub-agent check (the path the reader passes is ignored).
    const subFs = { async open() { const o = await subagents.openSubagent(tp, agentId, { home }); if (!o) { const e = new Error('refused'); e.code = 'ENOENT'; throw e; } return o.fh; } };
    (async () => {
      try {
        for await (const msg of tailThread(probe.path, null, { signal: ac.signal, sessionId: id, sidechain: true, fs: subFs, onReset: () => emit({ type: 'reset' }) })) {
          if (ac.signal.aborted) break;
          emit({ type: 'msg', msg });
        }
      } catch (_) { /* a broken tail ends quietly */ }
    })();
    const st = setInterval(async () => {
      try {
        const now = await findTab(id);
        if (closed || now === null) return;
        if (!now) { emit({ type: 'gone' }); res.end(); done(); }
      } catch (_) { /* next tick */ }
    }, statusPollMs);
  }

  // true when answered. `u` is the parsed URL.
  function handle(req, res, u) {
    const p = u.pathname;
    if (p === '/cmux/sessions-stream') {
      if (req.method !== 'GET') return false;
      listStream(req, res);
      return true;
    }
    if (p === '/cmux/sessions') {
      if (req.method !== 'GET') return false;
      list(res).catch(() => send(res, 500, { error: 'sessions_failed' }));
      return true;
    }
    const sm = /^\/cmux\/sessions\/([^/]+)\/subagents(?:\/([^/]+)\/(thread|thread-stream))?$/.exec(p);
    if (sm && req.method === 'GET') {
      let id;
      let agentId = null;
      try { id = decodeURIComponent(sm[1]); if (sm[2] != null) agentId = decodeURIComponent(sm[2]); } catch (_) { send(res, 404, { error: 'not_found' }); return true; }
      if (agentId != null && !subagents.isAgentId(agentId)) { send(res, 400, { error: 'bad_agent_id' }); return true; }
      (async () => {
        const entry = await findTab(id);
        if (entry === null) return send(res, 502, { error: 'cmux_failed' });
        if (!entry) return send(res, 404, { error: 'not_found' });
        if (await refusePrivate(res, entry)) return;
        if (agentId == null) return subagentList(res, entry);
        if (sm[3] === 'thread') return subagentThread(res, entry, agentId, u);
        return subagentStream(req, res, entry, agentId);
      })().catch(() => { if (!res.headersSent) send(res, 500, { error: 'sessions_failed' }); });
      return true;
    }
    const m = /^\/cmux\/sessions\/([^/]+)\/(thread|thread-stream|attachment\/([^/]+)|upload\/([^/]+))$/.exec(p);
    if (!m || req.method !== 'GET') return false;
    let id;
    try { id = decodeURIComponent(m[1]); } catch (_) { send(res, 404, { error: 'not_found' }); return true; }
    (async () => {
      const entry = await findTab(id);
      if (entry === null) return send(res, 502, { error: 'cmux_failed' });
      if (!entry) return send(res, 404, { error: 'not_found' });
      if (await refusePrivate(res, entry)) return;
      if (m[2] === 'thread') return thread(res, entry, u);
      if (m[2] === 'thread-stream') return stream(req, res, entry);
      if (m[4] != null) return upload(res, entry, m[4], u);
      return attachment(res, entry, m[3]);
    })().catch(() => { if (!res.headersSent) send(res, 500, { error: 'sessions_failed' }); });
    return true;
  }

  // A tmux-only session's surface (a minted tmux id no cmux pane has) -> {socket, pane}, for the
  // bridge's /cmux/send and /cmux/key to type into it with tmux. null for anything cmux owns.
  async function tmuxTarget(surface) {
    if (backend !== 'cmux') return null;
    try { return await procs.tmuxTargetFor(surface, { procSnapshot: sharedSnapshot }); } catch (_) { return null; }
  }
  // D140: where a KEY for this surface goes: a minted tmux-only id or a cmux pane attached to a tmux session.
  async function tmuxKeyTarget(surface) {
    if (backend !== 'cmux') return null;
    try {
      // HMX25-01: a surface no tree read has seen yet costs one tree read for its title.
      if (!tabTitles.has(surface) && loadTree) { try { rememberTitles(await loadTree()); } catch (_) { /* no title: env rules only */ } }
      return await procs.tmuxKeyTargetFor(surface, { procSnapshot: sharedSnapshot }, tabTitles.get(surface));
    } catch (_) { return null; }
  }

  // A14 POST /cmux/choose (bridge.js reads the body): recompute the surface's choice NOW and execute
  // the pick only if it is still the same question and the same option. io = {pressKey, sendText}.
  async function choose(b, io) {
    const surface = String((b && b.surface) || '');
    const index = b && Number.isInteger(b.index) ? b.index : -1;
    const form = !!b && Array.isArray(b.answers);   // A17 askForm: {choiceId, answers:[{q, picks}|{q, other}]}
    if (!b || typeof b.choiceId !== 'string' || (!form && (typeof b.label !== 'string' || index < 0))) return { code: 400, body: { error: 'bad_json' } };
    const tabs = await treeTabs();
    if (!tabs) return { code: 502, body: { error: 'cmux_failed' } };
    const entry = tabs.find((x) => x.tab.id === surface);
    if (!entry) return { code: 404, body: { error: 'not_found' } };
    const d = requestDeps();
    d.freshChoice = true;
    dirtyRows.add(`${machineId}:${entry.tab.id}`);   // HMXL-002
    const { session } = await describeRow(entry, d, await unreadFor(entry.tab));
    if (form) return choices.commitForm({ current: session.choice || null, choiceId: b.choiceId, answers: b.answers, surface }, io);
    return choices.commit({ current: session.choice || null, choiceId: b.choiceId, index, label: b.label, surface }, io);
  }

  // A16 POST /cmux/session-name {sessionId, name}: sessionId is the Session.id. Empty name clears.
  async function rename(b) {
    if (!b || typeof b.sessionId !== 'string' || !b.sessionId || b.sessionId.length > LIMITS.idMax) return { code: 400, body: { error: 'bad_id' } };
    const v = names.validateName(b.name, LIMITS);
    if (v.error) return { code: 400, body: { error: v.error } };
    const entry = await findTab(b.sessionId);
    if (entry === null) return { code: 502, body: { error: 'cmux_failed' } };
    if (!entry) return { code: 404, body: { error: 'not_found' } };
    const pv = (await privateCheck([entry.tab.id]))(entry.tab.id);   // S2p
    if (pv) return pv === 'private' ? { code: 423, body: { error: 'private' } } : { code: 503, body: { error: 'gate_unavailable' } };
    const d = requestDeps();
    let join = null;
    if (entry.tab.type !== 'browser') { try { join = await joinRow(entry, d); } catch (_) { join = null; } }
    const r = nameStore.set(nameKey(join, entry.tab), v.name);
    dirtyRows.add(`${machineId}:${entry.tab.id}`);   // HMXL-002: re-describe this row id on the next build
    if (!r.ok) return { code: r.error === 'names_full' ? 409 : 400, body: { error: r.error } };
    invalidateList();   // D272: the next list shows the new name, not the snapshot from before it
    const { session } = await describeRow(entry, d, await unreadFor(entry.tab));
    return { code: 200, body: { ok: true, sessionId: b.sessionId, name: r.name || null, title: session.title } };
  }

  // HMX24-07: sizes of the maps kept across builds, for tests and the memory check.
  const cacheSizes = () => ({ listStreams: listClients.size, kindMemo: kindMemo.size, rowCache: rowCache.size, rowRecs: rowRecs.size, calls: { ...lastCalls } });
  // HMX216 G: procSnapshot = the shared ps+tmux snapshot (LIMITS.procSnapshotTtlMs), so bridge.js reads tmux
  // session <-> surface from it instead of its own list-sessions + show-environment per session.
  // p57 H1: the newest list build's status-source counts (lib/health.js status-source), null before the first build.
  const statusSource = () => (lastStatusSource ? { ...lastStatusSource } : null);
  // p57 H3: the health `panes` check: tmux sessions running claude whose cmux client has no live surface link
  // (procs.unlinkedPanes).
  async function panes() {
    if (backend !== 'cmux') return { unlinked: [] };
    const ws = await loadTree();
    if (!ws) return null;
    const live = [];
    for (const w of ws) for (const t of w.tabs || []) if (t && t.id && t.type !== 'browser') live.push({ id: t.id, title: t.title || '', workspace: w.id || null });
    const unlinked = await procs.unlinkedPanes(live, { home, procSnapshot: sharedSnapshot, surfaceLines });
    return { unlinked };
  }
  const relinkPanes = (unlinked) => procs.relinkPanes(unlinked, { log, tmuxAt: deps.tmuxAt });
  // p65 S1: bridge.js cmuxSend calls this for a send whose text starts with "/".
  const markSlash = (surface) => choices.markSlash(surface);
  return { handle, tmuxTarget, tmuxKeyTarget, choose, rename, invalidateList, cacheSizes, procSnapshot: sharedSnapshot, statusSource, panes, relinkPanes, markSlash };
}

module.exports = { createSessionRoutes, LIMITS, accountErrorOf, symptomOf };
