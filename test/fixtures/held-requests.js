'use strict';
// HMX28-03 fixture (runs under Bun and node): a daemon-like http server on a unix socket with the held-request
// guard and mem attribution installed. Prints one JSON line:
//   neverAnswers  - a GET whose handler awaits a read that never settles: status the client got (504 deadline)
//   streamLeft    - an SSE route whose client aborts after the headers: did the route see 'close' (frees timers)
//   leftEarly     - a client that leaves before the handler's first await settles: did req 'close' fire
//   streamKept    - an SSE route with a live client past the deadline: still open (streams are exempt)
//   inflightOld   - the mem line's inflightOld once every client is gone ('-' = nothing held)
const http = require('http');
const fs = require('fs');
const { unixFetch } = require('../../lib/unix-fetch');
const held = require('../../lib/held-requests');
const ma = require('../../lib/mem-attribution');

const MAX_MS = 400;
const POLL_MS = 50;
const sock = `/tmp/hmhr-${process.pid}.sock`;
try { fs.unlinkSync(sock); } catch (_) {}

const seen = { streamClosed: false, earlyClosed: false, streamTimerLive: false };
const never = new Promise(() => {});
const srv = http.createServer(async (req, res) => {
  if (req.url === '/never') { await never; res.end('x'); return; }
  if (req.url === '/early') {
    req.once('close', () => { seen.earlyClosed = true; });
    await new Promise((r) => setTimeout(r, 300));   // the client is gone before this settles
    return;   // never answers: only 'close' (or the deadline) ends it
  }
  if (req.url.startsWith('/stream')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': connected\n\n');
    seen.streamTimerLive = true;
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 100);
    req.on('close', () => { clearInterval(hb); seen.streamTimerLive = false; if (req.url === '/stream-left') seen.streamClosed = true; try { res.end(); } catch (_) {} });
    return;
  }
  res.end('ok');
});
held.install(srv, { maxMs: MAX_MS, pollMs: POLL_MS });
ma._reset();
ma.install(srv, { start: false });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const memOld = (oldMs) => {
  const line = ma.tick({ memoryUsage: () => ({ rss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }), jsc: () => { throw new Error('no bun:jsc'); }, now: () => Date.now() + oldMs });
  return / inflightOld=(\S+) /.exec(line)[1];
};

srv.listen(sock, async () => {
  const out = {};
  // 1. never answers -> 504 deadline
  const t0 = Date.now();
  try { const r = await unixFetch(sock, '/never'); out.neverAnswers = `${r.status}:${(await r.json()).error}`; } catch (e) { out.neverAnswers = `rejected:${e.name}`; }
  out.neverAnswersWithinDeadline = Date.now() - t0 < MAX_MS * 4;
  // 2. stream, client aborts after headers
  const c2 = new AbortController();
  const r2 = await unixFetch(sock, '/stream-left', { signal: c2.signal });
  const rd = r2.body.getReader(); rd.read().catch(() => {});
  await wait(100); c2.abort(); rd.cancel().catch(() => {});
  // 3. client leaves before the first await settles
  const c3 = new AbortController();
  const p3 = unixFetch(sock, '/early', { signal: c3.signal }).catch(() => {});
  await wait(30); c3.abort(); await p3;
  // 4. a live stream past the deadline
  const c4 = new AbortController();
  const r4 = await unixFetch(sock, '/stream-kept', { signal: c4.signal });
  const rd4 = r4.body.getReader();
  await wait(MAX_MS + 200);
  out.streamKept = await Promise.race([rd4.read().then((x) => (x.done ? 'ended' : 'open'), () => 'errored'), wait(500).then(() => 'silent')]);
  c4.abort(); rd4.cancel().catch(() => {});
  await wait(POLL_MS * 6);
  out.streamLeft = seen.streamClosed;
  out.leftEarly = seen.earlyClosed;
  out.streamTimersLive = seen.streamTimerLive;
  out.inflightOld = memOld(60000);
  console.log(JSON.stringify(out));
  srv.close(); try { fs.unlinkSync(sock); } catch (_) {}
  process.exit(0);
});
