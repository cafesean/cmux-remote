'use strict';
// HMX28-03: no daemon request is held past its deadline, and none outlives its client.
//
// Evidence (mem line inflightOld, HMX-205): GET /cmux/sessions* and GET /cmux/layout-stream requests stayed in
// flight for 1000+ s, growing by 60 s each minute, while rss climbed. Two causes, one guard each:
//
// 1. Client gone, no 'close'. Under Bun, node:http does not always emit req/res 'close' when the client leaves
//    (same trap as lib/front-door.js D303). Every daemon SSE route frees its timers and ends on req 'close', so a
//    stream whose client left kept its poll timer, heartbeat and socket buffers alive forever. install() runs
//    front-door's watchGone on every daemon request, so 'close' fires once the socket is gone (Node: a no-op,
//    it already emits them).
// 2. A read that never answers. A plain (non-stream) answer that waits on a promise that never settles (a stuck
//    list build, a cmux call that never returns) held its request with no end. After heldRequestMaxMs a request
//    that has sent no headers gets 504 { error: 'deadline' }; one that started a non-stream body and never ended
//    is destroyed. Stream responses (text/event-stream, application/octet-stream) are left alone: they live
//    as long as their client, which (1) now detects.
const { watchGone } = require('./front-door');
const limits = require('../config/limits');

const HELD_REQUEST_MAX_MS = limits.get('heldRequests', 'maxMs');
const STREAM_CT_RE = /^\s*(text\/event-stream|application\/octet-stream)\b/i;

// writeHead(status, { 'Content-Type': ... }) does not show in res.getHeader() under node, so the content type is
// read from the writeHead arguments as well (same as lib/mem-attribution.js).
function headerCt(h) {
  if (!h || typeof h !== 'object') return undefined;
  if (Array.isArray(h)) { for (let i = 0; i + 1 < h.length; i += 2) if (String(h[i]).toLowerCase() === 'content-type') return h[i + 1]; return undefined; }
  for (const k of Object.keys(h)) if (k.toLowerCase() === 'content-type') return h[k];
  return undefined;
}
function watchStream(res, mark) {
  const wh = res.writeHead;
  if (typeof wh !== 'function') return;
  res.writeHead = function (...a) {
    try {
      const ct = headerCt(typeof a[1] === 'object' ? a[1] : a[2]) ?? (this.getHeader && this.getHeader('content-type'));
      if (STREAM_CT_RE.test(String(ct || ''))) mark();
    } catch (_) {}
    return wh.apply(this, a);
  };
}
function isStream(res, marked) {
  if (marked) return true;
  try { return STREAM_CT_RE.test(String((res.getHeader && res.getHeader('content-type')) || '')); } catch (_) { return false; }
}

function isEnded(res) {
  return !!(res.writableEnded || res.destroyed || (res.socket && res.socket.destroyed));
}

/** Guards one request. Returns { timer, gone } (gone from watchGone; tests read them). */
function guard(req, res, opts = {}) {
  const maxMs = opts.maxMs ?? HELD_REQUEST_MAX_MS;
  const w = watchGone(req, res, opts.pollMs);
  let stream = false;
  watchStream(res, () => { stream = true; });
  const timer = setTimeout(() => {
    if (isEnded(res) || isStream(res, stream)) return;
    if (!res.headersSent) {
      try {
        const body = JSON.stringify({ error: 'deadline' });
        res.writeHead(504, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      } catch (_) { try { res.destroy(); } catch (_) {} }
      if (opts.onDeadline) opts.onDeadline(req);
      return;
    }
    try { res.destroy(); } catch (_) {}
    if (opts.onDeadline) opts.onDeadline(req);
  }, maxMs);
  if (timer.unref) timer.unref();
  const clear = () => clearTimeout(timer);
  res.once('finish', clear);
  res.once('close', clear);
  return { timer, gone: w.gone };
}

/** Run guard() first on every request of this http server. */
function install(server, opts = {}) {
  server.prependListener('request', (req, res) => guard(req, res, opts));
}

module.exports = { install, guard, HELD_REQUEST_MAX_MS };
