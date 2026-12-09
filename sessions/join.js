'use strict';
// p41 pane <-> transcript join: which transcript file a pane is showing. Two exports:
//
//   transcriptFor(surfaceId, deps) -> Promise<{kind:'claude'|'codex', path, sessionId, via}|null>
//   watchJoin(surfaceId, onChange, deps) -> stop()
//
// Primary signal is the radar hook-event log: the newest event for the surface that carries a
// transcriptPath (the same lookup detect.js uses, so a /clear or /resume, which starts a new
// sessionId and file under the same pane, shows up as soon as its hook fires). Without events:
//   Claude  the pane's cwd slugged like Claude Code does (every non-alphanumeric -> '-', so / and .
//           both become -) -> ~/.claude/projects/<slug>/*.jsonl, newest mtime at or after the
//           process start.
//   Codex   ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, newest first; line 1 is a `session_meta`
//           record whose payload carries {id, cwd}. Only that first line is read, per candidate.
// When both agents have a candidate the newer file wins.
//
// D299: every join says how it was found (via: 'process' | 'event' | 'cwd'). The cwd fallback is a guess:
// with two claude panes in one cwd the newest file is whichever pane is busiest, so a caller that knows
// which sessions other panes really hold passes deps.excludeSessionIds (a Set) and the fallback skips them.
//
// k235: a transcript whose rows say "entrypoint":"sdk-cli" is a headless `claude -p` run. Started inside a
// pane it inherits CMUX_SURFACE_ID, so its hook events name the pane; it must never become the pane's
// thread (any candidate: process, event or cwd). The entrypoint is read once per file from its head (the
// first row that carries one, at most HEADLESS_HEAD_MAX bytes) and cached; unknown or absent = as before.
//
// The event log, the clock, the file system and the pane cwd/start time are injected (deps), so tests
// never touch a real disk. cwdFor/startedAt are the bridge's to supply on cmux (its workspace cwd);
// the defaults only know tmux panes (`%N`).
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const { latestSurfaceEvent } = require('./detect');
const tmuxCli = require('../lib/tmux-cli');

// How often watchJoin re-resolves. A hook-driven switch lands in the log within a poll; the fallback
// (no hooks) needs the poll anyway. LIMITS.md row.
const WATCH_POLL_MS = 5000;
// Codex files are walked newest day first; this bounds how many first lines one resolve reads.
const MAX_CODEX_CANDIDATES = 200;
const TMUX_TIMEOUT = 3000;

// k235: how far into a transcript the entrypoint is looked for. A headless prompt can be ~120 KB, and the
// entrypoint key sits after `message` in a user row.
const HEADLESS_HEAD_MAX = 1024 * 1024;
// k254 (LIMITS.md rows): the first head window read for the entrypoint. A row that names it within this
// window decides the file with no 1 MB read; only a first row longer than this reads HEADLESS_HEAD_MAX.
const HEADLESS_HEAD_FIRST = 64 * 1024;
// k254: most UNCACHED transcript heads one cwd join reads (newest first). A dir holding thousands of
// headless runs costs this many reads per resolve until every head is cached; the join waits a resolve or two.
const CWD_HEAD_READS_MAX = 64;

const slugOf = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');
const isCodexPath = (p) => /[\\/]\.codex[\\/]sessions[\\/]/.test(String(p));

// ---- path containment ----------------------------------------------------------------------------
// A transcript path is served to the phone later, and a hook event is just a line in a log any local
// writer can append to. So a path is used only when it is a `.jsonl` file that, once symlinks and
// `..` are resolved, sits inside the agents' own transcript roots.
// A11: also the per-account config dirs `cswap run` makes: ~/.claude-swap-backup/sessions/<n-email>/projects.
// Nothing else is added to the allow-list.
const SWAP = { dir: ['.claude-swap-backup', 'sessions'], maxAccounts: 64 };   // LIMITS.md row: maxAccounts
const rootsOf = (home) => [path.join(home, '.claude', 'projects'), path.join(home, '.codex', 'sessions')];
const swapBase = (home) => path.join(home, ...SWAP.dir);
const isSwapProjects = (home, r) => {
  const b = swapBase(home) + path.sep;
  if (!r.startsWith(b)) return false;
  const parts = r.slice(b.length).split(path.sep);
  return parts.length > 2 && parts[0] && parts[1] === 'projects';
};
// k254b: a list build hands every pane one Map (deps.dirListing); a directory listing (and the file mtimes
// it carries) is read once per build and shared. Absent (single-row reads, watchers): read every time.
// Scoped to one build, so nothing is kept across builds: no staleness and no size limit.
function buildMemo(deps, key, make) {
  const m = deps && deps.dirListing;
  if (!m) return make();
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}
function swapRoots(home, fs, deps) {
  return buildMemo(deps, `swap\0${home}`, async () => {
    let names = [];
    try { names = await fs.readdir(swapBase(home)); } catch (_) { return []; }
    return names.slice(0, SWAP.maxAccounts).map((n) => path.join(swapBase(home), n, 'projects'));
  });
}
const within = (root, p) => p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// Cheap lexical screen (no disk): string, absolute, `.jsonl`, inside a root after `..` is collapsed.
function lexicallyAllowed(p, home) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || !p.endsWith('.jsonl')) return false;
  const r = path.resolve(p);
  return rootsOf(home).some((root) => within(root, r)) || isSwapProjects(home, r);
}

// The real, symlink-free path when `p` is allowed, else null. A missing file or root is not allowed.
async function allowedRealPath(p, deps) {
  const d = deps || {};
  const home = d.home || os.homedir();
  const fs = d.fs || defaultFs;
  if (!lexicallyAllowed(p, home)) return null;
  // HMX24-07: in a list build the realpaths (the file's and every root's) are resolved once and shared by
  // every pane (buildMemo); 40 panes asked for the same few files and roots several times each per build.
  const realOf = (x) => buildMemo(d, `rp\0${x}`, () => Promise.resolve().then(() => fs.realpath(x)).catch(() => null));
  try {
    const real = await realOf(path.resolve(p));
    if (!real || !real.endsWith('.jsonl')) return null;
    for (const root of [...rootsOf(home), ...(await swapRoots(home, fs, d))]) {
      const realRoot = await realOf(root);
      if (!realRoot) continue;
      if (within(realRoot, real)) return real;
    }
  } catch (_) { /* unresolvable: not allowed */ }
  return null;
}

const isAllowedTranscriptPath = async (p, deps) => (await allowedRealPath(p, deps)) !== null;

// ---- default injected pieces -------------------------------------------------------------------

const defaultFs = {
  readdir: (dir) => fsp.readdir(dir),
  realpath: (p) => fsp.realpath(p),
  stat: (p) => fsp.stat(p),
  // k235: the first n bytes of p (fewer at end of file), or null.
  async head(p, n) { return defaultFs.headFrom(p, 0, n); },
  // HMX28-01: n bytes of p from byte `from` (fewer at end of file), or null. The buffer is sized to what
  // the file holds (was a fresh n-byte buffer per read: 1 MB for a short transcript).
  async headFrom(p, from, n) {
    let fh;
    try {
      fh = await fsp.open(p, 'r');
      const { size } = await fh.stat();
      const len = Math.max(0, Math.min(n, size - from));
      if (!len) return '';
      const { buffer, bytesRead } = await fh.read(Buffer.allocUnsafe(len), 0, len, from);
      return buffer.toString('utf8', 0, bytesRead);
    } catch (_) { return null; } finally { if (fh) await fh.close().catch(() => {}); }
  },
  async firstLine(p) {
    let fh;
    try {
      fh = await fsp.open(p, 'r');
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
      const s = buffer.toString('utf8', 0, bytesRead);
      const nl = s.indexOf('\n');
      return nl < 0 ? s : s.slice(0, nl);
    } catch (_) { return null; } finally { if (fh) await fh.close().catch(() => {}); }
  },
};

function tmuxDisplay(paneId, format) {
  return require('../lib/mem-attribution').withSpawnSite('join.tmuxDisplay', () => new Promise((resolve) => {   // HMX216 G: static spawnsBy label
    execFile(tmuxCli.resolveTmuxBin(process.env.TMUX_BIN || ''),
      ['-S', process.env.TMUX_SOCKET || tmuxCli.defaultSocket(), 'display-message', '-p', '-t', paneId, format],
      { timeout: TMUX_TIMEOUT, env: require('../lib/secrets-stdin').childEnv() }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null));
  }));
}
const isPane = (id) => /^%\d+$/.test(String(id));
const defaultCwdFor = async (id) => (isPane(id) ? tmuxDisplay(id, '#{pane_current_path}') : null);
// tmux knows when the pane's process began; cmux gives no equivalent, so there the bound is unknown.
const defaultStartedAt = async (id) => {
  if (!isPane(id)) return null;
  const s = Number(await tmuxDisplay(id, '#{pane_start_time}'));
  return Number.isFinite(s) && s > 0 ? s * 1000 : null;
};

// ---- fallbacks -----------------------------------------------------------------------------------

async function list(fs, dir) { try { return await fs.readdir(dir); } catch (_) { return []; } }
async function mtimeOf(fs, p) { try { return (await fs.stat(p)).mtimeMs; } catch (_) { return 0; } }
// k254b: the same two, shared across one list build (buildMemo); a plain read without a build memo.
const listShared = (fs, dir, deps) => buildMemo(deps, `ls\0${dir}`, () => list(fs, dir));
const mtimeShared = (fs, p, deps) => buildMemo(deps, `mt\0${p}`, () => mtimeOf(fs, p));

// k235: path -> {mtime, entry}. entry: the entrypoint string once a row named one, '' when the head held
// none within HEADLESS_HEAD_MAX (decided: never read again), null while undecided (read again only when
// the file's mtime changes). One cache per injected fs.
const ENTRY_CACHE = new WeakMap();
// k254: was 2000. A project dir with more transcripts than that (a Mac with 4341 headless claude-mem runs)
// evicted every entry within one pass, so every list build re-read every head (~200 MB). An entry is a path
// plus two scalars (~200 B), so 20000 is a few MB.
const ENTRY_CACHE_MAX = 20000;
// The entrypoint named by a whole row of `text` (a cut last line is not read when `full`), else null.
function entryIn(text, full) {
  const lines = text.split('\n');
  const whole = full ? lines.length - 1 : lines.length;
  for (let i = 0; i < whole; i++) {
    if (lines[i].indexOf('"entrypoint"') < 0) continue;
    try { const r = JSON.parse(lines[i]); if (r && typeof r.entrypoint === 'string') return r.entrypoint; } catch (_) { /* torn */ }
  }
  return null;
}
// A head that filled its window (a split multi-byte char at the cut decodes to U+FFFD: allow 4 bytes).
const filled = (text, n) => Buffer.byteLength(text, 'utf8') >= n - 4;
// budget (k254): { left } uncached reads this resolve may still spend; undefined when spent (undecided).
async function entrypointOf(fs, p, mtime, budget) {
  if (typeof fs.head !== 'function') return null;
  let cache = ENTRY_CACHE.get(fs);
  if (!cache) { cache = new Map(); ENTRY_CACHE.set(fs, cache); }
  const hit = cache.get(p);
  if (hit && (hit.entry !== null || hit.mtime === mtime)) return hit.entry || null;
  if (budget) { if (budget.left <= 0) return undefined; budget.left--; }
  // HMX28-01: an undecided head grows by appends only: read from where the whole lines already read end
  // (no entrypoint in them) instead of the whole head again on every mtime change.
  if (hit && hit.entry === null && hit.scanned > 0 && typeof fs.headFrom === 'function') {
    let more = null;
    try { more = await fs.headFrom(p, hit.scanned, HEADLESS_HEAD_MAX - hit.scanned); } catch (_) { more = null; }
    let e = null;
    let scanned = hit.scanned;
    if (typeof more === 'string') {
      const full = filled(more, HEADLESS_HEAD_MAX - hit.scanned);
      e = entryIn(more, full);
      if (e === null && full) e = '';
      const nl = more.lastIndexOf('\n');
      if (nl >= 0) scanned += Buffer.byteLength(more.slice(0, nl + 1), 'utf8');
    }
    cache.delete(p);
    cache.set(p, { mtime, entry: e, scanned });
    return e || null;
  }
  let entry = null;
  let text = null;
  let scanned = 0;
  try { text = await fs.head(p, HEADLESS_HEAD_FIRST); } catch (_) { text = null; }
  if (typeof text === 'string') {
    entry = entryIn(text, filled(text, HEADLESS_HEAD_FIRST));
    if (entry === null && filled(text, HEADLESS_HEAD_FIRST)) {   // k254: only now the full k235 window
      try { text = await fs.head(p, HEADLESS_HEAD_MAX); } catch (_) { text = null; }
      if (typeof text === 'string') {
        entry = entryIn(text, filled(text, HEADLESS_HEAD_MAX));
        if (entry === null && filled(text, HEADLESS_HEAD_MAX)) entry = '';
      }
    }
    if (entry === null && typeof text === 'string') {   // HMX28-01: the whole lines read hold no entrypoint
      const nl = text.lastIndexOf('\n');
      if (nl >= 0) scanned = Buffer.byteLength(text.slice(0, nl + 1), 'utf8');
    }
  }
  if (cache.size >= ENTRY_CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(p, { mtime, entry, scanned });
  return entry || null;
}
const isHeadless = async (fs, p, mtime) => (await entrypointOf(fs, p, mtime)) === 'sdk-cli';

const excluded = (deps, sessionId) => !!(deps.excludeSessionIds && deps.excludeSessionIds.has(sessionId));

// A claude project dir's transcripts: {path, sessionId, mtime} in listing order, agent-* side threads left
// out. In a list build the listing is the build's (every file stat'ed once, whoever asks); without one the
// D299 excludes are skipped before their stat, as before.
function claudeListing(fs, dir, deps) {
  const read = async (skip) => {
    const out = [];
    for (const name of await list(fs, dir)) {
      if (!name.endsWith('.jsonl') || name.startsWith('agent-')) continue;   // agent-*: sub-agent side threads
      const sessionId = name.slice(0, -'.jsonl'.length);
      if (skip && excluded(deps, sessionId)) continue;
      const p = path.join(dir, name);
      out.push({ path: p, sessionId, mtime: await mtimeOf(fs, p) });
    }
    return out;
  };
  return deps.dirListing ? buildMemo(deps, `claude\0${dir}`, () => read(false)) : read(true);
}

async function claudeByCwd(cwd, since, deps) {
  const fs = deps.fs || defaultFs;
  const home = deps.home || os.homedir();
  // ~/.claude plus every `cswap run` account dir; the newest matching transcript across them wins.
  const dirs = [path.join(home, '.claude', 'projects', slugOf(cwd))];
  for (const r of await swapRoots(home, fs, deps)) dirs.push(path.join(r, slugOf(cwd)));
  // k254: newest first, and the first non-headless one wins, so a dir of thousands of headless runs is not
  // head-read file by file on every resolve; at most CWD_HEAD_READS_MAX uncached heads per resolve.
  const cands = [];
  for (const dir of dirs) {
    for (const f of await claudeListing(fs, dir, deps)) {
      if (excluded(deps, f.sessionId)) continue;   // D299: another pane holds it
      if (f.mtime < since) continue;
      cands.push({ kind: 'claude', path: f.path, sessionId: f.sessionId, mtime: f.mtime });
    }
  }
  cands.sort((a, b) => b.mtime - a.mtime);   // stable: equal mtimes keep listing order (the old first-wins)
  const budget = { left: CWD_HEAD_READS_MAX };
  for (const c of cands) {
    const e = await entrypointOf(fs, c.path, c.mtime, budget);
    if (e === undefined) return null;          // budget spent before a decision: no join this resolve
    if (e === 'sdk-cli') continue;             // k235: a headless claude -p run is never the pane's thread
    return c;
  }
  return null;
}

const desc = (a) => a.slice().sort().reverse();

// k254: rollout path -> {mtime, meta}. The first line (session_meta) is written once at start, so a parsed
// one is kept for good; an unparsed one (not written yet, or longer than the 64 KB read) is read again only
// when the file's mtime changes. Without it every cwd join re-read up to MAX_CODEX_CANDIDATES first lines.
const CODEX_META_CACHE = new WeakMap();
const CODEX_META_CACHE_MAX = 20000;   // ~200 B an entry: a few MB
async function codexMetaOf(fs, p, mtime) {
  let cache = CODEX_META_CACHE.get(fs);
  if (!cache) { cache = new Map(); CODEX_META_CACHE.set(fs, cache); }
  const hit = cache.get(p);
  if (hit && (hit.meta || hit.mtime === mtime)) return hit.meta;
  let meta = null;
  try {
    const r = JSON.parse(await fs.firstLine(p));
    const pl = r && r.payload;
    meta = { payload: pl ? { cwd: pl.cwd, id: pl.id } : null };   // only what the join reads is kept
  } catch (_) { meta = null; }
  if (cache.size >= CODEX_META_CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(p, { mtime, meta });
  return meta;
}

async function codexByCwd(cwd, since, deps) {
  const fs = deps.fs || defaultFs;
  const root = path.join(deps.home || os.homedir(), '.codex', 'sessions');
  let seen = 0;
  // k254b: in a list build the walk's listings and mtimes are the build's, shared by every pane.
  for (const y of desc(await listShared(fs, root, deps))) {
    for (const m of desc(await listShared(fs, path.join(root, y), deps))) {
      for (const d of desc(await listShared(fs, path.join(root, y, m), deps))) {
        const dayDir = path.join(root, y, m, d);
        for (const name of desc(await listShared(fs, dayDir, deps))) {   // names embed the start time: newest first
          if (!/^rollout-.*\.jsonl$/.test(name)) continue;
          if (++seen > MAX_CODEX_CANDIDATES) return null;
          const p = path.join(dayDir, name);
          const mtime = await mtimeShared(fs, p, deps);
          if (mtime < since) continue;
          const meta = await codexMetaOf(fs, p, mtime);
          if (!meta) continue;
          const pl = meta && meta.payload;
          if (pl && pl.cwd === cwd && pl.id && !excluded(deps, String(pl.id))) return { kind: 'codex', path: p, sessionId: String(pl.id), mtime };
        }
      }
    }
  }
  return null;
}

// ---- join ----------------------------------------------------------------------------------------

// surface: an id string, or a loadTree tab {id, ref}.
async function transcriptFor(surface, deps) {
  const d = deps || {};
  const s = typeof surface === 'string' ? { id: surface } : (surface || {});
  const id = s.id || s.ref;
  if (!id) return null;

  // Two candidates, newest file wins (both pass the containment check): the live process's own
  // sessions file (sessions/procs.js, injected by routes as deps.agentFor: it sees through tmux and
  // wrappers, where hook events can carry a stale surface after a reattach) and the newest hook event
  // for the surface (which follows a /clear or /resume as soon as its hook fires).
  const home = d.home || os.homedir();
  const fsx = d.fs || defaultFs;
  const cands = [];
  if (d.agentFor) {
    let a = null;
    try { a = await d.agentFor(s); } catch (_) { a = null; }
    const real = a && a.transcriptPath && await allowedRealPath(a.transcriptPath, d);
    if (real) cands.push({ kind: isCodexPath(real) ? 'codex' : 'claude', path: real, sessionId: a.sessionId, via: 'process' });
  }
  // The lexical screen runs inside the event lookup, so a bad newest event falls back to the next
  // good one; the realpath check then decides on the winner, and a failure falls to the cwd path.
  const ev = await latestSurfaceEvent(s, d, (e) => lexicallyAllowed(e.transcriptPath, home));
  if (ev) {
    const real = await allowedRealPath(ev.transcriptPath, d);
    if (real) cands.push({ kind: isCodexPath(real) ? 'codex' : 'claude', path: real, sessionId: ev.sessionId, via: 'event' });
  }
  if (cands.length) {
    let best = null;
    for (const c of cands) {
      const m = await mtimeShared(fsx, c.path, d);   // HMX24-07: one stat per file per list build
      if (c.kind === 'claude' && await isHeadless(fsx, c.path, m)) continue;   // k235
      if (!best || m > best.m) best = { c, m };
    }
    if (best) return best.c;
  }

  let cwd = null;
  let since = 0;
  try {
    cwd = await (d.cwdFor || defaultCwdFor)(id);
    if (cwd) since = (await (d.startedAt || defaultStartedAt)(id)) || 0;
  } catch (_) { return null; }
  if (!cwd) return null;
  const [c, x] = await Promise.all([claudeByCwd(cwd, since, d), codexByCwd(cwd, since, d)]);
  const best = c && x ? (x.mtime > c.mtime ? x : c) : (c || x);
  const real = best && await allowedRealPath(best.path, d);   // a symlinked file in a root can point out
  return real ? { kind: best.kind, path: real, sessionId: best.sessionId, via: 'cwd' } : null;
}

// Re-resolve the join every WATCH_POLL_MS and call onChange(join) when the transcript path differs
// from the last one reported (the first resolution counts: from nothing to a path). A pane that
// resolves to nothing reports nothing, so the open thread stays on screen. Returns stop().
function watchJoin(surface, onChange, deps) {
  const d = deps || {};
  const every = d.setInterval || setInterval;
  const stopTimer = d.clearInterval || clearInterval;
  let last = null;
  let busy = false;
  let stopped = false;
  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const j = await transcriptFor(surface, d);
      if (!stopped && j && j.path !== last) { onChange(j); last = j.path; }   // a throwing consumer sees it again
    } catch (_) { /* a failed resolve keeps the last join; the next tick retries */ } finally { busy = false; }
  }
  const timer = every(tick, WATCH_POLL_MS);
  if (timer && timer.unref) timer.unref();
  tick();
  return function stop() { stopped = true; stopTimer(timer); };
}

const LIMITS = { headlessHeadMax: HEADLESS_HEAD_MAX, headlessHeadFirst: HEADLESS_HEAD_FIRST, cwdHeadReadsMax: CWD_HEAD_READS_MAX, entryCacheMax: ENTRY_CACHE_MAX, codexMetaCacheMax: CODEX_META_CACHE_MAX };

module.exports = { SWAP, LIMITS, transcriptFor, watchJoin, isAllowedTranscriptPath, WATCH_POLL_MS };
