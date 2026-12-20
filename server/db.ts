import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString: string): Db {
  return new pg.Pool({ connectionString, max: Number(process.env.PG_POOL_MAX ?? 10) });
}

/**
 * Runs fn in a transaction scoped to one workspace: RLS only shows rows of orgId,
 * and of business-owned tables only the businesses in `businessIds` ('*' = all; used for client users).
 */
export async function withTenant<T>(db: Db, orgId: string, fn: (tx: Tx) => Promise<T>, businessIds: string[] | '*' = '*'): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    await tx.query("SELECT set_config('app.org_id', $1, true), set_config('app.business_ids', $2, true)",
      [orgId, businessIds === '*' ? '*' : businessIds.join(',')]);
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK');
    throw err;
  } finally {
    tx.release();
  }
}

/** Applies server/migrations/*.sql in name order, each once, each in its own transaction. */
export async function migrate(db: Db): Promise<string[]> {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const dir = join(import.meta.dirname, 'migrations');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await db.query<{ name: string }>('SELECT name FROM schema_migrations');
  const done = new Set(rows.map((r) => r.name));
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const tx = await db.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(await readFile(join(dir, file), 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await tx.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await tx.query('ROLLBACK');
      throw err;
    } finally {
      tx.release();
    }
  }
  return applied;
}

export async function audit(tx: Tx, orgId: string, userId: string | null, action: string, target: string | null, meta: object, ip: string | null) {
  await tx.query('INSERT INTO audit_logs (org_id, user_id, action, target, meta, ip) VALUES ($1,$2,$3,$4,$5,$6)', [orgId, userId, action, target, meta, ip]);
}
