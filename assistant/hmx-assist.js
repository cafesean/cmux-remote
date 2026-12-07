#!/usr/bin/env node
'use strict';
// p54 V-4: hmx-assist, the Assistant's only MCP server (stdio, JSON-RPC 2.0, one message per line).
// READ tools only (Build A): sessions, thread, ready. No send / choose / propose tool exists here.
// Reads go to this Mac's Bridge API with the read key from the 0600 file HMX_ASSIST_KEY_FILE, over
// HMX_API_URL (loopback TCP) or HMX_API_SOCKET (SERVER_SOCKET install). At startup it sends the
// ready handshake and then heartbeats every LIMITS.assistant.heartbeatMs; it dies with its Claude process.
const fs = require('fs');
const http = require('http');
const { LIMITS: ALL } = require('../config/limits');

const LIMITS = ALL.assistant;
const TOOLS = [
  { name: 'sessions', description: 'List every session on every paired Mac: id, title, Mac, status, and whether it needs the person.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'thread', description: `Read one page of a session's messages, newest first page (up to ${LIMITS.threadPageSize} per page). To read further back, call again with before = the cursor the last page returned; a null cursor means the start of the thread.`,
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: LIMITS.threadPageSize }, before: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'ready', description: 'Report whether this Assistant is connected to HyprMux.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

function readKey(env) {
  const f = env.HMX_ASSIST_KEY_FILE;
  if (!f) throw new Error('no_key_file');
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// One API call. Settles its own timeout (Bun: http.request's signal does not reject before headers).
function apiCall(env, method, pathAndQuery, body) {
  return new Promise((resolve) => {
    let k;
    try { k = readKey(env); } catch (e) { return resolve({ status: 0, body: { error: 'no_key' } }); }
    const headers = { authorization: `Bearer ${k.key}` };
    let payload = null;
    if (body !== undefined) { payload = Buffer.from(JSON.stringify(body)); headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
    const opts = { method, path: pathAndQuery, headers };
    if (env.HMX_API_SOCKET) opts.socketPath = env.HMX_API_SOCKET;
    else {
      const u = new URL(env.HMX_API_URL || 'http://127.0.0.1');
      opts.hostname = u.hostname; opts.port = u.port; opts.path = (u.pathname.replace(/\/$/, '')) + pathAndQuery;
    }
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { parsed = null; }
        finish({ status: res.statusCode, body: parsed });
      });
      res.on('error', () => finish({ status: 0, body: { error: 'read_failed' } }));
    });
    const timer = setTimeout(() => { req.destroy(); finish({ status: 0, body: { error: 'timeout' } }); }, LIMITS.apiTimeoutMs);
    req.on('error', () => finish({ status: 0, body: { error: 'unreachable' } }));
    if (payload) req.write(payload);
    req.end();
  });
}

function handshake(env) {
  let k;
  try { k = readKey(env); } catch (_) { return Promise.resolve({ status: 0, body: { error: 'no_key' } }); }
  return apiCall(env, 'POST', '/api/assistant/ready', { epoch: k.epoch, keyId: k.keyId });
}

async function callTool(env, name, args) {
  const a = args || {};
  if (name === 'sessions') return apiCall(env, 'GET', '/api/sessions');
  if (name === 'thread') {
    if (typeof a.id !== 'string' || !a.id) return { status: 400, body: { error: 'bad_id' } };
    const limit = Math.max(1, Math.min(LIMITS.threadPageSize, Number.isInteger(a.limit) ? a.limit : LIMITS.threadPageSize));
    const q = new URLSearchParams({ limit: String(limit) });
    if (typeof a.before === 'string' && a.before) q.set('before', a.before);   // page back: every message stays reachable
    return apiCall(env, 'GET', `/api/sessions/${encodeURIComponent(a.id)}/thread?${q.toString()}`);
  }
  if (name === 'ready') return handshake(env);
  return null;
}

function createServer(env, write) {
  return async function onMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0') return;
    const reply = (result) => msg.id != null && write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => msg.id != null && write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (msg.method === 'initialize') {
      return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'hmx-assist', version: '1.0.0' } });
    }
    if (msg.method === 'tools/list') return reply({ tools: TOOLS });
    if (msg.method === 'tools/call') {
      const p = msg.params || {};
      const r = await callTool(env, p.name, p.arguments);
      if (!r) return fail(-32602, `unknown tool ${p.name}`);
      const ok = r.status >= 200 && r.status < 300;
      return reply({ content: [{ type: 'text', text: JSON.stringify(ok ? r.body : { error: (r.body && r.body.error) || `http_${r.status}` }) }], isError: !ok });
    }
    if (msg.method === 'ping') return reply({});
    if (msg.id != null && !String(msg.method || '').startsWith('notifications/')) return fail(-32601, 'method not found');
  };
}

function main() {
  const env = process.env;
  const write = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const onMessage = createServer(env, write);
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch (_) { continue; }
      onMessage(msg);
    }
  });
  process.stdin.on('end', () => process.exit(0));   // dies with its Claude process
  if (env.HMX_ASSIST_PROBE === '1') return;   // the start-time config probe: no handshake, never counted as ready
  handshake(env);
  setInterval(() => handshake(env), LIMITS.heartbeatMs).unref();
}

if (require.main === module) main();
module.exports = { TOOLS, createServer, callTool, apiCall, handshake };
