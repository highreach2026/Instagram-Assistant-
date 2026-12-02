import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db, { getSettings, setSetting } from './db.js';
import { validSignature, sendDM } from './instagram.js';
import { onDM, onComment, save } from './flow.js';

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.raw = buf; } }));

// ---- Meta webhook -------------------------------------------------------
app.get('/webhook', (req, res) => {
  const ok = req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === process.env.IG_VERIFY_TOKEN;
  ok ? res.send(req.query['hub.challenge']) : res.sendStatus(403);
});
app.post('/webhook', (req, res) => {
  if (!validSignature(req.raw, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  res.sendStatus(200); // acknowledge fast, process after
  for (const entry of req.body.entry || []) {
    for (const m of entry.messaging || []) {
      if (m.message?.text && !m.message.is_echo) onDM(m.sender.id, m.message.text).catch(console.error);
    }
    for (const c of entry.changes || []) {
      if (c.field === 'comments' && c.value?.text) onComment(c.value.id, c.value.text).catch(console.error);
    }
  }
});

// ---- Dashboard API ------------------------------------------------------
const api = express.Router();
api.use((req, res, next) =>
  req.get('authorization') === `Bearer ${process.env.ADMIN_TOKEN}` ? next() : res.status(401).json({ error: 'Invalid admin token' }));

api.get('/contacts', (_q, res) => res.json(db.prepare(
  `select c.*, (select text from messages where contact_id=c.id order by id desc limit 1) as last_text
   from contacts c order by last_at desc limit 100`).all()));
api.get('/messages/:id', (q, res) => res.json(db.prepare('select * from messages where contact_id=? order by id').all(q.params.id)));
api.post('/reply/:id', async (q, res) => { // agent reply pauses the bot for this contact
  if (!(await sendDM(q.params.id, q.body.text))) return res.status(502).json({ error: 'Instagram rejected the message (24-hour window?)' });
  save(q.params.id, 'agent', q.body.text);
  db.prepare("update contacts set mode='human' where id=?").run(q.params.id);
  res.json({ ok: true });
});
api.post('/mode/:id', (q, res) => {
  db.prepare('update contacts set mode=? where id=?').run(q.body.mode === 'bot' ? 'bot' : 'human', q.params.id);
  res.json({ ok: true });
});
const tables = { knowledge: ['title', 'body'], rules: ['keyword', 'reply'] };
for (const [t, cols] of Object.entries(tables)) { // table names come from this fixed map only
  api.get(`/${t}`, (_q, res) => res.json(db.prepare(`select * from ${t} order by id desc`).all()));
  api.post(`/${t}`, (q, res) => {
    if (cols.some(c => !String(q.body[c] || '').trim())) return res.status(400).json({ error: 'All fields are required' });
    res.json({ id: db.prepare(`insert into ${t}(${cols}) values(?,?)`).run(...cols.map(c => q.body[c])).lastInsertRowid });
  });
  api.delete(`/${t}/:id`, (q, res) => { db.prepare(`delete from ${t} where id=?`).run(q.params.id); res.json({ ok: true }); });
}
api.get('/settings', (_q, res) => res.json(getSettings()));
api.put('/settings', (q, res) => {
  for (const k of ['company', 'hours_open', 'hours_close', 'handoff_msg']) if (k in q.body) setSetting(k, q.body[k]);
  res.json({ ok: true });
});
app.use('/api', api);

const here = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(here, '../../frontend')));
if (!process.env.VERCEL) {
  app.listen(process.env.PORT || 3000, () => console.log(`Dashboard on http://localhost:${process.env.PORT || 3000}`));
}
export default app;
