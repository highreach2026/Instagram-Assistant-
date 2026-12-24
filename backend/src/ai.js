import { metric } from '@vercel/functions';
import { getSettings } from './db.js';

// Returns reply text, or null when the model cannot answer from the knowledge base.
export async function answer(history, docs) {
  const startedAt = performance.now();
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set');
    metric('ai.completion', 1, { outcome: 'error' });
    return null;
  }

  const company = (await getSettings()).company || 'our company';
  const system = `You are the Instagram DM assistant for ${company}. Answer using ONLY the context below.
Keep replies friendly and under 3 short sentences. Never invent prices, dates or policies.
If the context does not contain the answer, or the person is upset or asks for a human, reply with exactly: HANDOFF

Context:
${docs.map(d => `# ${d.title}\n${d.body}`).join('\n\n') || '(empty)'}`;

  let outcome = 'error';
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: process.env.MODEL || 'claude-sonnet-5-5',
        max_tokens: 400,
        system,
        messages: history.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text })),
      }),
    });
    if (!res.ok) {
      console.error('Claude error:', res.status, await res.text());
      return null;
    }
    const text = (await res.json()).content?.[0]?.text?.trim();
    if (!text || text.includes('HANDOFF')) {
      outcome = 'handoff';
      return null;
    }
    outcome = 'answer';
    return text;
  } catch (err) {
    console.error('Claude fetch error:', err);
    return null;
  } finally {
    metric('ai.completion', 1, { outcome });
    metric('ai.duration_ms', performance.now() - startedAt, { outcome });
  }
}
