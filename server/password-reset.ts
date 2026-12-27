import type { FastifyInstance } from 'fastify';
import { type Db, audit } from './db.ts';
import { hashPassword, hashToken, newSessionToken } from './auth.ts';
import { HttpError } from './http.ts';
import type { SendMail } from './mail.ts';

const MAX_LIVE_LINKS = 3; // per account, so nobody can flood someone else's inbox

/**
 * A one-time link that works for an hour, or null when the account has too many already.
 * The token sits after # so it never reaches server logs, proxies or other sites.
 */
export async function createResetLink(db: Db, userId: string, baseUrl: string, force = false): Promise<string | null> {
  await db.query('DELETE FROM password_resets WHERE expires_at < now()');
  const token = newSessionToken();
  const { rowCount } = await db.query(`INSERT INTO password_resets (token_hash, user_id, expires_at)
    SELECT $1, $2, now() + interval '1 hour' WHERE $3 OR (SELECT count(*) FROM password_resets WHERE user_id = $2) < $4`, [hashToken(token), userId, force, MAX_LIVE_LINKS]);
  return rowCount ? `${baseUrl.replace(/\/+$/, '')}/reset#${token}` : null;
}

export async function passwordResetRoutes(app: FastifyInstance, { db, mail, publicUrl }: { db: Db; mail: SendMail | null; publicUrl?: string }) {
  const config = { rateLimit: { max: 10, timeWindow: '1 minute' } };
  const body = (properties: object) => ({ body: { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) } });

  app.post('/api/auth/forgot', { config, schema: body({ email: { type: 'string', format: 'email', maxLength: 254 } }) }, async (req) => {
    // The link's address comes from the settings, never from the request, which an attacker can forge.
    if (!mail || !publicUrl) throw new HttpError(503, 'Email is not set up on this server. Ask the person who runs it for a reset link.');
    const email = (req.body as { email: string }).email.toLowerCase();
    // Not awaited: the reply, and how long it takes, must not show whether the account exists.
    (async () => {
      const u = (await db.query('SELECT id, email FROM users WHERE email = $1', [email])).rows[0];
      const link = u && await createResetLink(db, u.id, publicUrl);
      if (link) await mail(u.email, 'Reset your password', `Someone asked to reset the password for this account on AD Network Social Studio.\n\nChoose a new password here. The link works once, for 1 hour:\n${link}\n\nIf this wasn't you, ignore this email. Your password has not changed.\n`);
    })().catch((e) => req.log.error(e, 'password reset email failed'));
    return { ok: true };
  });

  app.post('/api/auth/reset', { config, schema: body({ token: { type: 'string', minLength: 20, maxLength: 100 }, password: { type: 'string', minLength: 10, maxLength: 200 } }) }, async (req) => {
    const b = req.body as { token: string; password: string };
    const tx = await db.connect();
    let email: string;
    try {
      await tx.query('BEGIN');
      const used = (await tx.query('DELETE FROM password_resets WHERE token_hash = $1 AND expires_at > now() RETURNING user_id', [hashToken(b.token)])).rows[0];
      if (!used) throw new HttpError(400, 'This link has expired or was already used. Ask for a new one.');
      email = (await tx.query('UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING email', [used.user_id, await hashPassword(b.password)])).rows[0].email;
      // Whoever knew the old password, or holds another link, is out.
      await tx.query('DELETE FROM password_resets WHERE user_id = $1', [used.user_id]);
      await tx.query('DELETE FROM sessions WHERE user_id = $1', [used.user_id]);
      for (const m of (await tx.query('SELECT org_id FROM memberships WHERE user_id = $1', [used.user_id])).rows) {
        await tx.query("SELECT set_config('app.org_id', $1, true)", [m.org_id]);
        await audit(tx, m.org_id, used.user_id, 'user.password_reset', email, {}, req.ip);
      }
      await tx.query('COMMIT');
    } catch (err) {
      await tx.query('ROLLBACK');
      throw err;
    } finally {
      tx.release();
    }
    mail?.(email, 'Your password was changed', 'The password for your AD Network Social Studio account was just changed, and every device was signed out.\n\nIf this wasn\'t you, use "Forgot password?" on the sign-in page now to take the account back.\n')
      .catch((e) => req.log.error(e, 'password change email failed'));
    return { ok: true };
  });
}
