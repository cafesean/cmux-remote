'use strict';
// p19 — the server's way to reach a bridge over a UNIX socket (specs.md D2, §6). Built-ins only.
//
// Node's global fetch cannot dial a UNIX socket without the undici package, and cmux-remote has no
// dependencies. So a `unix:` machine goes through http.request({ socketPath }) instead, and this file
// hands back the slice of fetch's Response the relays in server.js actually use — status, ok,
// headers.get(), body (a web ReadableStream: getReader() and Readable.fromWeb both work), json(),
// text() — so not one relay handler changes.
//
//   agent: false   one connection per request: a restarted bridge never leaves a pooled dead socket
//                  behind. UNIX connects are cheap, and the long-lived calls are SSE streams anyway.
//   abort          before the headers: the promise rejects (like fetch). After them: the body stream
//                  errors, so a pending reader.read() rejects — the path the SSE relays already catch.
//                  HMX k29: handled here, not left to http.request's own `signal`: under Bun an abort before
//                  the headers never rejected, so a read of a bridge that did not answer stayed pending forever.
const http = require('http');
const https = require('https');
const { Readable } = require('stream');
const { SocketConfigError, validateSocketPath } = require('./unix-listen');

// null when url is not a unix: URL; the socket path when it is valid; throws SocketConfigError otherwise.
// `unix://host/x` normalises to a `//` path and is refused, like any relative or over-long path.
function parseUnixBaseUrl(url) {
  const m = /^unix:([\s\S]*)$/i.exec(String(url == null ? '' : url));
  if (!m) return null;
  const v = validateSocketPath(m[1]);
  if (!v.ok) throw new SocketConfigError(v.code, v.detail);
  return m[1];
}

function abortError() {
  return new DOMException('This operation was aborted', 'AbortError');
}

async function readAll(stream) {
  const reader = stream.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function responseLike(res) {
  const status = res.statusCode;
  const body = Readable.toWeb(res);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        const v = res.headers[String(name).toLowerCase()];
        if (v == null) return null;
        return Array.isArray(v) ? v.join(', ') : String(v);
      },
    },
    body,
    async text() { return (await readAll(body)).toString('utf8'); },
    async json() { return JSON.parse((await readAll(body)).toString('utf8')); },
  };
}

// HMX k29: settle on abort ourselves (Bun's http.request ignores `signal` before the response headers).
// Before the response: reject with AbortError and destroy the request. After it: destroy the response, so
// a pending body read errors. Listener removed once the request settles both ways.
function onAbort(signal, req, reject) {
  if (!signal) return () => {};
  let res = null;
  const fire = () => {
    const e = abortError();
    // HMX28-03: after the headers destroy the request too. Under Bun res.destroy() alone left the unix socket
    // open, so the bridge never saw its client leave and held the stream (inflightOld grew by 60 s a minute).
    if (res) { res.destroy(e); req.destroy(e); } else { reject(e); req.destroy(e); }
  };
  signal.addEventListener('abort', fire, { once: true });
  return (r) => { if (r) { res = r; r.once('close', () => signal.removeEventListener('abort', fire)); } else signal.removeEventListener('abort', fire); };
}

// Promise<ResponseLike>. Rejects (like fetch) on connect errors and on abort before the headers.
// init: { method, headers, body (string | Buffer), signal } — any other key (the server passes
// `timeout`) is ignored, as fetch ignores it.
function unixFetch(socketPath, pathAndQuery, init = {}) {
  const signal = init.signal;
  if (signal && signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    // Header values are stringified the way fetch's Headers does it, so an unset secret in a machine
    // entry travels as it would over http(s) instead of throwing here.
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) {
      if (k.toLowerCase() !== 'content-length') headers[k] = String(v);
    }
    let payload = null;
    if (init.body != null) {
      payload = Buffer.isBuffer(init.body) ? init.body
        : init.body instanceof Uint8Array ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
        : Buffer.from(String(init.body), 'utf8');
      headers['content-length'] = String(payload.length);
    }
    const req = http.request({
      socketPath, path: pathAndQuery, method: init.method || 'GET', headers, signal, agent: false,
    });
    const track = onAbort(signal, req, reject);
    req.once('response', (res) => { track(res); resolve(responseLike(res)); });
    req.on('error', (e) => { track(null); reject(e && e.name === 'AbortError' ? abortError() : e); });
    req.end(payload || undefined);
  });
}

// GET-style request whose answer stays a node IncomingMessage, so a caller pipes it with backpressure.
// where: { socketPath } or { url } (http: or https:). init: { method, headers, signal }. Rejects like fetch.
function streamRequest(where, pathAndQuery, init = {}) {
  const signal = init.signal;
  if (signal && signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k] = String(v);
    let opts, mod = http;
    if (where.socketPath) opts = { socketPath: where.socketPath, path: pathAndQuery };
    else {
      const u = new URL(where.url);
      if (u.protocol === 'https:') mod = https;
      opts = { protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: u.pathname + u.search };
    }
    const req = mod.request({ ...opts, method: init.method || 'GET', headers, signal, agent: false });
    const track = onAbort(signal, req, reject);
    req.once('response', (res) => { track(res); resolve(res); });
    req.on('error', (e) => { track(null); reject(e && e.name === 'AbortError' ? abortError() : e); });
    req.end();
  });
}

module.exports = { parseUnixBaseUrl, unixFetch, streamRequest };
