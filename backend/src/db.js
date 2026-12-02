import { DatabaseSync } from 'node:sqlite';
const defaultPath = process.env.VERCEL ? '/tmp/data.db' : 'data.db';
const db = new DatabaseSync(process.env.DB_PATH || defaultPath);
db.exec(`
pragma journal_mode = WAL;
create table if not exists contacts(id text primary key, mode text default 'bot', last_at integer);
create table if not exists messages(id integer primary key autoincrement, contact_id text, role text, text text, at integer);
create table if not exists knowledge(id integer primary key autoincrement, title text, body text);
create table if not exists rules(id integer primary key autoincrement, keyword text, reply text);
create table if not exists settings(key text primary key, value text);
`);
export const getSettings = () => Object.fromEntries(db.prepare('select * from settings').all().map(r => [r.key, r.value]));
export const setSetting = (k, v) => db.prepare('insert or replace into settings values(?,?)').run(k, String(v));
export default db;
