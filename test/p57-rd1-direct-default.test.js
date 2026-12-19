'use strict';
// p57 RD1 (HMX-216, core:standards § Switches and Flags): the direct path is the only path, with no env switch.
// No file the Bridge runs may read an HMX_LAN_DIRECT variable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'test' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(c?js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('p57 RD1: no Bridge source reads an HMX_LAN_DIRECT switch', () => {
  const files = walk(root);
  assert.ok(files.some((f) => f.endsWith('server.js')), 'walk found server.js (known-present control)');
  const hits = files.filter((f) => /HMX_LAN_DIRECT(?!_)|lan-direct-on/.test(fs.readFileSync(f, 'utf8')));
  assert.deepStrictEqual(hits.map((f) => path.relative(root, f)), []);
});
