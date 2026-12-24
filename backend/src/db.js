import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';

const { Pool } = pg;

let pool;

export function getPool() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is required');
    }
    pool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', err => console.error('Postgres pool error:', err));
    attachDatabasePool(pool);
  }
  return pool;
}

export const query = (text, params) => getPool().query(text, params);

export async function getSettings() {
  const { rows } = await query('select key, value from settings');
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

export async function setSetting(k, v) {
  await query(
    'insert into settings(key, value) values($1, $2) on conflict (key) do update set value = excluded.value',
    [k, String(v)],
  );
}

export async function closePool() {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}
