import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Client } = pg;

const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Missing DATABASE_URL_UNPOOLED (or DATABASE_URL) environment variable.');
  process.exit(1);
}
if (!process.env.DATABASE_URL_UNPOOLED && connectionString.includes('-pooler')) {
  console.warn('Warning: running migrations over a pooled connection; prefer DATABASE_URL_UNPOOLED.');
}

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, '../migrations');

const client = new Client({ connectionString });
await client.connect();

try {
  await client.query(`
    create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `);

  const files = (await fs.readdir(migrationsDir))
    .filter(f => f.endsWith('.sql'))
    .sort();

  const applied = new Set(
    (await client.query('select name from schema_migrations')).rows.map(r => r.name),
  );

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`Already applied: ${file}`);
      continue;
    }
    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    await client.query('begin');
    try {
      await client.query(sql);
      await client.query('insert into schema_migrations(name) values($1)', [file]);
      await client.query('commit');
      console.log(`Applied migration: ${file}`);
    } catch (err) {
      await client.query('rollback');
      throw err;
    }
  }
  console.log('Migrations complete.');
} finally {
  await client.end();
}
