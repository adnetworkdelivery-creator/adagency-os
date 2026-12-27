// npm run reset-link -- person@example.com : prints a one-time password link, for when email is not set up.
import { createPool } from './db.ts';
import { createResetLink } from './password-reset.ts';

const email = process.argv[2]?.toLowerCase();
if (!email || !process.env.DATABASE_URL) { console.error('Usage: npm run reset-link -- person@example.com   (needs DATABASE_URL)'); process.exit(1); }
const db = createPool(process.env.DATABASE_URL);
const user = (await db.query('SELECT id FROM users WHERE email = $1', [email])).rows[0];
if (user) console.log(`Send this link to ${email} privately. It works once, for 1 hour:\n${await createResetLink(db, user.id, process.env.PUBLIC_URL || `http://localhost:${process.env.PORT ?? 3000}`, true)}`);
else { console.error(`No account uses ${email}.`); process.exitCode = 1; }
await db.end();
