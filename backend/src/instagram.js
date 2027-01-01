import crypto from 'node:crypto';
import { metric } from '@vercel/functions';

const IG_BASE = 'https://graph.instagram.com/v21.0';
const FB_BASE = 'https://graph.facebook.com/v21.0';

const isIgLoginToken = tok => /^IG/i.test(String(tok || '').trim());

// Cache resolved FB Page token + ID briefly so we don't look up /me/accounts on every DM
let cachedSender = { token: '', resolvedAt: 0, base: '', endpoint: '', tokenToUse: '' };

async function resolveSender() {
  const raw = (process.env.IG_TOKEN || '').trim();
  if (!raw) return null;

  if (cachedSender.token === raw && Date.now() - cachedSender.resolvedAt < 300_000 && cachedSender.endpoint) {
    return cachedSender;
  }

  if (isIgLoginToken(raw)) {
    cachedSender = { token: raw, resolvedAt: Date.now(), base: IG_BASE, endpoint: `${IG_BASE}/me/messages`, tokenToUse: raw };
    return cachedSender;
  }

  // EAA... token (Facebook Page token or User/System User token with pages_show_list + pages_messaging)
  try {
    const pagesRes = await fetch(
      `${FB_BASE}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}`,
      { headers: { Authorization: `Bearer ${raw}` }, signal: AbortSignal.timeout(8000) },
    );
    if (pagesRes.ok) {
      const pages = (await pagesRes.json()).data || [];
      const withIg = pages.find(p => p.instagram_business_account?.id) || pages[0];
      if (withIg?.id && withIg?.access_token) {
        cachedSender = {
          token: raw,
          resolvedAt: Date.now(),
          base: FB_BASE,
          endpoint: `${FB_BASE}/${withIg.id}/messages`,
          tokenToUse: withIg.access_token,
        };
        return cachedSender;
      }
    }
  } catch {}

  // Fallback: raw is already a Page access token
  cachedSender = { token: raw, resolvedAt: Date.now(), base: FB_BASE, endpoint: `${FB_BASE}/me/messages`, tokenToUse: raw };
  return cachedSender;
}

async function call(recipient, text, type) {
  const startedAt = performance.now();
  let outcome = 'error';
  const sender = await resolveSender();
  if (!sender) {
    console.error('IG_TOKEN is not set');
    metric('instagram.send', 1, { type, outcome });
    return false;
  }
  try {
    const r = await fetch(sender.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sender.tokenToUse}`,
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

// Inspects IG_TOKEN against Meta Graph API and subscribes the account/page to webhooks if needed.
export async function igStatus() {
  const raw = (process.env.IG_TOKEN || '').trim();
  if (!raw) return { connected: false, detail: 'IG_TOKEN is not set' };

  if (isIgLoginToken(raw)) {
    try {
      const r = await fetch(`${IG_BASE}/me?fields=id,user_id,username,name`, {
        headers: { Authorization: `Bearer ${raw}` },
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json();
      if (!r.ok) return { connected: false, mode: 'instagram_login', detail: j.error?.message || `HTTP ${r.status}` };
      // Ensure this IG account is subscribed to messages & comments webhooks
      await fetch(`${IG_BASE}/me/subscribed_apps?subscribed_fields=messages,comments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${raw}` },
        signal: AbortSignal.timeout(8000),
      }).catch(() => {});
      return { connected: true, mode: 'instagram_login', username: j.username || j.name || j.id, id: j.user_id || j.id };
    } catch (e) {
      return { connected: false, mode: 'instagram_login', detail: e.message };
    }
  }

  // EAA... Facebook token
  try {
    const pagesRes = await fetch(
      `${FB_BASE}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}`,
      { headers: { Authorization: `Bearer ${raw}` }, signal: AbortSignal.timeout(8000) },
    );
    const pagesJson = await pagesRes.json();
    if (pagesRes.ok && Array.isArray(pagesJson.data) && pagesJson.data.length > 0) {
      const page = pagesJson.data.find(p => p.instagram_business_account?.id) || pagesJson.data[0];
      if (page.access_token) {
        await fetch(`${FB_BASE}/${page.id}/subscribed_apps?subscribed_fields=messages,feed`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${page.access_token}` },
          signal: AbortSignal.timeout(8000),
        }).catch(() => {});
      }
      if (!page.instagram_business_account?.id) {
        return { connected: false, mode: 'facebook_login', detail: `Page "${page.name}" has no linked Instagram Professional account` };
      }
      return {
        connected: true,
        mode: 'facebook_login',
        username: page.instagram_business_account.username || page.name,
        id: page.instagram_business_account.id,
      };
    }

    // Check if raw is already a Page token directly
    const meRes = await fetch(`${FB_BASE}/me?fields=id,name,instagram_business_account{id,username}`, {
      headers: { Authorization: `Bearer ${raw}` },
      signal: AbortSignal.timeout(8000),
    });
    const meJson = await meRes.json();
    if (meRes.ok && meJson.instagram_business_account?.id) {
      await fetch(`${FB_BASE}/${meJson.id}/subscribed_apps?subscribed_fields=messages,feed`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${raw}` },
        signal: AbortSignal.timeout(8000),
      }).catch(() => {});
      return {
        connected: true,
        mode: 'facebook_page_token',
        username: meJson.instagram_business_account.username || meJson.name,
        id: meJson.instagram_business_account.id,
      };
    }

    return {
      connected: false,
      mode: 'facebook_login',
      detail: 'Token has no linked Instagram account/Page. Generate an IGAA... token under Instagram -> API setup with Instagram login (or assign a Page + pages_messaging/pages_show_list).',
    };
  } catch (e) {
    return { connected: false, mode: 'facebook_login', detail: e.message };
  }
}

export function validSignature(rawBody, header) {
  const secrets = (process.env.IG_APP_SECRET || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (secrets.length === 0) {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
      console.error('IG_APP_SECRET is required in production; rejecting unsigned webhook.');
      return false;
    }
    return true; // local dev only
  }
  if (!rawBody || !header) {
    console.error('Webhook missing rawBody or x-hub-signature-256 header.');
    return false;
  }
  const matched = secrets.some(secret => {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    return header.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
  });
  if (!matched) {
    console.error('Webhook signature mismatch: check IG_APP_SECRET (if using Instagram Login, comma-append the Instagram App Secret too).');
  }
  return matched;
}
