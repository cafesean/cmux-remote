#!/usr/bin/env node
'use strict';
// HMX-216 diagnostic (read-only): for every cmux terminal surface, which step of the Bridge's
// surface -> tmux session lookup (sessions/procs.js envOwner) matched, and what agent the Bridge finds.
// Prints titles, counts and booleans only: never an environment value, argv or id beyond 8 chars.
//
//   node scripts/diag-surface-owners.js            (run on the Mac whose panes look wrong)
const { execFileSync } = require('child_process');
const procs = require('../sessions/procs');

function tree() {
  const out = execFileSync(process.env.CMUX_BIN || 'cmux', ['tree', '--all', '--json', '--id-format', 'both'], { encoding: 'utf8', timeout: 15000 });
  const j = JSON.parse(out);
  const rows = [];
  for (const w of j.windows || []) for (const ws of w.workspaces || []) for (const p of ws.panes || []) for (const s of p.surfaces || []) {
    if (s.type && s.type !== 'terminal') continue;
    rows.push({ id: String(s.id || '').toUpperCase(), ref: s.ref, title: String(s.title || '').slice(0, 40) });
  }
  return rows;
}

(async () => {
  const snap = await procs.snapshot({});
  const sessions = snap.sessions || [];
  const clientPids = sessions.flatMap((s) => s.clientPids || []);
  const underApp = clientPids.filter((pid) => procs.underCmuxApp(snap.table, pid));
  const clients = await procs.clientOwners(snap, {});
  console.log(`tmux sessions=${sessions.length} clients=${clientPids.length} clientsUnderCmuxApp=${underApp.length} clientEnvIds=${clients.size} anonClients=${(clients.anon || []).length} directAgentsMax=${procs.LIMITS.directAgentsMax}`);
  const rows = tree();
  let unmatched = 0;
  for (const r of rows) {
    const viaClient = clients.has(r.id);
    const viaSessionEnv = !viaClient && !!procs.ownerOf(sessions, r.id);
    const viaTitle = !viaClient && !viaSessionEnv && !!procs.attachedSession(snap, { id: r.id, title: r.title });
    let kind = '-';
    try { const a = await procs.agentFor({ id: r.id }, {}); kind = a ? a.kind : 'none'; } catch (e) { kind = 'error'; }
    const how = viaClient ? 'client-env' : viaSessionEnv ? 'session-env' : viaTitle ? 'attach-title' : 'NONE';
    if (how === 'NONE') unmatched++;
    console.log(`${r.id.slice(0, 8)} ${String(r.ref || '').padEnd(18)} ${how.padEnd(12)} agent=${kind.padEnd(6)} ${r.title}`);
  }
  console.log(`surfaces=${rows.length} unmatched=${unmatched}`);
})().catch((e) => { console.error(`diag failed: ${(e && e.message) || e}`); process.exit(1); });
