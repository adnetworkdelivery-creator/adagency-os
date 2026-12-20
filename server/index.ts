import { createPool, migrate } from './db.ts';
import { buildApp } from './app.ts';
import { startWorker } from './worker.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required (see .env.example)');
const production = process.env.NODE_ENV === 'production';

const db = createPool(url);
// Row-level security is the last line of tenant isolation; a superuser or BYPASSRLS role silently skips it.
const role = (await db.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
if (role?.rolsuper || role?.rolbypassrls) {
  if (production) throw new Error('The database role bypasses row-level security. Use a NOSUPERUSER NOBYPASSRLS role (see README).');
  console.warn('WARNING: the database role bypasses row-level security; tenant isolation relies on it in production.');
}
if (production && process.env.PUBLIC_URL && !process.env.PUBLIC_URL.startsWith('https://')) throw new Error('PUBLIC_URL must be https in production (secure cookies and Meta login need it).');
const applied = await migrate(db);
if (applied.length) console.log('Applied migrations:', applied.join(', '));

const app = await buildApp(db, { production, logger: true });
await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 3000) });

// Media jobs run in this process unless a separate worker is used (WORKER=off here, then `npm run worker`).
const stopWorker = process.env.WORKER === 'off' ? async () => {} : startWorker(db);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await app.close(); await stopWorker(); await db.end(); process.exit(0); });
