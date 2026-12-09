'use strict';
// HMXL-010 (p49 A2.6): Codex row activity from the rollout file the Bridge already joined.
// File reads only (stat + one bounded tail read): no tmux, cmux or ps call per row.
//   lastActivity = rollout mtime in ms (same meaning as a Claude row's lastActivity).
//   status       = 'working' when the newest turn marker in the tail is task_started and the file
//                  moved within workingMaxMs; otherwise 'idle'. Codex panes still never follow (D26).

const LIMITS = {
  codexTailBytes: 64 * 1024,        // newest bytes scanned for a turn marker; a turn marker is a short line, 64 KB spans many tool outputs
  codexWorkingMaxMs: 30 * 60 * 1000, // task_started with no task_complete and no file write for this long = crashed/killed -> idle (= status.js workingMaxMs)
};

// Newest of task_started | task_complete | turn_aborted in the tail text: 'working' only for task_started.
function turnState(text) {
  let state = null;
  for (const ln of text.split('\n')) {
    if (!ln.includes('"task_') && !ln.includes('"turn_aborted"')) continue;
    let r; try { r = JSON.parse(ln); } catch (_) { continue; }   // first line of the window may be cut
    const t = r && r.type === 'event_msg' && r.payload && r.payload.type;
    if (t === 'task_started') state = 'working';
    else if (t === 'task_complete' || t === 'turn_aborted') state = 'idle';
  }
  return state;
}

// o = { fh, st } from safeOpen (caller closes fh). Returns { lastActivity, status }.
async function codexActivity(o, now, limits = LIMITS) {
  const lastActivity = Math.floor(o.st.mtimeMs);
  const size = o.st.size;
  const len = Math.min(size, limits.codexTailBytes);
  let state = null;
  if (len > 0) {
    const buf = Buffer.alloc(len);
    try {
      const { bytesRead } = await o.fh.read(buf, 0, len, size - len);
      state = turnState(buf.subarray(0, bytesRead).toString('utf8'));
    } catch (_) { state = null; }
  }
  const fresh = now - lastActivity <= limits.codexWorkingMaxMs;
  return { lastActivity, status: state === 'working' && fresh ? 'working' : 'idle' };
}

module.exports = { codexActivity, turnState, LIMITS };
