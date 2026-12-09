'use strict';
// k37 (2026-12-09): the tunnel agent checks every TUNNEL_OWNER_CHECK_MS that the listener on 127.0.0.1:PORT is this
// bundle's own runtime (security review 2026-11-06 P1). On a loaded Mac a slow lsof (3 s timeout) or a short
// server listener blip read as "not ours", the agent SIGTERMed itself and cloudflared dropped the tunnel (~40 s gap).
//
// Rule: a failed or timed-out read is UNKNOWN, never "not ours". Only a positive read counts as foreign:
//   ok                    our runtime holds the port
//   no_listener           lsof ran and found no listener of this user (another user may hold it: lsof is -u filtered)
//   listener_not_runtime  lsof ran and the listener of this user is another binary
//   lsof_timeout / lsof_error / runtime_missing   UNKNOWN: logged, never counted, never stops the tunnel
// The tunnel stops only after OWNER_MISS_LIMIT consecutive foreign reads; an ok read resets the count, an unknown
// read leaves it as it is.

// LIMIT: consecutive foreign reads before the tunnel stops. 3 x TUNNEL_OWNER_CHECK_MS (10 s) = ~30 s, longer than a
// server restart blip, short enough that a port taken by another user is not served for long.
const OWNER_MISS_LIMIT = 3;

const FOREIGN = new Set(['no_listener', 'listener_not_runtime']);

/**
 * Classify the listener on 127.0.0.1:port. `run(bin, args)` returns { status: 'ok'|'nomatch'|'timeout'|'error', out }
 * ('nomatch' = lsof exited 1 with nothing on stderr: it ran and found nothing). `realpath(p)` throws when p is gone.
 */
function classify(port, { run, realpath, runtime, uid }) {
  const r = run('/usr/sbin/lsof', ['-nP', '-a', '-u', String(uid), `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-Fp']);
  if (r.status === 'timeout') return 'lsof_timeout';
  if (r.status === 'error') return 'lsof_error';
  const pids = (r.out || '').split('\n').filter((l) => l.startsWith('p')).map((l) => l.slice(1));
  if (!pids.length) return 'no_listener';
  let mine;
  try { mine = realpath(runtime); } catch (_) { return 'runtime_missing'; }
  let unknown = null;
  for (const pid of pids) {
    const t = run('/usr/sbin/lsof', ['-nP', '-a', '-p', pid, '-d', 'txt', '-Fn']);
    if (t.status === 'timeout') { unknown = 'lsof_timeout'; continue; }
    if (t.status !== 'ok') { unknown = unknown || 'lsof_error'; continue; }
    const txt = (t.out || '').split('\n').find((l) => l.startsWith('n'));
    if (!txt) { unknown = unknown || 'lsof_error'; continue; }
    let real;
    try { real = realpath(txt.slice(1)); } catch (_) { unknown = unknown || 'lsof_error'; continue; }
    if (real === mine) return 'ok';
  }
  return unknown || 'listener_not_runtime';
}

/**
 * One owner-check tick. `check()` returns a classify() result; `log(event, fields)` writes core.log; `stop(why)` is
 * called once, after `limit` consecutive foreign reads. Returns the tick function.
 */
function ownerCheck({ check, log, stop, limit = OWNER_MISS_LIMIT }) {
  let misses = 0;
  let stopped = false;
  return function tick() {
    if (stopped) return;
    const why = check();
    if (why === 'ok') {
      if (misses) log('tunnel-owner-ok', [['after_misses', misses]]);
      misses = 0;
      return;
    }
    if (!FOREIGN.has(why)) {
      log('tunnel-owner-unknown', [['detail', why], ['count', misses], ['limit', limit]]);
      return;
    }
    misses += 1;
    log('tunnel-owner-miss', [['detail', why], ['count', misses], ['limit', limit]]);
    if (misses >= limit) { stopped = true; stop(why, misses); }
  };
}

module.exports = { OWNER_MISS_LIMIT, FOREIGN, classify, ownerCheck };
