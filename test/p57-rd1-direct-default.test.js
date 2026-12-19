'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { lanDirectOn } = require('../lib/lan-direct-on');

test('p57 RD1: the direct path is on by default and off only with HMX_LAN_DIRECT=0', () => {
  assert.strictEqual(lanDirectOn({}), true);
  assert.strictEqual(lanDirectOn({ HMX_LAN_DIRECT: '1' }), true);
  assert.strictEqual(lanDirectOn({ HMX_LAN_DIRECT: '0' }), false);
});
