'use strict';
// p58-U6h C: an oversize POST to a Bridge socket route (e.g. /cmux/screen/unlock/open, cap unlock.messageMaxBytes)
// answers 413 `{result:'bad_request'}` before the close, instead of a dropped connection. Real http server on a unix
// socket, as the Bridge listens. Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { readCapped } = require('../lib/read-body');

function serve(cap, seen) {
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'u6h-')), 'b.sock');
  const srv = http.createServer((req, res) => readCapped(req, res, cap, (body) => {
    seen.push(body.length);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: 'ok', n: body.length }));
  }));
  return new Promise((r) => srv.listen(sock, () => r({ srv, sock })));
}

function post(sock, body) {
  return new Promise((resolve) => {
    const req = http.request({ socketPath: sock, method: 'POST', path: '/cmux/screen/unlock/open',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t, conn: res.headers.connection }));
      res.on('error', () => resolve({ status: res.statusCode, text: t }));
    });
    req.on('error', (e) => resolve({ error: e.code }));
    req.end(body);
  });
}

test('U6h C: oversize body -> 413 {result:bad_request} then close; handler never runs', async () => {
  const seen = [];
  const { srv, sock } = await serve(1024, seen);
  try {
    for (const size of [1025, 64 * 1024, 2 * 1024 * 1024]) {
      const r = await post(sock, JSON.stringify({ opId: 'example', envelope: 'x'.repeat(size) }));
      assert.equal(r.error, undefined, `size ${size}: answered, not dropped (${r.error})`);
      assert.equal(r.status, 413, `size ${size}`);
      assert.deepEqual(JSON.parse(r.text), { result: 'bad_request' });
      assert.equal(r.conn, 'close');
    }
    assert.deepEqual(seen, [], 'route handler never ran on an oversize body');
    const ok = await post(sock, JSON.stringify({ opId: 'example' }));
    assert.equal(ok.status, 200, 'a body under the cap still reaches the route');
    assert.equal(seen.length, 1);
  } finally { srv.close(); }
});

test('U6h C: no res known -> plain close (old behaviour), never a throw', async () => {
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'u6h-')), 'b.sock');
  const srv = http.createServer((req) => readCapped(req, undefined, 16, () => assert.fail('no handler')));
  await new Promise((r) => srv.listen(sock, r));
  try {
    const r = await post(sock, 'x'.repeat(100000));
    assert.ok(r.error, 'connection dropped');
  } finally { srv.close(); }
});

test('U6h C: bridge.js cmuxReadBody reads through readCapped with the recorded res; unlock/open keeps its cap', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  const fn = src.slice(src.indexOf('function cmuxReadBody('), src.indexOf("const { readCapped } = require('./lib/read-body')"));
  assert.match(fn, /readCapped\(req, privateRes\.get\(req\), cap,/);
  assert.doesNotMatch(fn, /req\.destroy\(\)/, 'no bare drop left in cmuxReadBody');
  const open = src.slice(src.indexOf("p === '/cmux/screen/unlock/open'"));
  assert.match(open.slice(0, 600), /LIMITS\.unlock\.messageMaxBytes\)/);
});

test('U6h C: a body past DRAIN_MAX is cut, never buffered', async () => {
  const { DRAIN_MAX } = require('../lib/read-body');
  const seen = [];
  const { srv, sock } = await serve(1024, seen);
  try {
    const r = await post(sock, 'x'.repeat(DRAIN_MAX + 2 * 1024 * 1024));
    assert.ok(r.error || r.status === 413, 'cut or answered, never handled');
    assert.deepEqual(seen, []);
  } finally { srv.close(); }
});
