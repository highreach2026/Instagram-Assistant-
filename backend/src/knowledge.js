import db from './db.js';
const tokens = s => s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];

// Keyword-overlap retrieval. Swap for embeddings (pgvector) once the KB grows past ~200 entries.
export function search(query, k = 4) {
  const q = new Set(tokens(query));
  const rows = db.prepare('select * from knowledge').all();
  const scored = rows
    .map(r => ({ r, s: tokens(r.title + ' ' + r.body).filter(t => q.has(t)).length }))
    .filter(x => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map(x => x.r);
  return scored.length ? scored : rows.slice(0, 3);
}
