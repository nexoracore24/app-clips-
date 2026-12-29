import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { config } from './config.ts';

pg.types.setTypeParser(20, Number); // bigint
pg.types.setTypeParser(1082, (v) => v); // date sin zona horaria

export type Db = pg.Pool | pg.PoolClient;
let pool: pg.Pool | undefined;

export function db(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: 15 });
    pool.on('error', (e) => console.error('[db]', e.message));
  }
  return pool;
}

export async function closeDb() { await pool?.end(); pool = undefined; }

export async function rows<T = any>(sql: string, params: unknown[] = [], c: Db = db()): Promise<T[]> {
  return (await c.query(sql, params)).rows as T[];
}
export async function one<T = any>(sql: string, params: unknown[] = [], c: Db = db()): Promise<T | undefined> {
  return (await rows<T>(sql, params, c))[0];
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db().connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export async function migrate() {
  const dir = path.resolve(import.meta.dirname, '../../migrations');
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727001)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
    for (const f of (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (await one('SELECT 1 FROM schema_migrations WHERE name=$1', [f], c)) continue;
      await c.query(await fs.readFile(path.join(dir, f), 'utf8'));
      await c.query('INSERT INTO schema_migrations(name) VALUES($1)', [f]);
      console.log(`[db] migración aplicada: ${f}`);
    }
  });
}
