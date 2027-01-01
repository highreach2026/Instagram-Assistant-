import crypto from 'node:crypto';
import { metric } from '@vercel/functions';
import { getSettings, setSetting } from './db.js';

const IG_BASE = 'https://graph.instagram.com/v21.0';
const FB_BASE = 'https://graph.facebook.com/v21.0';

const isIgLoginToken = tok => /^IG/i.test(String(tok || '').trim());

let cachedPage = { token: '', resolvedAt: 0, pageId: '', pageToken: '' };

async function resolveFbPage(raw) {
  if (cachedPage.token === raw && Date.now() - cachedPage.resolvedAt < 300_000) {
    return cachedPage.pageId ? cachedPage : null;
  }
  try {
    const r = await fetch(
      `${FB_BASE}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}`,
      { headers: { Authorization: `Bearer ${raw}` }, signal: AbortSignal.timeout(8000) },
    );
    if (r.ok) {
      const pages = (await r.json()).data || [];
      const p = pages.find(x => x.instagram_business_account?.id) || pages[0];
      if (p?.id && p?.access_token) {
        cachedPage = { token: raw, resolvedAt: Date.now(), pageId: p.id, pageToken: p.access_token };
        return cachedPage;
      }
    }
  } catch {}
  cachedPage = { token: raw, resolvedAt: Date.now(), pageId: '', pageToken: '' };
  return null;
}

// Build ordered candidate endpoints to try for sending an IG message.
async function buildSendTargets(raw, hintIds = []) {
  if (isIgLoginToken(raw)) {
    return [{ endpoint: `${IG_BASE}/me/messages`, token: raw }];
  }

  const targets = [];
  const seen = new Set();
  const addId = id => {
    const clean = String(id || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      targets.push({ endpoint: `${FB_BASE}/${clean}/messages`, token: raw, igId: clean });
    }
  };

  for (const h of hintIds) addId(h);
  addId(process.env.IG_ACCOUNT_ID);
  try {
    const s = await getSettings();
    addId(s.ig_account_id);
  } catch {}

  const page = await resolveFbPage(raw);
  if (page) targets.push({ endpoint: `${FB_BASE}/${page.pageId}/messages`, token: page.pageToken });

  targets.push({ endpoint: `${FB_BASE}/me/messages`, token: raw });
  return targets;
}

async function call(recipient, text, type, hintIds = []) {
  const startedAt = performance.now();
  let outcome = 'error';
  const raw = (process.env.IG_TOKEN || '').trim();
  if (!raw) {
    console.error('IG_TOKEN is not set');
    metric('instagram.send', 1, { type, outcome });
    return false;
  }
  try {
    const targets = await buildSendTargets(raw, hintIds);
    let lastStatus = 0;
    let lastBody = '';
    for (const target of targets) {
      const r = await fetch(target.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${target.token}`,
        },
        body: JSON.stringify({ recipient, message: { text: text.slice(0, 1000) } }),
      });
      if (r.ok) {
        outcome = 'success';
        if (target.igId) setSetting('ig_account_id', target.igId).catch(() => {});
        return true;
      }
      lastStatus = r.status;
      lastBody = await r.text();
    }
    console.error('IG send failed:', lastStatus, lastBody);
    return false;
  } catch (err) {
    console.error('IG send error:', err);
    return false;
  } finally {
    metric('instagram.send', 1, { type, outcome });
    metric('instagram.duration_ms', performance.now() - startedAt, { type });
  }
}

export const sendDM = (userId, text, hintIds = []) => call({ id: userId }, text, 'dm', hintIds);
// ManyChat-style comment-to-DM: one private reply per comment
export const privateReply = (commentId, text, hintIds = []) => call({ comment_id: commentId }, text, 'private_reply', hintIds);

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

  // Check Unified Instagram Login (known ig_account_id from webhook or env)
  try {
    const s = await getSettings().catch(() => ({}));
    const igId = (process.env.IG_ACCOUNT_ID || s.ig_account_id || '').trim();
    if (igId) {
      const r = await fetch(`${FB_BASE}/${igId}?fields=id,username,name`, {
        headers: { Authorization: `Bearer ${raw}` },
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const j = await r.json();
        return { connected: true, mode: 'unified_instagram_login', username: j.username || j.name || igId, id: j.id || igId };
      }
      return { connected: true, mode: 'unified_instagram_login', username: igId, id: igId };
    }

    const page = await resolveFbPage(raw);
    if (page) {
      return { connected: true, mode: 'facebook_page', username: page.pageId, id: page.pageId };
    }

    return {
      connected: true,
      mode: 'unified_instagram_login',
      username: 'Waiting for first DM to lock Account ID',
      id: 'auto',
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
    return true;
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
    console.error('Webhook signature mismatch: check IG_APP_SECRET.');
  }
  return matched;
}
