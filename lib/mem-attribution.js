'use strict';
// HMX-205: once-a-minute memory attribution line for the Bridge daemon. Diagnostic only: it counts, it never
// changes what a request, a child process or an outbound call does.
//
//   mem rss=<MB> heapUsed=<MB> external=<MB> arrayBuffers=<MB> jscObjects=<n> streams=<n open>
//       streamBuffered=<KB> inflight=<n> inflightOld=<route:count:maxAgeS,...> spawns=<cmd:count,...>
//       spawnsBy=<cmd@file:line:count,... top N> routes=<route:count,...> outbound=<n>
//
// - rss/heapUsed/external/arrayBuffers: process.memoryUsage() at the tick, MB with one decimal.
// - jscObjects: require('bun:jsc').heapStats().objectCount; the field is left out when bun:jsc is absent (node).
// - streams / streamBuffered: responses whose content-type is text/event-stream or application/octet-stream,
//   tracked from writeHead until 'close'/'finish' or res.destroyed / res.socket.destroyed (Bun behind
//   lib/front-door.js does not always emit 'close'; see watchGone). streamBuffered = sum of res.writableLength.
// - inflight / inflightOld: every daemon request from 'request' until res 'finish'/'close', or until the tick sees
//   res.writableEnded / res.destroyed / res.socket.destroyed (Bun may not emit 'close'). inflight = live count;
//   inflightOld = live requests older than memAttribution.inflightOldMs, per route: count and max age in seconds.
//   A plain Map keyed by res, deleted on removal, so it never holds more than the live requests.
// - spawns: child_process spawn/execFile/exec calls since the last line, by basename of the command only.
// - spawnsBy: the same spawns by spawn site: command basename + the first Bridge source frame (file basename:line)
//   above the shared spawn wrappers (cli, cmux, run, _run ...). Top memAttribution.spawnsByTop by count. Static
//   labels only: a file name and a line number, never args or session names.
//   HMX216 Story G: a spawn made inside withSpawnSite('<label>', fn) is counted under that static label
//   (cmd@label), which survives the compiled app bundle (there every frame is the one bundle file, so file:line
//   resolved to '?' and the mini read `tmux@?`). Without a label, a bundled stack falls back to the first named
//   non-wrapper function (`fn()`); a source run keeps file:line.
// - routes: daemon HTTP requests since the last line, by method + first two path segments (ids -> ':id').
// - outbound: http(s).request/get and globalThis.fetch calls since the last line; a count only.
// Never args, hosts, query strings, session names or paths beyond the two route segments.
const path = require('path');
const limits = require('../config/limits');

const MEM_ATTRIBUTION_EVERY_MS = limits.get('memAttribution', 'everyMs');
const MEM_ATTRIBUTION_MAX_KEYS = limits.get('memAttribution', 'maxKeys');
const MEM_ATTRIBUTION_INFLIGHT_OLD_MS = limits.get('memAttribution', 'inflightOldMs');
const MEM_ATTRIBUTION_SPAWNS_BY_TOP = limits.get('memAttribution', 'spawnsByTop');
const SRC_ROOT = path.join(__dirname, '..');
// Shared spawn helpers: the useful site is the frame that called them, not the helper itself.
const WRAPPER_FNS = new Set(['cli', 'cmux', 'cmuxP', 'cmuxErr', 'pollCmux', 'pollCmuxP', 'run', '_run', 'exec', 'tmux',
  'tmuxRun', 'runOk', 'execFile', 'spawn', 'Promise', 'new Promise']);
const STREAM_CT_RE = /^\s*(text\/event-stream|application\/octet-stream)\b/i;
const SAFE_SEG_RE = /^[a-z][a-z_-]{0,31}$/i;   // a route word: letters, '-' or '_' (no digits, no dots)

function newCounters() { return { spawns: new Map(), spawnsBy: new Map(), routes: new Map(), outbound: 0 }; }

/**
 * Spawn site for the spawnsBy field: '<file basename>:<line>' of the first Bridge source frame (not node_modules,
 * not this file) whose function is not a shared spawn wrapper; else the first Bridge frame; '?' when none.
 */
function spawnSite(stack) {
  let first = null;
  for (const l of String(stack || '').split('\n').slice(1)) {
    const m = /^\s*at (?:(.+?) \()?(\/[^()]+?):(\d+):\d+\)?\s*$/.exec(l);
    if (!m) continue;
    const file = m[2];
    if (!file.startsWith(SRC_ROOT) || file.includes('/node_modules/') || file === __filename) continue;
    const label = `${path.basename(file).replace(/[^A-Za-z0-9._-]/g, '')}:${m[3]}`;
    if (!first) first = label;
    const fn = String(m[1] || '').replace(/^async /, '').split('.').pop();
    if (!fn || fn === '<anonymous>' || WRAPPER_FNS.has(fn)) continue;
    return label;
  }
  return first || '?';
}

/** Bundled fallback: '<fn>()' of the first named frame that is not a shared spawn wrapper; '?' when none. */
function fnSite(stack) {
  for (const l of String(stack || '').split('\n').slice(1)) {
    const m = /^\s*at (?:async )?([A-Za-z_$][\w$.]*) \(/.exec(l);
    if (!m) continue;
    const fn = m[1].split('.').pop();
    if (!fn || WRAPPER_FNS.has(fn) || INTERNAL_FNS.has(fn)) continue;
    return `${fn.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40)}()`;
  }
  return '?';
}
const INTERNAL_FNS = new Set(['onCall', 'counted', 'patchModules', 'fnSite', 'spawnSite', 'siteOf', 'withSpawnSite', 'processTicksAndRejections']);
const SITE_LABEL_RE = /^[A-Za-z][A-Za-z0-9._-]{0,47}$/;   // a static code label, never data (no '/', no spaces)

const state = { counters: newCounters(), streams: new Set(), inflight: new Map(), patched: false, depth: 0, now: Date.now, site: null };

/**
 * Runs fn with every child_process spawn it makes SYNCHRONOUSLY counted under `label` in spawnsBy (cmd@label).
 * The wrappers spawn synchronously (execFile inside a Promise executor), so `withSpawnSite('x', () => run(...))`
 * labels that spawn; a spawn after an await inside fn is not labelled (wrap the call, not a block with awaits).
 * A label that is not a plain code word is ignored. Returns fn's result unchanged. Diagnostic only.
 */
function withSpawnSite(label, fn) {
  const prev = state.site;
  state.site = SITE_LABEL_RE.test(String(label || '')) ? label : prev;
  try { return fn(); } finally { state.site = prev; }
}
function siteOf(stack) {
  if (state.site) return state.site;
  const s = spawnSite(stack);
  return s === '?' ? fnSite(stack) : s;
}

function bump(map, key, maxKeys = MEM_ATTRIBUTION_MAX_KEYS) {
  if (!map.has(key) && map.size >= maxKeys) key = 'other';
  map.set(key, (map.get(key) || 0) + 1);
}

/** 'GET /cmux/screen/mouse?x=1' -> 'GET/cmux/screen'. A segment that is not a plain route word becomes ':id'. */
function routeKey(method, url) {
  let p = String(url || '');
  const q = p.search(/[?#]/);
  if (q >= 0) p = p.slice(0, q);
  const segs = p.split('/').filter(Boolean).slice(0, 2).map((s) => (SAFE_SEG_RE.test(s) ? s : ':id'));
  const m = /^[A-Z]{1,10}$/.test(String(method || '')) ? method : 'OTHER';
  return `${m}/${segs.join('/')}`;
}

/** basename of the command only; for exec(<command line>) the first word. Never args. */
function commandName(cmd, shellLine = false) {
  let s = typeof cmd === 'string' ? cmd : (cmd && typeof cmd.href === 'string' ? cmd.pathname || '' : '');
  if (shellLine) s = s.trim().split(/\s+/)[0] || '';
  const b = path.basename(s).replace(/[^A-Za-z0-9._-]/g, '');
  return b.slice(0, 32) || '?';
}

// Counts the outermost wrapped call only: node's exec calls module.exports.execFile, http.get calls request.
function counted(fn, onCall) {
  return function (...a) {
    if (state.depth === 0) { try { onCall(a); } catch (_) {} }
    state.depth++;
    try { return fn.apply(this, a); } finally { state.depth--; }
  };
}

/**
 * Patches child_process spawn/execFile/exec, http(s).request/get and globalThis.fetch once, in place on the
 * module objects. Run before any module destructures them (top of bridge.js main()). Idempotent.
 */
function patchModules(mods = {}) {
  if (state.patched && !mods.force) return;
  state.patched = true;
  const cp = mods.childProcess || require('child_process');
  for (const name of ['spawn', 'execFile', 'exec']) {
    const orig = cp[name];
    if (typeof orig !== 'function') continue;
    cp[name] = counted(orig, (a) => {
      const cmd = commandName(a[0], name === 'exec');
      bump(state.counters.spawns, cmd);
      bump(state.counters.spawnsBy, `${cmd}@${siteOf(new Error().stack)}`);
    });
  }
  const nets = mods.nets || [require('http'), require('https')];
  for (const mod of nets) {
    for (const name of ['request', 'get']) {
      const orig = mod[name];
      if (typeof orig !== 'function') continue;
      mod[name] = counted(orig, () => { state.counters.outbound++; });
    }
  }
  const g = mods.global || globalThis;
  if (typeof g.fetch === 'function') {
    const origFetch = g.fetch;
    const wrapped = counted(origFetch, () => { state.counters.outbound++; });
    for (const k of Object.getOwnPropertyNames(origFetch)) {   // Bun: fetch.preconnect
      if (k in wrapped) continue;
      try { wrapped[k] = origFetch[k]; } catch (_) {}
    }
    g.fetch = wrapped;
  }
}

function isStreamCt(ct) { return STREAM_CT_RE.test(String(ct || '')); }

function headerFromArgs(a) {
  for (const x of a) {
    if (!x || typeof x !== 'object') continue;
    if (Array.isArray(x)) {
      for (let i = 0; i + 1 < x.length; i += 2) if (String(x[i]).toLowerCase() === 'content-type') return x[i + 1];
      continue;
    }
    for (const k of Object.keys(x)) if (k.toLowerCase() === 'content-type') return x[k];
  }
  return undefined;
}

/** Route count + stream tracking for one daemon request. */
function onRequest(req, res) {
  const route = routeKey(req.method, req.url);
  bump(state.counters.routes, route);
  if (res && !state.inflight.has(res)) {
    state.inflight.set(res, { route, t0: state.now() });
    if (typeof res.once === 'function') {
      const done = () => state.inflight.delete(res);
      res.once('finish', done);
      res.once('close', done);
    }
  }
  const wh = res.writeHead;
  if (typeof wh !== 'function') return;
  res.writeHead = function (...a) {
    try {
      let ct = headerFromArgs(a);
      if (ct === undefined && typeof this.getHeader === 'function') ct = this.getHeader('content-type');
      if (isStreamCt(ct) && !state.streams.has(res)) {
        state.streams.add(res);
        const drop = () => state.streams.delete(res);
        res.once('close', drop);
        res.once('finish', drop);
      }
    } catch (_) {}
    return wh.apply(this, a);
  };
}

function isGone(res) {
  return !!(res.destroyed || (res.socket && res.socket.destroyed) || res.writableFinished);
}

function isDone(res) {
  return !!(res.writableEnded || res.destroyed || (res.socket && res.socket.destroyed));
}

/** Drops finished requests; returns the live count and the old ones as 'route:count:maxAgeS,...' ('-' if none). */
function inflightStats(now = state.now(), oldMs = MEM_ATTRIBUTION_INFLIGHT_OLD_MS) {
  const old = new Map();
  for (const [res, r] of [...state.inflight]) {
    if (isDone(res)) { state.inflight.delete(res); continue; }
    const age = now - r.t0;
    if (age < oldMs) continue;
    let key = r.route;
    if (!old.has(key) && old.size >= MEM_ATTRIBUTION_MAX_KEYS) key = 'other';
    const o = old.get(key) || { n: 0, max: 0 };
    o.n++; o.max = Math.max(o.max, age);
    old.set(key, o);
  }
  const fmt = old.size ? [...old.entries()].sort((x, y) => y[1].n - x[1].n || (x[0] < y[0] ? -1 : 1))
    .map(([k, o]) => `${k}:${o.n}:${Math.floor(o.max / 1000)}`).join(',') : '-';
  return { live: state.inflight.size, old: fmt };
}

function mb(n) { return (Number(n || 0) / (1024 * 1024)).toFixed(1); }

function fmtMap(map, top = Infinity) {
  if (!map.size) return '-';
  return [...map.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, top).map(([k, v]) => `${k}:${v}`).join(',');
}

function jscObjectCount(load = () => require('bun:jsc')) {
  try {
    const n = load().heapStats().objectCount;
    return Number.isFinite(n) ? n : undefined;
  } catch (_) { return undefined; }
}

/** Builds the line from the counters since the last tick, then resets them. */
function tick(opts = {}) {
  const mem = (opts.memoryUsage || process.memoryUsage)();
  const objs = jscObjectCount(opts.jsc);
  let open = 0, buffered = 0;
  for (const res of [...state.streams]) {
    if (isGone(res)) { state.streams.delete(res); continue; }
    open++;
    buffered += Number(res.writableLength) || 0;
  }
  const inf = inflightStats(opts.now ? opts.now() : state.now());
  const c = state.counters;
  state.counters = newCounters();
  const parts = [
    `rss=${mb(mem.rss)}`, `heapUsed=${mb(mem.heapUsed)}`, `external=${mb(mem.external)}`, `arrayBuffers=${mb(mem.arrayBuffers)}`,
  ];
  if (objs !== undefined) parts.push(`jscObjects=${objs}`);
  parts.push(`streams=${open}`, `streamBuffered=${Math.round(buffered / 1024)}`,
    `inflight=${inf.live}`, `inflightOld=${inf.old}`,
    `spawns=${fmtMap(c.spawns)}`, `spawnsBy=${fmtMap(c.spawnsBy, MEM_ATTRIBUTION_SPAWNS_BY_TOP)}`, `routes=${fmtMap(c.routes)}`, `outbound=${c.outbound}`);
  return `mem ${parts.join(' ')}`;
}

/** Daemon wiring: hooks server 'request' and starts the unref'd timer. Returns { stop, tick }. */
function install(server, opts = {}) {
  const log = opts.log || ((m) => console.log(m));
  const everyMs = opts.everyMs || MEM_ATTRIBUTION_EVERY_MS;
  if (server && typeof server.prependListener === 'function') {
    server.prependListener('request', (req, res) => { try { onRequest(req, res); } catch (_) {} });
  }
  const run = () => { try { log(tick(opts)); } catch (_) {} };
  const timer = setInterval(run, everyMs);
  if (timer.unref) timer.unref();
  return { stop: () => clearInterval(timer), tick: run };
}

function _reset() { state.counters = newCounters(); state.streams.clear(); state.inflight.clear(); state.now = Date.now; state.site = null; }

module.exports = {
  install, patchModules, onRequest, tick, routeKey, commandName, spawnSite, fnSite, withSpawnSite, jscObjectCount, _reset, _state: state,
  MEM_ATTRIBUTION_EVERY_MS, MEM_ATTRIBUTION_MAX_KEYS, MEM_ATTRIBUTION_INFLIGHT_OLD_MS, MEM_ATTRIBUTION_SPAWNS_BY_TOP,
};
