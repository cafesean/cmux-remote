'use strict';
// HMX24-07: per-transcript parse results kept across list builds (the transcript tail a row's status comes
// from, and its context usage). An entry is valid only while the file's (mtimeMs, size) match the stat the
// caller just took, so a changed transcript is always read again. Bounded LRU (max entries); retain(keys)
// drops every entry the last build did not use (closed panes, /clear, gone or unreadable files).
// A failed read is never stored: the caller stores only a real result, so the next build reads again.
// max = 0 turns the cache off (every get misses), which is how tests compare a build before and after.
function createRowCache({ max }) {
  const cap = Math.max(0, Math.floor(Number(max)) || 0);
  const m = new Map();   // key -> { path, mtimeMs, size, v }; insertion order = least recently used first
  function get(key, st) {
    if (!cap || !st) return undefined;
    const e = m.get(key);
    if (!e) return undefined;
    if (e.mtimeMs !== st.mtimeMs || e.size !== st.size) { m.delete(key); return undefined; }
    m.delete(key); m.set(key, e);   // most recently used last
    return e.v;
  }
  function set(key, p, st, v) {
    if (!cap || !st || v == null) return;
    m.delete(key);
    m.set(key, { path: p, mtimeMs: st.mtimeMs, size: st.size, v });
    while (m.size > cap) m.delete(m.keys().next().value);
  }
  // HMX28-01: the last value stored under key, whatever the file's stat now (the delta readers' state).
  // Ask before get(): a get() that finds the file changed drops the entry.
  function prev(key) {
    const e = cap ? m.get(key) : undefined;
    return e ? e.v : undefined;
  }
  function retain(keys) {
    for (const k of m.keys()) if (!keys.has(k)) m.delete(k);
  }
  return { get, set, prev, retain, get size() { return m.size; } };
}

module.exports = { createRowCache };
