// Auth gateway in front of a local Ollama server.
//
// Why: Ollama has NO authentication. Never expose port 11434 to the internet.
// This gateway is the only thing the tunnel (ngrok / Tailscale Funnel / Cloudflare) points at.
//
//   Internet -> tunnel -> gateway (127.0.0.1:11435, Bearer token, model allow-list, queue) -> Ollama (127.0.0.1:11434)
//
// No dependencies. Run: node --env-file-if-exists=gateway/.env gateway/server.js

import crypto from 'node:crypto';
import http from 'node:http';

const PORT = Number(process.env.GATEWAY_PORT || 11435);
const HOST = process.env.GATEWAY_HOST || '127.0.0.1';
const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const TOKEN = process.env.GATEWAY_TOKEN || '';
const ALLOWED_MODELS = (process.env.ALLOWED_MODELS || 'qwen2.5:7b-instruct')
  .split(',').map(s => s.trim()).filter(Boolean);
const WARM_MODEL = process.env.WARM_MODEL || ALLOWED_MODELS[0];
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 1); // CPU-only: 1 is fastest per reply
const MAX_QUEUE = Number(process.env.MAX_QUEUE || 20);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 180_000);
const MAX_BODY_BYTES = 256 * 1024;
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 120);

if (TOKEN.length < 32) {
  console.error('GATEWAY_TOKEN must be set and at least 32 characters. Refusing to start.');
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

function authorized(req) {
  const header = req.headers.authorization || '';
  const a = Buffer.from(header);
  const b = Buffer.from(`Bearer ${TOKEN}`);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---- concurrency limiter (FIFO queue) -------------------------------------
let active = 0;
const waiting = [];
function acquire() {
  if (active < MAX_CONCURRENT) { active += 1; return Promise.resolve(); }
  if (waiting.length >= MAX_QUEUE) return Promise.reject(Object.assign(new Error('Queue full'), { status: 503 }));
  return new Promise(resolve => waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next(); else active -= 1;
}

// ---- simple global rate limit ---------------------------------------------
let windowStart = Date.now();
let windowCount = 0;
function rateLimited() {
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; windowCount = 0; }
  windowCount += 1;
  return windowCount > RATE_LIMIT_PER_MIN;
}

async function ollamaReachable() {
  try {
    const r = await fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const path = (req.url || '/').split('?')[0];
  try {
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    if (rateLimited()) return send(res, 429, { error: 'rate limited' });

    if (req.method === 'GET' && path === '/health') {
      return send(res, 200, { ok: true, ollama: await ollamaReachable(), models: ALLOWED_MODELS, active, queued: waiting.length });
    }

    if (req.method !== 'POST' || path !== '/api/chat') return send(res, 404, { error: 'not found' });

    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) {
      return send(res, e.status || 400, { error: e.status ? e.message : 'invalid JSON' });
    }
    if (!ALLOWED_MODELS.includes(body.model)) return send(res, 400, { error: 'model not allowed' });
    if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 40) {
      return send(res, 400, { error: 'invalid messages' });
    }

    // Force safe options regardless of what the caller sent.
    const opts = body.options || {};
    const upstreamBody = {
      model: body.model,
      messages: body.messages.map(m => ({ role: String(m.role), content: String(m.content ?? '') })),
      stream: false,
      keep_alive: -1,
      options: {
        temperature: Math.min(Math.max(Number(opts.temperature ?? 0.3), 0), 1.5),
        num_ctx: Math.min(Number(opts.num_ctx ?? 4096), 8192),
        num_predict: Math.min(Number(opts.num_predict ?? 200), 512),
      },
    };

    try { await acquire(); } catch (e) { return send(res, e.status || 503, { error: e.message }); }
    try {
      const upstream = await fetch(`${OLLAMA_URL}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(text);
      log(`chat ${upstream.status} model=${body.model} ${Date.now() - started}ms queued=${waiting.length}`);
    } finally {
      release();
    }
  } catch (err) {
    log('gateway error:', err?.name === 'TimeoutError' ? 'upstream timeout' : err?.message);
    if (!res.headersSent) send(res, err?.name === 'TimeoutError' ? 504 : 502, { error: 'upstream error' });
    else res.end();
  }
});

server.listen(PORT, HOST, async () => {
  log(`Ollama gateway on http://${HOST}:${PORT} -> ${OLLAMA_URL} | models: ${ALLOWED_MODELS.join(', ')}`);
  // Warm up: load the model into RAM and keep it there (avoids ~8 s cold start on the first DM).
  try {
    const r = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: WARM_MODEL, keep_alive: -1 }),
      signal: AbortSignal.timeout(120_000),
    });
    log(`warm-up ${WARM_MODEL}: HTTP ${r.status}`);
  } catch (e) {
    log(`warm-up failed (is Ollama running?): ${e.message}`);
  }
});
