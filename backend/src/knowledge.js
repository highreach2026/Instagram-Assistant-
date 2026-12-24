import { query } from './db.js';
const tokens = s => s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];

// Keyword-overlap retrieval. Swap for Lakebase Search / embeddings once the KB grows past ~200 entries.
export async function search(queryText, k = 4) {
  const q = new Set(tokens(queryText));
  const { rows } = await query('select id, title, body from knowledge');
  const scored = rows
    .map(r => ({ r, s: tokens(`${r.title} ${r.body}`).filter(t => q.has(t)).length }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map(x => x.r);
  return scored.length ? scored : rows.slice(0, 3);
}
