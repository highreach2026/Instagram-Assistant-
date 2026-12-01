import { getSettings } from './db.js';

// Returns reply text, or null when the model cannot answer from the knowledge base.
export async function answer(history, docs) {
  const company = getSettings().company || 'our company';
  const system = `You are the Instagram DM assistant for ${company}. Answer using ONLY the context below.
Keep replies friendly and under 3 short sentences. Never invent prices, dates or policies.
If the context does not contain the answer, or the person is upset or asks for a human, reply with exactly: HANDOFF

Context:
${docs.map(d => `# ${d.title}\n${d.body}`).join('\n\n') || '(empty)'}`;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.MODEL || 'claude-sonnet-5-5', max_tokens: 400, system,
      messages: history.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text })),
    }),
  });
  if (!res.ok) { console.error('Claude error:', res.status, await res.text()); return null; }
  const text = (await res.json()).content?.[0]?.text?.trim();
  return !text || text.includes('HANDOFF') ? null : text;
}
