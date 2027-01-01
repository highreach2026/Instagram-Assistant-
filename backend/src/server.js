import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitUntil, metric } from '@vercel/functions';
import { query, getSettings, setSetting, closePool } from './db.js';
import { validSignature, sendDM, igStatus } from './instagram.js';
import { onDM, onComment, save } from './flow.js';
import { llmStatus } from './llm.js';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb', verify: (req, _res, buf) => { req.raw = buf; } }));

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function validAdminToken(header) {
  const token = process.env.ADMIN_TOKEN;
  if (!token || !header) return false;
  const expected = `Bearer ${token}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get('/health', (_req, res) => res.json({ ok: true }));

// ---- Meta webhook -------------------------------------------------------
app.get('/webhook', (req, res) => {
  const verifyToken = process.env.IG_VERIFY_TOKEN;
  const ok = Boolean(verifyToken) &&
    req.query['hub.mode'] === 'subscribe' &&
    req.query['hub.verify_token'] === verifyToken;
  ok ? res.status(200).type('text/plain').send(String(req.query['hub.challenge'] || '')) : res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  if (!validSignature(req.raw, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  const tasks = [];
  let dmCount = 0;
  let commentCount = 0;
  const entries = Array.isArray(req.body?.entry)
    ? req.body.entry
    : req.body?.field ? [{ changes: [{ field: req.body.field, value: req.body.value }] }] : [];
  for (const entry of entries) {
    const entryIgId = entry.id ? String(entry.id) : '';
    if (entryIgId) tasks.push(setSetting('ig_account_id', entryIgId).catch(() => {}));
    for (const m of entry.messaging || []) {
      if (m.message?.text && !m.message.is_echo && m.sender?.id) {
        dmCount += 1;
        const hints = [entryIgId, m.recipient?.id].filter(Boolean).map(String);
        tasks.push(onDM(String(m.sender.id), String(m.message.text), hints).catch(console.error));
      }
    }
    for (const c of entry.changes || []) {
      if (c.field === 'comments' && c.value?.id && c.value?.text) {
        commentCount += 1;
        tasks.push(onComment(String(c.value.id), String(c.value.text), [entryIgId].filter(Boolean)).catch(console.error));
      } else if (c.field === 'messages' && c.value?.message?.text && !c.value?.message?.is_echo && c.value?.sender?.id) {
        dmCount += 1;
        const hints = [entryIgId, c.value?.recipient?.id].filter(Boolean).map(String);
        tasks.push(onDM(String(c.value.sender.id), String(c.value.message.text), hints).catch(console.error));
      }
    }
  }
  if (dmCount > 0) metric('webhook.events', dmCount, { type: 'dm' });
  if (commentCount > 0) metric('webhook.events', commentCount, { type: 'comment' });
  if (tasks.length > 0) waitUntil(Promise.allSettled(tasks));
  res.sendStatus(200); // acknowledge fast; waitUntil keeps Vercel Function alive for background tasks
});

// ---- Dashboard API ------------------------------------------------------
const api = express.Router();
api.use(rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again shortly.' },
}));
api.use((req, res, next) => {
  if (!process.env.ADMIN_TOKEN) return res.status(503).json({ error: 'ADMIN_TOKEN is not configured' });
  return validAdminToken(req.get('authorization')) ? next() : res.status(401).json({ error: 'Invalid admin token' });
});

api.get('/contacts', wrap(async (_q, res) => {
  const { rows } = await query(
    `select c.id, c.mode, c.last_at, m.text as last_text
     from contacts c
     left join lateral (
       select text from messages where contact_id = c.id order by id desc limit 1
     ) m on true
     order by c.last_at desc nulls last
     limit 100`,
  );
  res.json(rows);
}));

api.get('/messages/:id', wrap(async (q, res) => {
  const { rows } = await query(
    'select id, contact_id, role, text, at from messages where contact_id = $1 order by id',
    [q.params.id],
  );
  res.json(rows);
}));

api.post('/reply/:id', wrap(async (q, res) => { // agent reply pauses the bot for this contact
  const text = String(q.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Reply text is required' });
  if (!(await sendDM(q.params.id, text))) {
    return res.status(502).json({ error: 'Instagram rejected the message (24-hour window?)' });
  }
  await save(q.params.id, 'agent', text);
  await query("update contacts set mode = 'human' where id = $1", [q.params.id]);
  res.json({ ok: true });
}));

api.post('/mode/:id', wrap(async (q, res) => {
  const mode = q.body?.mode === 'bot' ? 'bot' : 'human';
  await query('update contacts set mode = $1 where id = $2', [mode, q.params.id]);
  res.json({ ok: true });
}));

const tables = { knowledge: ['title', 'body'], rules: ['keyword', 'reply'] };
for (const [t, cols] of Object.entries(tables)) { // table names come from this fixed map only
  api.get(`/${t}`, wrap(async (_q, res) => {
    const { rows } = await query(`select id, ${cols.join(', ')} from ${t} order by id desc`);
    res.json(rows);
  }));
  api.post(`/${t}`, wrap(async (q, res) => {
    if (cols.some(c => !String(q.body?.[c] || '').trim())) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    const { rows } = await query(
      `insert into ${t}(${cols.join(', ')}) values($1, $2) returning id`,
      cols.map(c => String(q.body[c]).trim()),
    );
    res.json({ id: Number(rows[0].id) });
  }));
  api.delete(`/${t}/:id`, wrap(async (q, res) => {
    if (!/^\d+$/.test(q.params.id)) return res.status(400).json({ error: 'Invalid id' });
    await query(`delete from ${t} where id = $1`, [q.params.id]);
    res.json({ ok: true });
  }));
}

api.get('/llm-status', wrap(async (_q, res) => res.json(await llmStatus())));
api.get('/ig-status', wrap(async (_q, res) => res.json(await igStatus())));
api.get('/settings', wrap(async (_q, res) => res.json(await getSettings())));
api.put('/settings', wrap(async (q, res) => {
  for (const k of ['company', 'hours_open', 'hours_close', 'handoff_msg']) {
    if (q.body && k in q.body) await setSetting(k, q.body[k]);
  }
  res.json({ ok: true });
}));

app.use('/api', api);

const here = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(here, '../../frontend')));

app.use((err, _req, res, _next) => {
  console.error('Unhandled API error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

process.on('SIGTERM', () => {
  closePool().catch(console.error);
});

if (!process.env.VERCEL) {
  app.listen(process.env.PORT || 3000, () => console.log(`Dashboard on http://localhost:${process.env.PORT || 3000}`));
}

export default app;
