'use strict';
// p41 B1 — /api/sessions* : pass-through to the bridges' /cmux/sessions* routes (A6, sessions/routes.js;
// shapes in sessions/CONTRACT.md "Routes"; spec _specs/p41-native-apps/specs.md §4.1, §7).
//
//   GET /api/sessions                          merge of every machine's GET /cmux/sessions
//   GET /api/sessions/:id/thread?before=&limit=   -> the owning bridge, status + body passed through
//   GET /api/sessions/:id/thread-stream        -> the owning bridge's SSE, bytes streamed unbuffered
//   GET /api/sessions-stream?machine=<id>      -> that bridge's list SSE (HMXL-004), bytes streamed unbuffered;
//                                                one stream per machine (machine optional when there is only one)
//   GET /api/sessions/:id/attachment/:n        -> the owning bridge's image bytes
//   GET /api/sessions/:id/upload/:rel          -> an uploaded image's bytes (D57)
//   POST /api/sessions/:id/name {name}         -> the owning bridge's POST /cmux/session-name (A16; '' clears)
//   GET /api/sessions/:id/subagents[/:agentId/thread|thread-stream] -> the owning bridge (A10; stream is SSE)
//
// SESSION IDS. The bridge already mints `<bridgeMachineId>:<surfaceId>` (CONTRACT.md Session.id,
// "unique across all machines"), where bridgeMachineId = RADAR_MACHINE_ID || hostname — NOT the id in
// this server's registry. So ids pass through UNCHANGED (the contract and the thread-stream events
// carry that id) and the server learns bridgeMachineId -> registry machine from each list reply.
// Routing an id: ?machine=<registry id> (explicit) > learned map (longest `<bridgeMachineId>:` prefix)
// > a registry id equal to the prefix > one refresh of every list > the sole machine, if there is one.
// If two registry machines report the same bridgeMachineId the first in registry order wins the map
// (the other stays reachable via ?machine=); set distinct RADAR_MACHINE_ID per host.
//
// No transcript or pane content is stored or logged here (spec §7): bodies are relayed, never kept
// (the id->machine map holds ids only). Nothing is logged per request.

const { AGENT_ID_RE } = require('../sessions/transcript-claude');
const cfg = require('../config/limits');

const LIMITS = {
  idMax: 256,                // longest session id accepted in a path; more -> 400
  listTimeoutMs: 10000,      // one machine's list; a slower machine is reported ok:false, not waited for
  threadTimeoutMs: 25000,    // thread page read
  attachmentTimeoutMs: 30000,
  refreshDebounceMs: 5000,   // min gap between id->machine refresh sweeps triggered by an unknown machine id
  nameBodyMax: 4096,         // POST /api/sessions/:id/name body cap (A16); more -> 413
  nameTimeoutMs: 20000,
  streamConnectMs: 15000,    // time for the bridge to answer a thread-stream request (the stream itself is unbounded)
};
const JSON_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  pragma: 'no-cache', expires: '0', 'surrogate-control': 'no-store',
};

// p41 D189: the bridge's Remote Desktop setup status, relayed per machine as-is when it is an object.
const screenOf = (body) => (body && body.screen && typeof body.screen === 'object' && !Array.isArray(body.screen) ? body.screen : null);

// p42: `allowed(m)` (plan policy) filters what clients see and refuses a resolved disallowed machine with
// `refusal()` ({status, body}); discovery (listAll) still sweeps every machine so aliases resolve.
function createSessionsProxy({ machines, upstream, accessHeaders, findMachine, allowed = () => true, refusal = null, admitted = null, staleRaceMs = cfg.get('sessionsProxy', 'listStaleRaceMs'), listTimeoutMs = LIMITS.listTimeoutMs }) {
  const refuse = (res) => { const r = refusal(); json(res, r.status, r.body); };
  const owner = new Map();   // bridgeMachineId -> registry machine

  const call = (m, pq, signal) => upstream(m, pq, { headers: { 'x-bridge-secret': m.secret, ...accessHeaders(m) }, signal });
  const json = (res, code, obj) => { res.writeHead(code, JSON_HEADERS); res.end(JSON.stringify(obj)); };

  // D296: each machine's last good list. A failed or slow read answers it (stale: true, snapshotAge) instead
  // of an empty list, which made the app drop that Mac's rows and pins until the next good poll.
  const lastGood = new Map();   // registry machine -> { at, machineId, sessions, screen }
  // HMX21-04 (BJ-02): with a last good list, a live read slower than listStaleRaceMs answers that list (stale)
  // and finishes behind it (one read per machine in flight), so a restarting Bridge never runs the app past its
  // read timeout. A Bridge answering warming: true (no list built yet) is reachable but never a new last good list.
  const inflight = new Map();   // registry machine -> the live read in flight
  const staleOf = (r, g) => ({ ...r, ok: r.ok, machineId: g.machineId, sessions: g.sessions, stale: true, snapshotAge: Date.now() - g.at, ...(g.screen ? { screen: g.screen } : {}) });
  function liveOnce(m) {
    let p = inflight.get(m);
    if (!p) {
      p = listOneLive(m).then((r) => {
        if (r.ok && !r.warming) lastGood.set(m, { at: Date.now(), machineId: r.machineId, sessions: r.sessions, screen: r.screen });
        return r;
      }).finally(() => { if (inflight.get(m) === p) inflight.delete(m); });
      inflight.set(m, p);
    }
    return p;
  }
  async function listOne(m) {
    const live = liveOnce(m);
    let r;
    if (lastGood.has(m)) {
      let timer;
      const late = new Promise((res) => { timer = setTimeout(res, staleRaceMs, null); });
      r = await Promise.race([live, late]).finally(() => clearTimeout(timer));
      if (!r) return staleOf({ m, ok: true }, lastGood.get(m));
    } else r = await live;
    if (r.ok && !r.warming) return r;
    const g = lastGood.get(m);
    if (!g) return r;
    return staleOf(r, g);
  }
  // HMX k29: the read ends at listTimeoutMs even when the transport ignores the abort (Bun's http.request did,
  // before the response headers): liveOnce keeps ONE read per machine, so a read that never settled served
  // every device the last good list forever. The deadline settles it; the abort still frees the socket.
  async function listOneLive(m) {
    const ctrl = new AbortController();
    let timer;
    const deadline = new Promise((res) => { timer = setTimeout(() => { ctrl.abort(); res({ m, ok: false, error: 'bridge_unreachable' }); }, listTimeoutMs); });
    const read = (async () => {
      try {
        const r = await call(m, '/cmux/sessions', ctrl.signal);
        const body = await r.json().catch(() => null);
        if (!r.ok || !body || !Array.isArray(body.sessions)) return { m, ok: false, error: r.ok ? 'bad_upstream' : `http_${r.status}` };
        return { m, ok: true, machineId: String(body.machineId || m.id), sessions: body.sessions, ...(body.warming === true ? { warming: true } : {}), ...(screenOf(body) ? { screen: screenOf(body) } : {}) };
      } catch (_) { return { m, ok: false, error: 'bridge_unreachable' }; }
    })();
    try { return await Promise.race([read, deadline]); } finally { clearTimeout(timer); }
  }
  async function listAll() {
    const rs = await Promise.all(machines.map(listOne));
    // Replace the mapping per ANSWERING machine only. A machine whose list failed (tunnel blip) keeps
    // its old entries, so its ids stay routable and a reconnect gets 502, not "no such machine" (404).
    for (const r of rs) if (r.ok) for (const [k, v] of owner) if (v === r.m) owner.delete(k);
    for (const r of rs) if (r.ok && !owner.has(r.machineId)) owner.set(r.machineId, r.m);
    return rs;
  }

  function byPrefix(id) {
    let best = null;
    for (const k of owner.keys()) if (id.startsWith(`${k}:`) && (!best || k.length > best.length)) best = k;
    return best ? owner.get(best) : null;
  }
  async function resolve(id, machineParam) {
    if (machineParam) return findMachine(machineParam);
    let m = byPrefix(id);
    if (m) return m;
    m = machines.find((x) => id.startsWith(`${x.id}:`));
    if (m) return m;
    const rs = await listAll();
    m = byPrefix(id) || (machines.length === 1 ? machines[0] : null);
    if (m) return m;
    // Not found, but a machine did not answer: it may own this id. Unknown-because-unreachable is 502.
    return rs.some((r) => !r.ok) ? 'unreachable' : null;
  }

  // Status + a small header allowlist + the body stream, untouched. `abortOnClose` ties the upstream
  // request to the client so a left client does not leave the bridge streaming into the void.
  async function pipeThrough(req, res, m, pq, { timeoutMs, sse }) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    // res 'close' with !writableEnded = the caller left (req 'close' also fires for a finished GET).
    res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
    let up;
    try { up = await call(m, pq, ctrl.signal); } catch (_) { clearTimeout(timer); return json(res, 502, { error: 'bridge_unreachable' }); }
    if (sse) clearTimeout(timer);   // the connect window only; a stream has no end-to-end deadline
    const ct = up.headers.get('content-type') || 'application/octet-stream';
    if (sse && !(up.ok && up.body)) {
      clearTimeout(timer);
      const body = await up.json().catch(() => ({ error: 'bad_upstream' }));
      return json(res, up.status || 502, body);
    }
    const h = { 'content-type': ct, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    const len = up.headers.get('content-length');
    if (len && !sse) h['content-length'] = len;
    if (sse) { h['cache-control'] = 'no-cache, no-transform'; h.connection = 'keep-alive'; h['x-accel-buffering'] = 'no'; }
    res.writeHead(up.status, h);
    if (!up.body) { clearTimeout(timer); return res.end(); }
    try {
      const reader = up.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((r) => {
            const fin = () => { res.removeListener('drain', fin); res.removeListener('close', fin); r(); };
            res.once('drain', fin); res.once('close', fin);
          });
        }
        if (res.destroyed) break;
      }
    } catch (_) { /* client or bridge closed */ }
    clearTimeout(timer);
    try { res.end(); } catch (_) {}
  }

  // BUG2: the app sends session.machine (the BRIDGE's machineId, e.g. "mac-a.local") to the
  // /api/cmux/* routes, which only know registry ids. lookup() is the sync half (learned map);
  // ensure() is the async half: on a miss, refresh the map from one list sweep (coalesced, and at most
  // one sweep per LIMITS.refreshDebounceMs so an unknown id cannot turn into a fan-out per request).
  const lookup = (bridgeId) => (bridgeId ? owner.get(bridgeId) || null : null);
  let sweep = null;
  let sweptAt = 0;
  async function ensure(bridgeId) {
    if (!bridgeId || lookup(bridgeId)) return;
    if (!sweep && Date.now() - sweptAt >= LIMITS.refreshDebounceMs) {
      sweep = listAll().finally(() => { sweep = null; sweptAt = Date.now(); });
    }
    if (sweep) await sweep;
  }

  function readSmallBody(req) {
    return new Promise((resolve) => {
      let body = ''; let over = false;
      req.on('data', (c) => { if (over) return; body += c; if (body.length > LIMITS.nameBodyMax) { over = true; body = ''; resolve({ over }); } });
      req.on('end', () => { if (over) return; try { resolve({ b: JSON.parse(body || '{}') }); } catch (_) { resolve({ b: null }); } });
      req.on('error', () => resolve({ b: null }));
    });
  }
  // A16: POST /api/sessions/:id/name {name} -> bridge POST /cmux/session-name {sessionId, name}.
  async function rename(req, res, u) {
    let id;
    try { id = decodeURIComponent(u.pathname.split('/')[3]); } catch (_) { id = ''; }
    if (!id || id.length > LIMITS.idMax) return json(res, 400, { error: 'bad_id' });
    const { b, over } = await readSmallBody(req);
    if (over) return json(res, 413, { error: 'too_large' });
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'bad_json' });
    if (typeof b.name !== 'string') return json(res, 400, { error: 'bad_name' });
    const m = await resolve(id, u.searchParams.get('machine'));
    if (m === 'unreachable') return json(res, 502, { error: 'bridge_unreachable' });
    if (!m) return json(res, 404, { error: 'no_machine' });
    if (!allowed(m)) return refuse(res);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), LIMITS.nameTimeoutMs);
    try {
      const up = await upstream(m, '/cmux/session-name', { method: 'POST', body: JSON.stringify({ sessionId: id, name: b.name }),
        headers: { 'content-type': 'application/json', 'x-bridge-secret': m.secret, ...accessHeaders(m) }, signal: ctrl.signal });
      const body = await up.json().catch(() => ({ error: 'bad_upstream' }));
      json(res, up.status || 502, body);
    } catch (_) { json(res, 502, { error: 'bridge_unreachable' }); } finally { clearTimeout(timer); }
  }

  // Returns true when it answered. Auth has already happened (handleApi's gate).
  async function handle(req, res, u) {
    const p = u.pathname;
    if (p === '/api/sessions-stream') {
      // HMXL-004: one Mac's list stream, piped like thread-stream. An old Bridge answers 404 (relayed), so the app
      // keeps its poll. Per machine on purpose: the app opens one per Mac and merges the way it merges polls.
      if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return true; }
      const mq = u.searchParams.get('machine');
      const m = mq ? findMachine(mq) : (machines.length === 1 ? machines[0] : null);
      if (mq && !m) { json(res, 404, { error: 'no_machine' }); return true; }
      if (!m) { json(res, 400, { error: 'machine_required' }); return true; }
      if (!allowed(m)) { refuse(res); return true; }
      if (admitted) admitted(req, res, u, m);
      await pipeThrough(req, res, m, '/cmux/sessions-stream', { timeoutMs: LIMITS.streamConnectMs, sse: true });
      return true;
    }
    if (p !== '/api/sessions' && !p.startsWith('/api/sessions/')) return false;
    if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/name$/.test(p)) { await rename(req, res, u); return true; }
    if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return true; }
    const mp = u.searchParams.get('machine');
    if (p === '/api/sessions') {
      const one = mp ? findMachine(mp) : null;
      if (mp && !one) { json(res, 404, { error: 'no_machine' }); return true; }
      if (one && !allowed(one)) { refuse(res); return true; }
      const rs = (mp ? [await listOne(one)] : await listAll()).filter((r) => allowed(r.m));
      const sessions = [];
      for (const r of rs) if (r.ok || r.stale) sessions.push(...r.sessions);
      json(res, 200, { sessions, machines: rs.map((r) => ({ id: r.m.id, label: r.m.label, machineId: r.machineId, ok: r.ok, ...(r.ok ? {} : { error: r.error }), ...(r.stale ? { stale: true, snapshotAge: r.snapshotAge } : {}), ...(r.warming ? { warming: true } : {}), ...(r.screen ? { screen: r.screen } : {}) })) });
      return true;
    }
    const parts = p.slice('/api/sessions/'.length).split('/');
    let id;
    try { id = decodeURIComponent(parts[0]); } catch (_) { id = ''; }
    if (!id || id.length > LIMITS.idMax) { json(res, 400, { error: 'bad_id' }); return true; }
    const kind = parts[1];
    const n = parts[2];
    let sub = null;
    let aid = '';   // validated agentId: letters, digits, '-' only
    if (kind === 'subagents' && parts.length === 4 && (parts[3] === 'thread' || parts[3] === 'thread-stream')) {
      try { aid = decodeURIComponent(n); } catch (_) { aid = ''; }
      if (!AGENT_ID_RE.test(aid)) { json(res, 400, { error: 'bad_agent_id' }); return true; }   // CONTRACT.md: 400
      sub = parts[3];
    }
    const ok = (kind === 'thread' && parts.length === 2) || (kind === 'thread-stream' && parts.length === 2)
      || (kind === 'attachment' && parts.length === 3 && n !== '')
      || (kind === 'upload' && parts.length === 3 && n !== '' && n.length <= 2048)
      || (kind === 'subagents' && parts.length === 2) || sub;
    if (!ok) { json(res, 404, { error: 'not_found' }); return true; }
    const m = await resolve(id, mp);
    if (m === 'unreachable') { json(res, 502, { error: 'bridge_unreachable' }); return true; }
    if (!m) { json(res, 404, { error: 'no_machine' }); return true; }
    if (!allowed(m)) { refuse(res); return true; }
    if (admitted) admitted(req, res, u, m);   // p42 R5: tracked on its resolved (canonical) machine
    const base = `/cmux/sessions/${encodeURIComponent(id)}/${kind}`;
    const pageQuery = () => {
      const q = new URLSearchParams();
      for (const k of ['before', 'limit']) { const v = u.searchParams.get(k); if (v != null && v !== '') q.set(k, v); }
      return q.toString() ? '?' + q : '';
    };
    if (kind === 'subagents') {
      // A10: the sub-agent list, a sub-agent's thread page, or its SSE stream. agentId was validated above.
      if (!sub) await pipeThrough(req, res, m, base, { timeoutMs: LIMITS.threadTimeoutMs, sse: false });
      else if (sub === 'thread') await pipeThrough(req, res, m, `${base}/${aid}/thread${pageQuery()}`, { timeoutMs: LIMITS.threadTimeoutMs, sse: false });
      else await pipeThrough(req, res, m, `${base}/${aid}/thread-stream`, { timeoutMs: LIMITS.streamConnectMs, sse: true });
    } else if (kind === 'thread') {
      // Re-serialised: only before/limit reach the bridge; the cursor is opaque and untouched.
      const q = new URLSearchParams();
      for (const k of ['before', 'limit']) { const v = u.searchParams.get(k); if (v != null && v !== '') q.set(k, v); }
      await pipeThrough(req, res, m, `${base}${q.toString() ? '?' + q : ''}`, { timeoutMs: LIMITS.threadTimeoutMs, sse: false });
    } else if (kind === 'thread-stream') {
      await pipeThrough(req, res, m, base, { timeoutMs: LIMITS.streamConnectMs, sse: true });
    } else if (kind === 'upload') {
      // D57: one path segment, decoded and re-encoded so the bridge sees exactly one segment.
      let rel;
      try { rel = decodeURIComponent(n); } catch (_) { json(res, 400, { error: 'bad_path' }); return true; }
      // D65: only ?size=thumb|full reaches the bridge (absent = thumb).
      const size = u.searchParams.get('size');
      if (size != null && size !== 'thumb' && size !== 'full') { json(res, 400, { error: 'bad_size' }); return true; }
      await pipeThrough(req, res, m, `${base}/${encodeURIComponent(rel)}${size === 'full' ? '?size=full' : ''}`, { timeoutMs: LIMITS.attachmentTimeoutMs, sse: false });
    } else {
      await pipeThrough(req, res, m, `${base}/${encodeURIComponent(n)}`, { timeoutMs: LIMITS.attachmentTimeoutMs, sse: false });
    }
    return true;
  }
  return { handle, lookup, ensure, LIMITS };
}

module.exports = { createSessionsProxy, LIMITS };
