import crypto from 'node:crypto';
import { metric } from '@vercel/functions';

const BASE = 'https://graph.instagram.com/v21.0';

async function call(recipient, text, type) {
  const startedAt = performance.now();
  let outcome = 'error';
  if (!process.env.IG_TOKEN) {
    console.error('IG_TOKEN is not set');
    metric('instagram.send', 1, { type, outcome });
    return false;
  }
  try {
    const r = await fetch(`${BASE}/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.IG_TOKEN}`,
      },
      body: JSON.stringify({ recipient, message: { text: text.slice(0, 1000) } }),
    });
    if (!r.ok) {
      console.error('IG send failed:', r.status, await r.text());
      return false;
    }
    outcome = 'success';
    return true;
  } catch (err) {
    console.error('IG send error:', err);
    return false;
  } finally {
    metric('instagram.send', 1, { type, outcome });
    metric('instagram.duration_ms', performance.now() - startedAt, { type });
  }
}

export const sendDM = (userId, text) => call({ id: userId }, text, 'dm');
// ManyChat-style comment-to-DM: one private reply per comment
export const privateReply = (commentId, text) => call({ comment_id: commentId }, text, 'private_reply');

export function validSignature(rawBody, header) {
  const secret = process.env.IG_APP_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
      console.error('IG_APP_SECRET is required in production; rejecting unsigned webhook.');
      return false;
    }
    return true; // local dev only
  }
  if (!rawBody || !header) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return header.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}
