'use strict';
// HMX21-04 (L4: Bridge answers in time). Review bridge-js.md BJ-02: the app gives up after 2 reads x 8 s.
// A just-restarted bridge (no list yet, build 2-9 s) and a slow bridge behind a server holding a good list
// must both answer the list route well inside that, never after a whole build or the 10 s relay timeout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes } = require('../sessions/routes.js');
const { createSessionsProxy } = require('../lib/sessions-proxy.js');
const cfg = require('../config/limits');

const APP_READ_TIMEOUT_MS = 8000;   // the app's per-read limit (review BJ-02), the bound under test
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const TREE = [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:1', ref: 'surface:1', title: 't', type: 'terminal' }] }];

test('config: both waits sit under the app read timeout', () => {
  assert.ok(cfg.get('listBuild', 'coldAnswerMs') < APP_READ_TIMEOUT_MS);
  assert.ok(cfg.get('sessionsProxy', 'listStaleRaceMs') < APP_READ_TIMEOUT_MS);
});

test('BJ-02 bridge: a cold GET with a slow first build answers warming: true in time, then the built list', async () => {
  let builds = 0;
  const r = createSessionRoutes({
    machineId: 'mac', backend: 'cmux', home: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx21-04-'))),
    listColdAnswerMs: 150,
    loadTree: async () => { builds++; await wait(600); return TREE; },
    procSnapshot: async () => ({ table: [], sessions: [] }),
  });
  const get = () => new Promise((resolve) => {
    let code = 0; const t0 = Date.now();
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve({ code, body: JSON.parse(b), ms: Date.now() - t0 }) }, new URL('http://x/cmux/sessions'));
  });
  const a = await get();
  assert.ok(a.ms < 500, 'answered in ' + a.ms + ' ms, not after the 600 ms build');
  assert.equal(a.code, 200);
  assert.equal(a.body.warming, true);
  assert.deepEqual(a.body.sessions, []);
  assert.equal(a.body.machineId, 'mac');
  await wait(700);
  const b = await get();
  assert.equal(b.body.warming, undefined);
  assert.equal(b.body.sessions.length, 1);
  assert.equal(builds, 1, 'the cold GET joined the one build, it did not start another');
});

function proxy(staleRaceMs) {
  const mode = { a: 'ok' };
  const machines = [{ id: 'default', label: 'Mac', secret: 's' }];
  const sess = [{ id: 'mac-a:surface:1', machine: 'mac-a', surface: 'surface:1', kind: 'claude', title: 't' }];
  const p = createSessionsProxy({
    machines, staleRaceMs, accessHeaders: () => ({}), findMachine: (id) => machines.find((m) => m.id === id) || null,
    upstream: async () => {
      if (mode.a === 'slow') await wait(600);
      if (mode.a === 'warming') return { ok: true, status: 200, json: async () => ({ machineId: 'mac-a', sessions: [], warming: true }) };
      return { ok: true, status: 200, json: async () => ({ machineId: 'mac-a', sessions: sess }) };
    },
  });
  const get = () => new Promise((resolve) => {
    let code = 0; const t0 = Date.now();
    p.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve({ code, body: JSON.parse(b), ms: Date.now() - t0 }) }, new URL('http://x/api/sessions'));
  });
  return { get, mode };
}

test('BJ-02 server: a slow bridge read answers the last good list (stale) at the race, not after the read', async () => {
  const { get, mode } = proxy(150);
  assert.equal((await get()).body.sessions.length, 1);
  mode.a = 'slow';
  const b = await get();
  assert.ok(b.ms < 500, 'answered in ' + b.ms + ' ms');
  assert.equal(b.body.sessions.length, 1);
  assert.equal(b.body.machines[0].ok, true);
  assert.equal(b.body.machines[0].stale, true);
  await wait(700);
});

test('BJ-02 server: a warming bridge is reachable and never replaces the last good list', async () => {
  const { get, mode } = proxy(150);
  mode.a = 'warming';
  const a = await get();
  assert.equal(a.body.machines[0].ok, true);
  assert.equal(a.body.machines[0].warming, true);
  assert.equal(a.body.sessions.length, 0);
  mode.a = 'ok';
  await get();
  mode.a = 'warming';
  const c = await get();
  assert.equal(c.body.sessions.length, 1, 'last good list kept');
  assert.equal(c.body.machines[0].warming, true);
  assert.equal(c.body.machines[0].stale, true);
});
