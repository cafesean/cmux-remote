'use strict';
// HMX k29 (session list frozen on every device, new sessions shown as Terminal, Reload did nothing): under Bun,
// http.request ignored an abort that came before the response headers, so lib/unix-fetch.js never settled;
// the sessions proxy keeps one list read per machine in flight and served the last good list forever.
// The fixture runs under Bun (the Bridge runtime); skipped when no bun binary is found.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BUN = [process.env.BUN_BIN, path.join(os.homedir(), '.bun/bin/bun'), '/opt/homebrew/bin/bun'].find((p) => p && fs.existsSync(p));
const FIXTURE = path.join(__dirname, 'fixtures', 'unix-fetch-abort.js');

for (const [name, run] of [['bun', BUN], ['node', process.execPath]]) {
  test(`k29: an aborted unix read settles and the list answers under ${name}`, { skip: !run && 'no bun' }, () => {
    const out = JSON.parse(execFileSync(run, [FIXTURE], { timeout: 20000 }).toString().trim().split('\n').pop());
    assert.deepStrictEqual(out, { noHeaders: 'rejected:AbortError', stalledBody: out.stalledBody.startsWith('rejected:') ? out.stalledBody : 'rejected:*', proxyList: '200:bridge_unreachable' });
  });
}
