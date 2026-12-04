'use strict';
// HMX-205: once-a-minute daemon memory attribution line (lib/mem-attribution.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const ma = require('../lib/mem-attribution');

const MB = 1024 * 1024;
const fakeMem = () => ({ rss: 548 * MB, heapUsed: 20.25 * MB, external: 3 * MB, arrayBuffers: 1.5 * MB });
const noJsc = () => { throw new Error('no bun:jsc'); };

function fakeRes() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.socket = { destroyed: false };
  res.writableLength = 0;
  res.headers = {};
  res.getHeader = (k) => res.headers[k.toLowerCase()];
  res.writeHead = function () { return this; };
  return res;
}

test('guard: MEM_ATTRIBUTION_EVERY_MS / MAX_KEYS come from LIMITS memAttribution (60000 / 64)', () => {
  const { LIMITS } = require('../config/limits');
  assert.equal(LIMITS.memAttribution.everyMs, 60000);
  assert.equal(ma.MEM_ATTRIBUTION_EVERY_MS, 60000);
  assert.equal(LIMITS.memAttribution.maxKeys, 64);
  assert.equal(ma.MEM_ATTRIBUTION_MAX_KEYS, 64);
});

test('routeKey: method + first two segments, ids/numbers -> :id, no query, no names past two segments', () => {
  assert.equal(ma.routeKey('GET', '/cmux/screen/mouse?x=1&y=2'), 'GET/cmux/screen');
  assert.equal(ma.routeKey('POST', '/cmux/send'), 'POST/cmux/send');
  assert.equal(ma.routeKey('GET', '/cmux/12345/read'), 'GET/cmux/:id');
  assert.equal(ma.routeKey('GET', '/cmux/surface:7'), 'GET/cmux/:id');
  assert.equal(ma.routeKey('GET', '/cmux/3f2a9c1e-0000-4000-8000-000000000000'), 'GET/cmux/:id');
  assert.equal(ma.routeKey('GET', '/cmux/accounts/example-session'), 'GET/cmux/accounts');
  assert.equal(ma.routeKey('GET', '/healthz'), 'GET/healthz');
  assert.equal(ma.routeKey('GET', '/'), 'GET/');
  assert.equal(ma.routeKey('weird method', '/x'), 'OTHER/x');
});

test('stream tracked from writeHead, then freed when destroyed without close', () => {
  ma._reset();
  const res = fakeRes();
  ma.onRequest({ method: 'GET', url: '/cmux/events' }, res);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.writableLength = 4096;
  assert.match(ma.tick({ memoryUsage: fakeMem, jsc: noJsc }), / streams=1 streamBuffered=4 /);
  res.socket.destroyed = true;   // Bun behind the front door: no 'close' event
  assert.match(ma.tick({ memoryUsage: fakeMem, jsc: noJsc }), / streams=0 streamBuffered=0 /);
  assert.equal(ma._state.streams.size, 0);
});

test('octet-stream via setHeader counts; json does not; close frees', () => {
  ma._reset();
  const a = fakeRes(); a.headers['content-type'] = 'application/octet-stream';
  ma.onRequest({ method: 'GET', url: '/cmux/screen/stream' }, a);
  a.writeHead(200);
  const b = fakeRes();
  ma.onRequest({ method: 'GET', url: '/cmux/list' }, b);
  b.writeHead(200, { 'content-type': 'application/json' });
  assert.equal(ma._state.streams.size, 1);
  a.emit('close');
  assert.equal(ma._state.streams.size, 0);
});

test('spawns counted by basename without args; exec counts the first word; nested calls counted once', () => {
  ma._reset();
  const calls = [];
  const cp = {
    spawn: (cmd, args) => { calls.push(['spawn', cmd, args]); return 's'; },
    execFile: (cmd, args) => { calls.push(['execFile', cmd, args]); return 'f'; },
    exec(line) { calls.push(['exec', line]); return cp.execFile('/bin/sh', ['-c', line]); },
  };
  const http = { request: () => 'r', get() { return http.request(); } };
  const g = { fetch: async () => 'ok' };
  ma.patchModules({ childProcess: cp, nets: [http], global: g, force: true });
  assert.equal(cp.spawn('/usr/local/bin/tmux', ['send-keys', '-t', 'secret-arg']), 's');
  cp.execFile('/usr/bin/osascript', ['-e', 'tell app "Example" to quit']);
  cp.execFile('tmux', ['ls']);
  cp.exec('cmux list --json');
  http.get('http://example.com/x');
  g.fetch('https://example.com/y');
  assert.equal(calls.length, 5, 'originals still run with their args');
  const line = ma.tick({ memoryUsage: fakeMem, jsc: noJsc });
  assert.match(line, / spawns=tmux:2,cmux:1,osascript:1 /);
  assert.match(line, / outbound=2$/);
  for (const bad of ['secret-arg', 'send-keys', 'Example', '--json', 'example.com', '/usr/', 'sh:']) assert.ok(!line.includes(bad), bad);
});

test('line format: MB fields, jscObjects only when bun:jsc is present, routes sorted by count', () => {
  ma._reset();
  for (const u of ['/cmux/list', '/cmux/list?x=1', '/cmux/send']) ma.onRequest({ method: 'GET', url: u }, fakeRes());
  const line = ma.tick({ memoryUsage: fakeMem, jsc: () => ({ heapStats: () => ({ objectCount: 1234 }) }) });
  assert.equal(line, 'mem rss=548.0 heapUsed=20.3 external=3.0 arrayBuffers=1.5 jscObjects=1234 streams=0 streamBuffered=0 spawns=- routes=GET/cmux/list:2,GET/cmux/send:1 outbound=0');
  const noBun = ma.tick({ memoryUsage: fakeMem, jsc: noJsc });
  assert.ok(!noBun.includes('jscObjects'));
  assert.match(noBun, /^mem rss=\S+ heapUsed=\S+ external=\S+ arrayBuffers=\S+ streams=\d+ streamBuffered=\d+ spawns=\S+ routes=\S+ outbound=\d+$/);
});

test('counters reset after a tick', () => {
  ma._reset();
  ma.onRequest({ method: 'POST', url: '/cmux/send' }, fakeRes());
  ma._state.counters.outbound = 3;
  assert.match(ma.tick({ memoryUsage: fakeMem, jsc: noJsc }), /routes=POST\/cmux\/send:1 outbound=3$/);
  assert.match(ma.tick({ memoryUsage: fakeMem, jsc: noJsc }), /spawns=- routes=- outbound=0$/);
});

test('install: hooks server requests, timer is unref\'d, a throwing tick never throws', () => {
  ma._reset();
  const server = new EventEmitter();
  const lines = [];
  const h = ma.install(server, { everyMs: 60000, log: (m) => lines.push(m), memoryUsage: fakeMem, jsc: noJsc });
  server.emit('request', { method: 'GET', url: '/cmux/list' }, fakeRes());
  h.tick();
  assert.match(lines[0], /routes=GET\/cmux\/list:1 /);
  const bad = ma.install(null, { everyMs: 60000, log: () => { throw new Error('x'); }, memoryUsage: fakeMem });
  assert.doesNotThrow(() => bad.tick());
  h.stop(); bad.stop();
});
