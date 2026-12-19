'use strict';
// p57 RD1 (HMX-216): the App Store Tailscale binary answers `status --json` only when TERM or SHLVL is set;
// launchd agents have neither, so the Bridge's read hung until its timeout (server.log `tailscale-reach: error (timeout)`).
const test = require('node:test');
const assert = require('node:assert');
const { defaultExec, cliEnv } = require('../lib/tailscale-reach');

test('the Tailscale CLI is run with TERM set even when the caller has none (launchd)', async () => {
  let seen = null;
  const run = (bin, args, opts, cb) => { seen = opts.env; cb(null, '{"BackendState":"Running"}'); };
  await defaultExec({ timeoutMs: 1000, maxBytes: 1024, bins: ['/opt/example/tailscale'], exists: () => true, run, base: { HOME: '/home/example' } });
  assert.strictEqual(seen.TERM, 'dumb');
  assert.strictEqual(seen.HOME, '/home/example');
});

test('an existing TERM is kept', () => {
  assert.strictEqual(cliEnv({ TERM: 'xterm-256color' }).TERM, 'xterm-256color');
});
