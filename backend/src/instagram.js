import crypto from 'node:crypto';
const BASE = 'https://graph.instagram.com/v21.0';

async function call(recipient, text) {
  const r = await fetch(`${BASE}/me/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.IG_TOKEN}` },
    body: JSON.stringify({ recipient, message: { text: text.slice(0, 1000) } }),
  });
  if (!r.ok) console.error('IG send failed:', r.status, await r.text());
  return r.ok;
}
export const sendDM = (userId, text) => call({ id: userId }, text);
// ManyChat-style comment-to-DM: one private reply per comment
export const privateReply = (commentId, text) => call({ comment_id: commentId }, text);

export function validSignature(rawBody, header) {
  if (!process.env.IG_APP_SECRET) return true; // dev only; always set in production
  const expected = 'sha256=' + crypto.createHmac('sha256', process.env.IG_APP_SECRET).update(rawBody).digest('hex');
  return !!header && header.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}
