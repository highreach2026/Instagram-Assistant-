import { metric } from '@vercel/functions';
import { getSettings } from './db.js';
import { chat } from './llm.js';

export function buildSystemPrompt(company, docs) {
  const context = docs.map(d => `### ${d.title}\n${d.body}`).join('\n\n') || '(empty)';
  return `You are the Instagram DM assistant for ${company}.

RULES:
1. Answer ONLY with facts from the CONTEXT below. Never invent prices, dates, discounts, phone numbers or policies.
2. Keep the reply friendly, in plain text, under 3 short sentences. No markdown, no lists.
3. If the CONTEXT does not contain the answer, or the customer is angry, complaining, or asks for a human, reply with exactly the single word: HANDOFF
4. Reply in the same language the customer used.

CONTEXT:
${context}`;
}

// Returns reply text, or null when the model cannot answer from the knowledge base (caller hands off to a human).
export async function answer(history, docs) {
  const startedAt = performance.now();
  let outcome = 'error';
  let provider = 'none';
  try {
    const company = (await getSettings()).company || 'our company';
    const out = await chat({ system: buildSystemPrompt(company, docs), messages: history });
    provider = out.provider;
    const text = out.text;
    if (!text || /\bHANDOFF\b/i.test(text)) {
      outcome = 'handoff';
      return null;
    }
    outcome = 'answer';
    return text.slice(0, 900);
  } catch (err) {
    console.error('AI answer failed, handing off to a human:', err?.message || err);
    return null;
  } finally {
    metric('ai.completion', 1, { outcome, provider });
    metric('ai.duration_ms', performance.now() - startedAt, { outcome, provider });
  }
}
