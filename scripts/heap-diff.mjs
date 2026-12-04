#!/usr/bin/env node
// HMX28-02: diff two V8 heap snapshots (the Bridge's SIGUSR2 heap-*.heapsnapshot files; Node and Bun both write
// the V8 JSON format) and print the top 25 groups by retained-size growth and by count growth.
//
//   node scripts/heap-diff.mjs <older.heapsnapshot> <newer.heapsnapshot> [--top N]
//
// Privacy: a group is the constructor / function name for objects, closures and native objects, and only the node
// TYPE for everything whose name is data (strings, regexps, numbers, code, arrays, ...). No string contents print.
//
// Large files: nodes/edges are scanned straight from the bytes into typed arrays (no JSON.parse of the whole file,
// which fails past V8's max string length); only the header and the strings table go through JSON.parse.
// Retained size = dominator-tree retained size (Cooper-Harvey-Kennedy, weak edges ignored, root = node 0). A group's
// retained size counts only its top-most instances (one not dominated by another node of the same group).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const NAMED_TYPES = new Set(['object', 'closure', 'native']);

function scanInts(buf, from, n) {
  // from: index just after '['. Parses n non-negative integers separated by ',' / whitespace.
  const out = new Float64Array(n);
  let i = from, k = 0;
  const len = buf.length;
  while (k < n && i < len) {
    let c = buf[i];
    if (c >= 48 && c <= 57) {
      let v = 0;
      while (c >= 48 && c <= 57) { v = v * 10 + (c - 48); c = buf[++i]; }
      out[k++] = v;
    } else if (c === 93) { break; } else { i++; }
  }
  if (k !== n) throw new Error(`snapshot truncated: expected ${n} ints, read ${k}`);
  return out;
}

export function parseSnapshot(buf) {
  if (typeof buf === 'string') buf = Buffer.from(buf);
  const nodesKey = buf.indexOf('"nodes":');
  if (nodesKey < 0) throw new Error('not a V8 heap snapshot (no "nodes")');
  const head = buf.toString('utf8', 0, nodesKey).trim().replace(/,$/, '') + '}';
  const { snapshot } = JSON.parse(head);
  const meta = snapshot.meta;
  const nf = meta.node_fields.length, ef = meta.edge_fields.length;
  const nodes = scanInts(buf, buf.indexOf('[', nodesKey) + 1, snapshot.node_count * nf);
  const edgesKey = buf.indexOf('"edges":', nodesKey);
  const edges = scanInts(buf, buf.indexOf('[', edgesKey) + 1, snapshot.edge_count * ef);
  const stringsKey = buf.lastIndexOf('"strings":');
  const sStart = buf.indexOf('[', stringsKey);
  const sEnd = buf.lastIndexOf(']');
  const strings = JSON.parse(buf.toString('utf8', sStart, sEnd + 1));
  return { meta, nodeCount: snapshot.node_count, nodes, edges, strings };
}

export function groupStats(snap) {
  const { meta, nodeCount: N, nodes, edges, strings } = snap;
  const nf = meta.node_fields.length, ef = meta.edge_fields.length;
  const fType = meta.node_fields.indexOf('type'), fName = meta.node_fields.indexOf('name');
  const fSelf = meta.node_fields.indexOf('self_size'), fEc = meta.node_fields.indexOf('edge_count');
  const eType = meta.edge_fields.indexOf('type'), eTo = meta.edge_fields.indexOf('to_node');
  const nodeTypes = meta.node_types[fType];
  const weak = meta.edge_types[eType].indexOf('weak');

  // Group per node.
  const groupIds = new Map(); const groupNames = [];
  const group = new Int32Array(N);
  for (let n = 0; n < N; n++) {
    const t = nodeTypes[nodes[n * nf + fType]] || 'unknown';
    const key = NAMED_TYPES.has(t) ? (t === 'closure' ? `${strings[nodes[n * nf + fName]] || '(anonymous)'} (closure)` : (strings[nodes[n * nf + fName]] || `(${t})`)) : `(${t})`;
    let g = groupIds.get(key);
    if (g === undefined) { g = groupNames.length; groupIds.set(key, g); groupNames.push(key); }
    group[n] = g;
  }

  // Edge ranges + successor lists (strong edges only).
  const firstEdge = new Float64Array(N + 1);
  for (let n = 0, e = 0; n < N; n++) { firstEdge[n] = e; e += nodes[n * nf + fEc] * ef; firstEdge[n + 1] = e; }
  const succ = (n, fn) => { for (let e = firstEdge[n]; e < firstEdge[n + 1]; e += ef) if (edges[e + eType] !== weak) fn(edges[e + eTo] / nf); };

  // Iterative DFS postorder from root 0.
  const post = new Int32Array(N).fill(-1); const order = new Int32Array(N); let pc = 0;
  const seen = new Uint8Array(N); const stack = new Int32Array(N); const iter = new Float64Array(N);
  let sp = 0; stack[sp++] = 0; seen[0] = 1; iter[0] = firstEdge[0];
  while (sp) {
    const n = stack[sp - 1]; let pushed = false;
    while (iter[n] < firstEdge[n + 1]) {
      const e = iter[n]; iter[n] += ef;
      if (edges[e + eType] === weak) continue;
      const m = edges[e + eTo] / nf;
      if (!seen[m]) { seen[m] = 1; iter[m] = firstEdge[m]; stack[sp++] = m; pushed = true; break; }
    }
    if (!pushed) { sp--; post[n] = pc; order[pc++] = n; }
  }

  // Predecessors (CSR) of reachable nodes.
  const predCount = new Int32Array(N + 1);
  for (let n = 0; n < N; n++) if (seen[n]) succ(n, (m) => { predCount[m + 1]++; });
  for (let n = 0; n < N; n++) predCount[n + 1] += predCount[n];
  const preds = new Int32Array(predCount[N]); const fill = predCount.slice(0, N);
  for (let n = 0; n < N; n++) if (seen[n]) succ(n, (m) => { preds[fill[m]++] = n; });

  // Dominators (Cooper-Harvey-Kennedy) over postorder numbers.
  const idom = new Int32Array(pc).fill(-1); const root = post[0]; idom[root] = root;
  const intersect = (a, b) => { while (a !== b) { while (a < b) a = idom[a]; while (b < a) b = idom[b]; } return a; };
  for (let changed = true; changed;) {
    changed = false;
    for (let p = pc - 1; p >= 0; p--) {
      if (p === root) continue;
      const n = order[p]; let ni = -1;
      for (let k = predCount[n]; k < predCount[n + 1]; k++) {
        const q = post[preds[k]];
        if (q < 0 || idom[q] === -1) continue;
        ni = ni === -1 ? q : intersect(q, ni);
      }
      if (ni !== -1 && idom[p] !== ni) { idom[p] = ni; changed = true; }
    }
  }

  // Retained sizes (children before parents = increasing postorder).
  const retained = new Float64Array(pc);
  for (let p = 0; p < pc; p++) retained[p] += nodes[order[p] * nf + fSelf];
  for (let p = 0; p < pc; p++) if (p !== root && idom[p] >= 0) retained[idom[p]] += retained[p];

  // Group totals; retained counts top-most instances only (walk the dominator tree with per-group depth).
  const G = groupNames.length;
  const count = new Float64Array(G), self = new Float64Array(G), ret = new Float64Array(G);
  for (let n = 0; n < N; n++) { count[group[n]]++; self[group[n]] += nodes[n * nf + fSelf]; }
  const kidStart = new Int32Array(pc + 1);
  for (let p = 0; p < pc; p++) if (p !== root && idom[p] >= 0) kidStart[idom[p] + 1]++;
  for (let p = 0; p < pc; p++) kidStart[p + 1] += kidStart[p];
  const kids = new Int32Array(kidStart[pc]); const kf = kidStart.slice(0, pc);
  for (let p = 0; p < pc; p++) if (p !== root && idom[p] >= 0) kids[kf[idom[p]]++] = p;
  const active = new Int32Array(G); const dstack = new Int32Array(pc); const dpos = new Int32Array(pc);
  let dsp = 0; dstack[dsp++] = root; dpos[root] = kidStart[root];
  { const g = group[order[root]]; if (active[g]++ === 0) ret[g] += retained[root]; }
  while (dsp) {
    const p = dstack[dsp - 1];
    if (dpos[p] < kidStart[p + 1]) {
      const c = kids[dpos[p]++]; const g = group[order[c]];
      if (active[g]++ === 0) ret[g] += retained[c];
      dpos[c] = kidStart[c]; dstack[dsp++] = c;
    } else { dsp--; active[group[order[p]]]--; }
  }

  const out = new Map();
  for (let g = 0; g < G; g++) out.set(groupNames[g], { count: count[g], self: self[g], retained: ret[g] });
  return { groups: out, totalSelf: self.reduce((a, b) => a + b, 0), reachable: pc, nodes: N };
}

export function diff(a, b) {
  const keys = new Set([...a.groups.keys(), ...b.groups.keys()]);
  const zero = { count: 0, self: 0, retained: 0 };
  const rows = [];
  for (const k of keys) {
    const x = a.groups.get(k) || zero, y = b.groups.get(k) || zero;
    rows.push({ group: k, countA: x.count, countB: y.count, dCount: y.count - x.count, dSelf: y.self - x.self, retA: x.retained, retB: y.retained, dRetained: y.retained - x.retained });
  }
  return rows;
}

const mb = (v) => (v / 1048576).toFixed(2);
const sign = (v, f = String) => (v > 0 ? '+' : '') + f(v);

export function report(rows, top = 25) {
  const lines = [];
  const table = (title, sorted) => {
    lines.push(title);
    lines.push(['group', 'count A', 'count B', 'Δcount', 'Δself MB', 'retained A MB', 'retained B MB', 'Δretained MB'].join('\t'));
    for (const r of sorted.slice(0, top)) lines.push([r.group.slice(0, 80), r.countA, r.countB, sign(r.dCount), sign(r.dSelf, mb), mb(r.retA), mb(r.retB), sign(r.dRetained, mb)].join('\t'));
    lines.push('');
  };
  table(`top ${top} by retained-size growth`, [...rows].sort((p, q) => q.dRetained - p.dRetained));
  table(`top ${top} by count growth`, [...rows].sort((p, q) => q.dCount - p.dCount));
  return lines.join('\n');
}

function main(argv) {
  const args = argv.slice(2); let top = 25;
  const ti = args.indexOf('--top');
  if (ti >= 0) { top = Number(args[ti + 1]) || 25; args.splice(ti, 2); }
  if (args.length !== 2) { console.error('usage: heap-diff.mjs <older.heapsnapshot> <newer.heapsnapshot> [--top N]'); process.exit(2); }
  const [a, b] = args.map((p) => groupStats(parseSnapshot(fs.readFileSync(p))));
  console.log(`A: nodes=${a.nodes} reachable=${a.reachable} self=${mb(a.totalSelf)}MB  B: nodes=${b.nodes} reachable=${b.reachable} self=${mb(b.totalSelf)}MB`);
  console.log(report(diff(a, b), top));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv);
