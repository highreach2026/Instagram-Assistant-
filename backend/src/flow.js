import { metric } from '@vercel/functions';
import { query, getSettings } from './db.js';
import { sendDM, privateReply } from './instagram.js';
import { search } from './knowledge.js';
import { answer } from './ai.js';

const now = () => Date.now();

export async function save(contactId, role, text) {
  const ts = now();
  await query(
    'insert into contacts(id, last_at) values($1, $2) on conflict (id) do update set last_at = excluded.last_at',
    [contactId, ts],
  );
  await query(
    'insert into messages(contact_id, role, text, at) values($1, $2, $3, $4)',
    [contactId, role, text, ts],
  );
}

async function matchRule(text) {
  const lower = text.toLowerCase();
  const { rows } = await query('select keyword, reply from rules order by id desc');
  return rows.find(r => lower.includes(r.keyword.toLowerCase()));
}

function isOpen(s) { // Wati-style business hours (server local time)
  if (!s.hours_open || !s.hours_close) return true;
  const hm = new Date().toTimeString().slice(0, 5);
  return hm >= s.hours_open && hm < s.hours_close;
}

async function reply(id, text, hintIds) {
  if (await sendDM(id, text, hintIds)) await save(id, 'bot', text);
}

async function handoff(id, hintIds) {
  const s = await getSettings();
  await query("update contacts set mode = 'human' where id = $1", [id]);
  const base = s.handoff_msg || 'Thanks! A teammate will reply to you shortly.';
  await reply(id, isOpen(s) ? base : `${base} Our team is offline right now and will reply at ${s.hours_open}.`, hintIds);
}

export async function onDM(id, text, hintIds = []) {
  const startedAt = performance.now();
  let outcome = 'error';
  try {
    await save(id, 'user', text);
    const { rows: contactRows } = await query('select mode from contacts where id = $1', [id]);
    if (contactRows[0]?.mode === 'human') {
      outcome = 'human_ignored';
      return; // SleekFlow-style: agent owns the thread
    }
    if (/\b(agent|human|person|representative)\b/i.test(text)) {
      outcome = 'handoff';
      return await handoff(id, hintIds);
    }
    const rule = await matchRule(text);
    if (rule) {
      outcome = 'rule';
      return await reply(id, rule.reply, hintIds);
    }
    const { rows: historyRows } = await query(
      'select role, text from messages where contact_id = $1 order by id desc limit 8',
      [id],
    );
    const history = historyRows.reverse();
    const out = await answer(history, await search(text));
    if (out) {
      outcome = 'bot_ai';
      return await reply(id, out, hintIds);
    }
    outcome = 'handoff';
    return await handoff(id, hintIds);
  } finally {
    metric('dm.processed', 1, { outcome });
    metric('dm.duration_ms', performance.now() - startedAt, { outcome });
  }
}

export async function onComment(commentId, text, hintIds = []) {
  const rule = await matchRule(text);
  if (rule) await privateReply(commentId, rule.reply, hintIds);
}
