'use strict';
// HMXL-004 fixture, run under Bun: a plain node:http server (as bridge.js serves /cmux/*) answers
// GET /cmux/sessions-stream from sessions/routes.js. More clients than listStreamsMax connect and leave
// without a clean close; then one more must still get 200. Prints { leaked, lastCode }.
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionRoutes, LIMITS } = require(path.join(__dirname, '..', '..', 'sessions', 'routes.js'));

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmxl4-bun-')));
const r = createSessionRoutes({
  machineId: 'm', backend: 'cmux', home, listSnapshotMs: 50, joinPollMs: 60000, statusPollMs: 60000,
  sseHead: (res) => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }),
  log: () => {},
  loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:1', ref: 'surface:1', title: 't', type: 'terminal' }] }],
  readEvents: async () => ({ events: [], more: false }),
  procSnapshot: async () => ({ table: [], sessions: [] }),
});
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (!r.handle(req, res, u)) { res.writeHead(404); res.end(); }
});

function client(port, holdMs) {
  return new Promise((resolve) => {
    let head = '';
    const s = net.connect(port, '127.0.0.1', () => s.write('GET /cmux/sessions-stream HTTP/1.1\r\nhost: x\r\n\r\n'));
    s.on('data', (d) => { head += d.toString(); });
    setTimeout(() => { s.destroy(); resolve(Number((/^HTTP\/1\.1 (\d+)/.exec(head) || [])[1] || 0)); }, holdMs);
    s.on('error', () => resolve(0));
  });
}

srv.listen(0, '127.0.0.1', async () => {
  const port = srv.address().port;
  for (let i = 0; i < LIMITS.listStreamsMax + 2; i++) await client(port, 150);
  await new Promise((res) => setTimeout(res, LIMITS.listStreamGoneMs + 800));
  const leaked = r.cacheSizes().listStreams;
  const lastCode = await client(port, 300);
  console.log(JSON.stringify({ leaked, lastCode }));
  process.exit(0);
});
