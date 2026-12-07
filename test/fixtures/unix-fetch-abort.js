'use strict';
// HMX k29 fixture (runs under Bun): a bridge that never answers, or answers headers then stalls the body.
// Prints one JSON line: how each unixFetch call ended after its signal aborted at 200 ms, and how the
// sessions proxy's list read ended with a stalled bridge (it must settle, never stay pending).
const http = require('http');
const fs = require('fs');
const { unixFetch } = require('../../lib/unix-fetch');
const { createSessionsProxy } = require('../../lib/sessions-proxy');

const sock = `/tmp/hmuf-${process.pid}.sock`;
try { fs.unlinkSync(sock); } catch (_) {}
const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/stall-body')) { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"sessions":['); }
  // anything else: never answer
});

function settle(p, ms) {
  return Promise.race([
    p.then(() => 'resolved', (e) => `rejected:${(e && e.name) || 'Error'}`),
    new Promise((r) => setTimeout(() => r('pending'), ms)),
  ]);
}

srv.listen(sock, async () => {
  const out = {};
  for (const [k, path] of [['noHeaders', '/never'], ['stalledBody', '/stall-body']]) {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 200);
    out[k] = await settle(unixFetch(sock, path, { signal: ctrl.signal }).then((r) => r.json()), 2000);
  }
  // GET /api/sessions through the proxy against a bridge that never answers must answer (machine ok:false),
  // never hang: the proxy keeps ONE read per machine in flight, so a read that never settles froze every
  // device's list on the last good one.
  const m = { id: 'mac', label: 'Mac', socketPath: sock, secret: 's' };
  const proxy = createSessionsProxy({
    machines: [m],
    upstream: (mm, pq, init) => unixFetch(mm.socketPath, '/never', init),
    accessHeaders: () => ({}),
    findMachine: () => m,
    listTimeoutMs: 300,
  });
  const res = { code: 0, body: '', writeHead(c) { this.code = c; }, end(b) { this.body = b; } };
  const done = proxy.handle({ method: 'GET' }, res, new URL('http://x/api/sessions'));
  const how = await settle(done, 2000);
  out.proxyList = how === 'resolved' ? `${res.code}:${JSON.parse(res.body).machines[0].error}` : how;
  console.log(JSON.stringify(out));
  srv.close(); try { fs.unlinkSync(sock); } catch (_) {}
  process.exit(0);
});
