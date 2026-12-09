'use strict';
// HMX28-03 (Bridge memory retainer: held requests). The mem line showed GET /cmux/sessions* and
// GET /cmux/layout-stream in flight for 1000+ s, growing 60 s a minute. lib/held-requests.js: every daemon request
// sees 'close' when its client leaves (Bun emits none), a non-stream answer ends by heldRequests.maxMs (504
// deadline), and lib/unix-fetch.js destroys the request on an abort after the headers so the bridge sees the
// client go. The fixture runs under Bun (the Bridge runtime) and node; Bun is skipped when no bun binary is found.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { LIMITS } = require('../config/limits');

const BUN = [process.env.BUN_BIN, path.join(os.homedir(), '.bun/bin/bun'), '/opt/homebrew/bin/bun'].find((p) => p && fs.existsSync(p));
const FIXTURE = path.join(__dirname, 'fixtures', 'held-requests.js');

for (const [name, run] of [['bun', BUN], ['node', process.execPath]]) {
  test(`HMX28-03: no held request outlives its client or its deadline under ${name}`, { skip: !run && 'no bun' }, () => {
    const out = JSON.parse(execFileSync(run, [FIXTURE], { timeout: 20000 }).toString().trim().split('\n').pop());
    assert.deepStrictEqual(out, {
      neverAnswers: '504:deadline',          // a read that never answers ends at the deadline
      neverAnswersWithinDeadline: true,
      streamKept: 'open',                    // a live stream is not cut by the deadline
      streamLeft: true,                      // a stream whose client aborted after the headers saw 'close'
      leftEarly: true,                       // a client gone before the first await settled: 'close' fired
      streamTimersLive: false,               // the stream routes freed their heartbeat timers
      inflightOld: '-',                      // nothing left in flight on the mem line
    });
  });
}

test('guard: HELD_REQUEST_MAX_MS is LIMITS heldRequests.maxMs and above the longest relay timeout', () => {
  const { HELD_REQUEST_MAX_MS } = require('../lib/held-requests');
  assert.equal(HELD_REQUEST_MAX_MS, LIMITS.heldRequests.maxMs);
  assert.equal(LIMITS.heldRequests.maxMs, 120000);
  assert.ok(LIMITS.heldRequests.maxMs > LIMITS.choice.askFormRelayTimeoutMs);
});

test('bridge.js installs the held-request guard on the daemon server', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  assert.match(src, /require\('\.\/lib\/held-requests'\)\.install\(server\)/);
});
