'use strict';
// HMX24-07 micro-benchmark (not a test): one list build, first call vs second call, over the busy-Mac
// fixture (40 panes, 10 transcripts of 2 MB each; 30 panes join by hook event, 10 by cwd).
// Run: node test/hmx24-07-list-bench.js   (prints ms; cache off = the build as it was before HMX24-07)
const { makeFixture, getList } = require('./helpers/hmx24-list-fixture.js');

(async () => {
  const fx = makeFixture({ panes: 40, transcripts: 10, bytes: 2 * 1024 * 1024, eventPanes: 30 });
  const time = async (r) => { const t = process.hrtime.bigint(); await getList(r); return Number(process.hrtime.bigint() - t) / 1e6; };
  try {
    for (const [name, extra] of [['cache off', { rowCacheMax: 0 }], ['cache on', {}]]) {
      const lines = [];
      const r = fx.routes({ ...extra, log: (l) => lines.push(l) });
      const first = await time(r);
      const second = await time(r);
      const third = await time(r);
      console.log(`${name}: first ${first.toFixed(1)} ms, second ${second.toFixed(1)} ms, third ${third.toFixed(1)} ms`);
      console.log(`  ${lines[1]}`);
    }
  } finally { fx.cleanup(); }
})();
