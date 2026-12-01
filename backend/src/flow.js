import db, { getSettings } from './db.js';
import { sendDM, privateReply } from './instagram.js';
import { search } from './knowledge.js';
import { answer } from './ai.js';

const now = () => Date.now();
export function save(contactId, role, text) {
  db.prepare('insert or ignore into contacts(id) values(?)').run(contactId);
  db.prepare('update contacts set last_at=? where id=?').run(now(), contactId);
  db.prepare('insert into messages(contact_id,role,text,at) values(?,?,?,?)').run(contactId, role, text, now());
}
const matchRule = text => db.prepare('select * from rules').all().find(r => text.toLowerCase().includes(r.keyword.toLowerCase()));

function isOpen(s) { // Wati-style business hours (server local time)
  if (!s.hours_open || !s.hours_close) return true;
  const hm = new Date().toTimeString().slice(0, 5);
  return hm >= s.hours_open && hm < s.hours_close;
}
async function reply(id, text) { if (await sendDM(id, text)) save(id, 'bot', text); }

async function handoff(id) {
  const s = getSettings();
  db.prepare("update contacts set mode='human' where id=?").run(id);
  const base = s.handoff_msg || 'Thanks! A teammate will reply to you shortly.';
  await reply(id, isOpen(s) ? base : `${base} Our team is offline right now and will reply at ${s.hours_open}.`);
}

export async function onDM(id, text) {
  save(id, 'user', text);
  const contact = db.prepare('select mode from contacts where id=?').get(id);
  if (contact.mode === 'human') return; // SleekFlow-style: agent owns the thread
  if (/\b(agent|human|person|representative)\b/i.test(text)) return handoff(id);
  const rule = matchRule(text);
  if (rule) return reply(id, rule.reply);
  const history = db.prepare('select role,text from messages where contact_id=? order by id desc limit 8').all(id).reverse();
  const out = await answer(history, search(text));
  return out ? reply(id, out) : handoff(id);
}

export async function onComment(commentId, text) {
  const rule = matchRule(text);
  if (rule) await privateReply(commentId, rule.reply);
}
