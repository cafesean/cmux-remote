'use strict';
// readBody for the JSON POST routes in server.js (BUG2 round 1: extracted so its failure path is testable).
//
// Parses the body, learns an unknown `machine` (ensureMachine, may do one list sweep), then runs cb(b).
// cb runs inside a promise chain, so a sync throw OR a rejected async handler must be caught HERE:
// server.js has no unhandledRejection handler and Node would kill the whole process. The reply is a
// 500 when headers are not sent yet; nothing but the error NAME is logged (never body or message text).
// The response is found at req.cmuxRes (handleApi sets it) so the many call sites keep their signature.
// p42: `checkMachine(mid)` (optional, async) -> null | {status, body}: a body naming a plan-disallowed machine
// is refused with that exact typed body (R3) before the handler runs.
function createReadBody({ ensureMachine, sendJson, log, checkMachine = null }) {
  const logf = log || ((m) => console.error(m));
  return function readBody(req, cb, cap = 256 * 1024) {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > cap) req.destroy(); });
    req.on('end', () => {
      let b;
      try { b = JSON.parse(body || '{}'); } catch (_) { return cb(null); }
      // a body naming a machine we cannot find yet may name a bridge machineId — learn it first
      const mid = b && typeof b.machine === 'string' ? b.machine : '';
      (mid ? Promise.resolve(ensureMachine(mid)).catch(() => {}) : Promise.resolve())
        .then(() => (mid && checkMachine ? checkMachine(mid) : null))
        .then((refusal) => {
          if (!refusal) return cb(b);
          const res = req.cmuxRes;
          if (res && !res.headersSent) sendJson(res, refusal.status, refusal.body);
          return undefined;
        })
        .catch((e) => {
          logf(`readBody: handler failed (${(e && e.name) || 'Error'})`);
          const res = req.cmuxRes;
          if (!res) return;
          try {
            if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
            else if (!res.writableEnded) res.end();
          } catch (_) { /* socket gone */ }
        });
    });
  };
}

// p58-U6h: read a request body up to `cap` characters, then onBody(body). Over the cap the caller gets an answer, not a
// dropped connection: buffering stops, the rest of the body is read and thrown away, and at its end the answer is 413
// `{ result: 'bad_request' }` with `connection: close` (answering while the client is still writing loses the answer
// to EPIPE). A body that keeps coming past DRAIN_MAX, or a request with no known `res`, is cut as before. onBody never
// runs for an oversize body.
const DRAIN_MAX = require('../config/limits').LIMITS.readBody.drainMaxBytes;   // LIMITS.md row readBody.drainMaxBytes
function readCapped(req, res, cap, onBody) {
  let body = '';
  let over = false;
  let drained = 0;
  req.on('data', (c) => {
    if (over) { drained += c.length; if (drained > DRAIN_MAX) req.destroy(); return; }
    body += c;
    if (body.length <= cap) return;
    over = true;
    body = '';
    if (!res || res.headersSent || res.writableEnded) req.destroy();
  });
  req.on('end', () => {
    if (!over) return onBody(body);
    if (!res || res.headersSent || res.writableEnded) return undefined;
    res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
    return res.end(JSON.stringify({ result: 'bad_request' }));
  });
}

module.exports = { createReadBody, readCapped, DRAIN_MAX };
