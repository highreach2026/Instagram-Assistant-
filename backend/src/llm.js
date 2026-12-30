import { metric } from '@vercel/functions';

// LLM provider layer.
//   LLM_PROVIDER=ollama     -> local model via OLLAMA_BASE_URL (Ollama directly, or the auth gateway in /gateway)
//   LLM_PROVIDER=anthropic  -> Claude via ANTHROPIC_API_KEY
//   LLM_FALLBACK=anthropic  -> optional second provider when the first one fails (default: none = hand off to a human)

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);

export function llmConfig() {
  return {
    provider: (process.env.LLM_PROVIDER || (process.env.OLLAMA_BASE_URL ? 'ollama' : 'anthropic')).toLowerCase(),
    fallback: (process.env.LLM_FALLBACK || 'none').toLowerCase(),
    timeoutMs: num(process.env.LLM_TIMEOUT_MS, 120_000),
    ollama: {
      baseUrl: (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
      model: process.env.OLLAMA_MODEL || 'qwen2.5:7b-instruct',
      apiKey: process.env.OLLAMA_API_KEY || '',
      numCtx: num(process.env.OLLAMA_NUM_CTX, 4096),
      numPredict: num(process.env.OLLAMA_NUM_PREDICT, 200),
      temperature: num(process.env.OLLAMA_TEMPERATURE, 0.3),
      keepAlive: process.env.OLLAMA_KEEP_ALIVE || '-1',
    },
    anthropic: {
      apiKey: process.env.ANTHROPIC_API_KEY || '',
      model: process.env.MODEL || 'claude-sonnet-5-5',
    },
  };
}

// Reasoning models (e.g. qwen3, deepseek-r1) emit <think>...</think>; never send that to a customer.
const clean = text => String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

const toChatRole = role => (role === 'user' ? 'user' : 'assistant');

async function callOllama(cfg, { system, messages }) {
  const { baseUrl, model, apiKey, numCtx, numPredict, temperature, keepAlive } = cfg.ollama;
  const headers = { 'content-type': 'application/json', 'ngrok-skip-browser-warning': '1' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      stream: false,
      keep_alive: /^-?\d+$/.test(keepAlive) ? Number(keepAlive) : keepAlive,
      options: { temperature, num_ctx: numCtx, num_predict: numPredict },
      messages: [
        { role: 'system', content: system },
        ...messages.map(m => ({ role: toChatRole(m.role), content: m.text })),
      ],
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return { text: clean(data.message?.content), model };
}

async function callAnthropic(cfg, { system, messages }) {
  const { apiKey, model } = cfg.anthropic;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model,
      max_tokens: 400,
      system,
      messages: messages.map(m => ({ role: toChatRole(m.role), content: m.text })),
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`Claude HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return { text: clean(data.content?.[0]?.text), model };
}

const providers = { ollama: callOllama, anthropic: callAnthropic };

// Returns { text, provider, model }. Throws only if every configured provider fails.
export async function chat(input) {
  const cfg = llmConfig();
  const order = [cfg.provider];
  if (cfg.fallback !== 'none' && cfg.fallback !== cfg.provider) order.push(cfg.fallback);

  let lastErr;
  for (const name of order) {
    const call = providers[name];
    if (!call) { lastErr = new Error(`Unknown LLM provider: ${name}`); continue; }
    const startedAt = performance.now();
    try {
      const out = await call(cfg, input);
      metric('llm.request', 1, { provider: name, outcome: 'success' });
      metric('llm.duration_ms', performance.now() - startedAt, { provider: name });
      return { ...out, provider: name };
    } catch (err) {
      lastErr = err;
      const outcome = err?.name === 'TimeoutError' ? 'timeout' : 'error';
      metric('llm.request', 1, { provider: name, outcome });
      console.error(`LLM provider "${name}" failed (${outcome}):`, err?.message || err);
    }
  }
  throw lastErr || new Error('No LLM provider available');
}

// Lightweight reachability check for /health (does not run the model).
export async function llmStatus() {
  const cfg = llmConfig();
  if (cfg.provider !== 'ollama') return { provider: cfg.provider, model: cfg.anthropic.model, reachable: Boolean(cfg.anthropic.apiKey) };
  const headers = { 'ngrok-skip-browser-warning': '1' };
  if (cfg.ollama.apiKey) headers.authorization = `Bearer ${cfg.ollama.apiKey}`;
  try {
    const res = await fetch(`${cfg.ollama.baseUrl}/health`, { headers, signal: AbortSignal.timeout(5000) });
    // Ollama itself has no /health (returns 404 but is reachable); the gateway returns JSON.
    return { provider: 'ollama', model: cfg.ollama.model, reachable: res.ok || res.status === 404 };
  } catch {
    return { provider: 'ollama', model: cfg.ollama.model, reachable: false };
  }
}
