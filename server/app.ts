import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import multipart from '@fastify/multipart';
import { type Db, withTenant, audit } from './db.ts';
import { businessRoutes } from './businesses.ts';
import { productionRoutes } from './autoedit.ts';
import { speechRoutes } from './speech.ts';
import { creativeRoutes, anthropicCall, ollamaCall, fluxConfigured, AI_MODEL, type AiCall } from './creative.ts';
import { mediaRoutes } from './media.ts';
import { videoRoutes } from './videos.ts';
import { cutoutAvailable } from './cutout.ts';
import { designRoutes } from './designs.ts';
import { strategistRoutes } from './strategist.ts';
import { campaignRoutes } from './campaigns.ts';
import { postRoutes } from './posts.ts';
import { analyticsRoutes } from './analytics.ts';
import { metaRoutes, metaConfigFromEnv, graphClient, type MetaConfig, type MetaGraph } from './meta.ts';
import { HttpError } from './http.ts';
import { mailFromEnv, type SendMail } from './mail.ts';
import { passwordResetRoutes } from './password-reset.ts';
import { MAX_UPLOAD_BYTES } from './storage.ts';
import { hashPassword, verifyPassword, DUMMY_HASH, newSessionToken, hashToken, can, permissionsFor, ROLE_RANK, type Role, type Permission } from './auth.ts';

const SESSION_DAYS = 14;
const COOKIE = 'sid';

type Auth = { userId: string; orgId: string | null; role: Role | null; tokenHash: Buffer; businessIds: string[] | '*' };
declare module 'fastify' {
  interface FastifyRequest { auth: Auth }
}


const email = { type: 'string', format: 'email', maxLength: 254 } as const;
const name = { type: 'string', minLength: 1, maxLength: 120 } as const;
const password = { type: 'string', minLength: 10, maxLength: 200 } as const;
const role = { type: 'string', enum: ['owner', 'admin', 'editor', 'viewer', 'client'] } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const body = (properties: object, required: string[]) => ({ body: { type: 'object', additionalProperties: false, properties, required } });

export async function buildApp(db: Db, opts: { production?: boolean; logger?: boolean; ai?: AiCall | null; meta?: { cfg: MetaConfig; graph: MetaGraph } | null; mail?: SendMail | null; publicUrl?: string; openRegistration?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: true, bodyLimit: 1_000_000, ajv: { customOptions: { removeAdditional: false } } });
  const secureCookie = !!opts.production;

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { 'img-src': ["'self'", 'data:', 'blob:'], 'media-src': ["'self'", 'blob:'] } },
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(multipart, { limits: { files: 1, fileSize: MAX_UPLOAD_BYTES, fields: 5 } });

  // CSRF: browsers can only send a cross-site application/json POST after a CORS preflight, which we never allow.
  app.addHook('onRequest', async (req) => {
    if (req.method === 'GET' || req.method === 'HEAD' || !req.url.startsWith('/api/')) return;
    const type = req.headers['content-type'] ?? '';
    if (type.startsWith('application/json')) return;
    // File uploads: a custom header also forces a preflight, so cross-site forms cannot send it.
    if (type.startsWith('multipart/form-data') && req.headers['x-requested-with'] === 'fetch') return;
    // Meta's server-to-server callbacks: form posts authenticated by their HMAC signed_request, not by cookies.
    if (req.url === '/api/meta/deauthorize' || req.url === '/api/meta/data-deletion') return;
    throw new HttpError(415, 'Requests must be JSON');
  });

  // Every preHandler here is an auth or permission check: run it before the body is parsed and validated,
  // so anonymous requests get 401 and never reach parsing or schema errors.
  app.addHook('onRoute', (route) => {
    if (!route.preHandler) return;
    route.onRequest = [...[route.onRequest ?? []].flat(), ...[route.preHandler].flat()];
    delete route.preHandler;
  });

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    if (err.validation) return reply.status(400).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    req.log.error(err);
    return reply.status(500).send({ error: 'Internal server error' });
  });

  const setSession = async (reply: FastifyReply, userId: string, orgId: string | null) => {
    const token = newSessionToken();
    await db.query("INSERT INTO sessions (token_hash, user_id, active_org_id, expires_at) VALUES ($1,$2,$3, now() + $4::interval)",
      [hashToken(token), userId, orgId, `${SESSION_DAYS} days`]);
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: secureCookie, maxAge: SESSION_DAYS * 86400 });
  };

  const requireAuth = async (req: FastifyRequest) => {
    const token = req.cookies[COOKIE];
    if (!token) throw new HttpError(401, 'Not signed in');
    const tokenHash = hashToken(token);
    const { rows } = await db.query(
      `SELECT s.user_id, m.org_id, m.role FROM sessions s
       LEFT JOIN memberships m ON m.org_id = s.active_org_id AND m.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`, [tokenHash]);
    if (!rows[0]) throw new HttpError(401, 'Session expired');
    req.auth = { userId: rows[0].user_id, orgId: rows[0].org_id, role: rows[0].role, tokenHash, businessIds: '*' };
    if (rows[0].role === 'client') {
      req.auth.businessIds = await withTenant(db, rows[0].org_id, async (tx) =>
        (await tx.query('SELECT business_id FROM member_businesses WHERE user_id = $1', [rows[0].user_id])).rows.map((r) => r.business_id));
    }
  };

  const requirePerm = (perm: Permission) => async (req: FastifyRequest) => {
    await requireAuth(req);
    if (!req.auth.orgId || !req.auth.role) throw new HttpError(403, 'No active workspace');
    if (!can(req.auth.role, perm)) throw new HttpError(403, 'You do not have permission for this action');
  };

  const tenant = <T>(req: FastifyRequest, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, req.auth.orgId!, fn, req.auth.businessIds);
  const authLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };

  // ---------- health ----------
  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  // ---------- auth ----------
  // Closed by default: the first account sets the server up, everyone after that needs an invitation.
  const openRegistration = opts.openRegistration ?? process.env.OPEN_REGISTRATION === 'on';
  const canRegister = async (tx: Pick<Db, 'query'>) => openRegistration || !(await tx.query('SELECT 1 FROM users LIMIT 1')).rows[0];
  // Otherwise a client, or someone removed from a workspace, could keep using the server in one of their own.
  const canCreateWorkspace = async (userId: string) => openRegistration || !!(await db.query("SELECT 1 FROM memberships WHERE user_id = $1 AND role IN ('owner','admin') LIMIT 1", [userId])).rows[0];

  app.get('/api/auth/registration', async () => ({ open: await canRegister(db) }));

  app.post('/api/auth/register', {
    config: authLimit,
    schema: body({ email, name, password, workspaceName: name }, ['email', 'name', 'password', 'workspaceName']),
  }, async (req, reply) => {
    const b = req.body as { email: string; name: string; password: string; workspaceName: string };
    const client = await db.connect();
    let userId: string, orgId: string;
    try {
      await client.query('BEGIN');
      // Two people racing to be first: the second waits here, then sees the first account.
      if (!openRegistration) await client.query("SELECT pg_advisory_xact_lock(hashtext('first-account'))");
      if (!await canRegister(client)) throw new HttpError(403, 'New accounts are by invitation. Ask your workspace admin to invite you.');
      const u = await client.query('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id',
        [b.email.toLowerCase(), b.name.trim(), await hashPassword(b.password)]);
      if (!u.rows[0]) throw new HttpError(409, 'An account with this email already exists');
      userId = u.rows[0].id;
      orgId = (await client.query('INSERT INTO organizations (name) VALUES ($1) RETURNING id', [b.workspaceName.trim()])).rows[0].id;
      await client.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')", [orgId, userId]);
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      await audit(client, orgId, userId, 'workspace.created', b.workspaceName, {}, req.ip);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await setSession(reply, userId, orgId);
    return reply.status(201).send({ ok: true });
  });

  const inviteToken = { type: 'string', minLength: 20, maxLength: 100 } as const;
  const DEAD_INVITE = 'This invitation has expired, was cancelled or was already used. Ask for a new one.';

  // POST, so the token stays out of server logs.
  app.post('/api/auth/invitation', { config: authLimit, schema: body({ token: inviteToken }, ['token']) }, async (req) => {
    const { rows } = await db.query('SELECT i.email, i.role, o.name AS workspace FROM invitations i JOIN organizations o ON o.id = i.org_id WHERE i.token_hash = $1 AND i.expires_at > now()',
      [hashToken((req.body as { token: string }).token)]);
    if (!rows[0]) throw new HttpError(400, DEAD_INVITE);
    return rows[0];
  });

  app.post('/api/auth/join', { config: authLimit, schema: body({ token: inviteToken, name, password }, ['token', 'name', 'password']) }, async (req, reply) => {
    const b = req.body as { token: string; name: string; password: string };
    const tx = await db.connect();
    let userId: string, orgId: string;
    try {
      await tx.query('BEGIN');
      const inv = (await tx.query('DELETE FROM invitations WHERE token_hash = $1 AND expires_at > now() RETURNING org_id, email, role', [hashToken(b.token)])).rows[0];
      if (!inv) throw new HttpError(400, DEAD_INVITE);
      const u = await tx.query('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id', [inv.email, b.name.trim(), await hashPassword(b.password)]);
      if (!u.rows[0]) throw new HttpError(409, 'You already have an account. Ask the workspace admin to add you again, then sign in.');
      userId = u.rows[0].id; orgId = inv.org_id;
      await tx.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [orgId, userId, inv.role]);
      await tx.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      await audit(tx, orgId, userId, 'member.joined', inv.email, { role: inv.role }, req.ip);
      await tx.query('COMMIT');
    } catch (err) {
      await tx.query('ROLLBACK');
      throw err;
    } finally {
      tx.release();
    }
    await setSession(reply, userId, orgId);
    return reply.status(201).send({ ok: true });
  });

  app.post('/api/auth/login', { config: authLimit, schema: body({ email, password: { type: 'string', maxLength: 200 } }, ['email', 'password']) }, async (req, reply) => {
    const b = req.body as { email: string; password: string };
    const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [b.email.toLowerCase()]);
    const ok = await verifyPassword(b.password, rows[0]?.password_hash ?? DUMMY_HASH);
    if (!rows[0] || !ok) throw new HttpError(401, 'Incorrect email or password');
    const m = await db.query('SELECT org_id FROM memberships WHERE user_id = $1 ORDER BY created_at LIMIT 1', [rows[0].id]);
    await setSession(reply, rows[0].id, m.rows[0]?.org_id ?? null);
    return { ok: true };
  });

  const mail = opts.mail === undefined ? mailFromEnv() : opts.mail, publicUrl = opts.publicUrl ?? process.env.PUBLIC_URL;
  await app.register(passwordResetRoutes, { db, mail, publicUrl });

  app.post('/api/auth/logout', { preHandler: requireAuth }, async (req, reply) => {
    await db.query('DELETE FROM sessions WHERE token_hash = $1', [req.auth.tokenHash]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', { preHandler: requireAuth }, async (req) => {
    const user = (await db.query('SELECT id, email, name FROM users WHERE id = $1', [req.auth.userId])).rows[0];
    const workspaces = (await db.query(
      'SELECT o.id, o.name, m.role FROM memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.name', [req.auth.userId])).rows;
    const active = workspaces.find((w) => w.id === req.auth.orgId) ?? null;
    return { user, workspaces, activeWorkspace: active, permissions: active ? permissionsFor(active.role) : [], canCreateWorkspace: await canCreateWorkspace(user.id) };
  });

  // ---------- workspaces ----------
  app.post('/api/workspaces', { preHandler: requireAuth, schema: body({ name }, ['name']) }, async (req) => {
    const { name: wsName } = req.body as { name: string };
    if (!await canCreateWorkspace(req.auth.userId)) throw new HttpError(403, 'Only workspace owners and admins can create another workspace');
    const orgId = (await db.query('INSERT INTO organizations (name) VALUES ($1) RETURNING id', [wsName.trim()])).rows[0].id;
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')", [orgId, req.auth.userId]);
    await db.query('UPDATE sessions SET active_org_id = $1 WHERE token_hash = $2', [orgId, req.auth.tokenHash]);
    await withTenant(db, orgId, (tx) => audit(tx, orgId, req.auth.userId, 'workspace.created', wsName, {}, req.ip));
    return { id: orgId };
  });

  app.post('/api/workspaces/switch', { preHandler: requireAuth, schema: body({ orgId: uuid }, ['orgId']) }, async (req) => {
    const { orgId } = req.body as { orgId: string };
    const m = await db.query('SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, req.auth.userId]);
    if (!m.rows[0]) throw new HttpError(404, 'Workspace not found');
    await db.query('UPDATE sessions SET active_org_id = $1 WHERE token_hash = $2', [orgId, req.auth.tokenHash]);
    return { ok: true };
  });

  app.patch('/api/workspace', { preHandler: requirePerm('workspace:update'), schema: body({ name }, ['name']) }, async (req) => {
    const { name: wsName } = req.body as { name: string };
    await db.query('UPDATE organizations SET name = $1 WHERE id = $2', [wsName.trim(), req.auth.orgId]);
    await tenant(req, (tx) => audit(tx, req.auth.orgId!, req.auth.userId, 'workspace.renamed', wsName, {}, req.ip));
    return { ok: true };
  });

  // ---------- members ----------
  app.get('/api/workspace/members', { preHandler: requirePerm('workspace:read') }, async (req) => {
    const { rows } = await db.query(
      'SELECT u.id, u.email, u.name, m.role, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY m.created_at', [req.auth.orgId]);
    return rows;
  });

  // Admins manage roles below their own; only owners can grant or remove owner/admin.
  const assertCanManage = (actor: Role, targetRole: Role) => {
    if (actor !== 'owner' && ROLE_RANK[targetRole] >= ROLE_RANK[actor]) throw new HttpError(403, 'Only an owner can manage this role');
  };
  const assertNotLastOwner = async (orgId: string, userId: string) => {
    const { rows } = await db.query("SELECT user_id FROM memberships WHERE org_id = $1 AND role = 'owner'", [orgId]);
    if (rows.length === 1 && rows[0].user_id === userId) throw new HttpError(400, 'A workspace must keep at least one owner');
  };
  const memberRole = async (orgId: string, userId: string) => {
    const { rows } = await db.query('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
    if (!rows[0]) throw new HttpError(404, 'Member not found');
    return rows[0].role as Role;
  };

  // Adds someone who has an account; anyone else gets an invitation link to create one.
  app.post('/api/workspace/members', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, preHandler: requirePerm('members:manage'), schema: body({ email, role }, ['email', 'role']) }, async (req) => {
    const b = req.body as { email: string; role: Role };
    assertCanManage(req.auth.role!, b.role);
    const to = b.email.toLowerCase();
    const pending = (await db.query('SELECT role FROM invitations WHERE org_id = $1 AND email = $2', [req.auth.orgId, to])).rows[0];
    if (pending) assertCanManage(req.auth.role!, pending.role); // inviting again replaces the earlier link
    const u = await db.query('SELECT id FROM users WHERE email = $1', [to]);
    if (!u.rows[0]) {
      const token = newSessionToken(), link = `${(publicUrl ?? '').replace(/\/+$/, '')}/join#${token}`; // only a path when PUBLIC_URL is unset
      await db.query(`INSERT INTO invitations (org_id, email, role, token_hash, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days')
        ON CONFLICT (org_id, email) DO UPDATE SET role = excluded.role, token_hash = excluded.token_hash, invited_by = excluded.invited_by, expires_at = excluded.expires_at`,
        [req.auth.orgId, to, b.role, hashToken(token), req.auth.userId]);
      await tenant(req, (tx) => audit(tx, req.auth.orgId!, req.auth.userId, 'member.invited', to, { role: b.role }, req.ip));
      const org = (await db.query('SELECT name FROM organizations WHERE id = $1', [req.auth.orgId])).rows[0].name;
      const emailed = !!mail && !!publicUrl && await mail(to, `Join ${org} on AD Network Social Studio`,
        `You are invited to join ${org} on AD Network Social Studio.\n\nCreate your account here. The link works once, for 7 days:\n${link}\n\nIf you did not expect this, ignore this email.\n`)
        .then(() => true, (e) => { req.log.error(e, 'invitation email failed'); return false; });
      return { ok: true, invited: true, link, emailed };
    }
    const ins = await db.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING user_id', [req.auth.orgId, u.rows[0].id, b.role]);
    if (!ins.rows[0]) throw new HttpError(409, 'Already a member');
    await db.query('DELETE FROM invitations WHERE org_id = $1 AND email = $2', [req.auth.orgId, to]);
    await tenant(req, (tx) => audit(tx, req.auth.orgId!, req.auth.userId, 'member.added', b.email, { role: b.role }, req.ip));
    return { ok: true };
  });

  app.get('/api/workspace/invitations', { preHandler: requirePerm('members:manage') }, async (req) =>
    (await db.query('SELECT id, email, role, expires_at AS "expiresAt" FROM invitations WHERE org_id = $1 AND expires_at > now() ORDER BY email', [req.auth.orgId])).rows);

  app.delete('/api/workspace/invitations/:id', { preHandler: requirePerm('members:manage'), schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req) => {
    const { id } = req.params as { id: string };
    const inv = (await db.query('SELECT email, role FROM invitations WHERE id = $1 AND org_id = $2', [id, req.auth.orgId])).rows[0];
    if (!inv) throw new HttpError(404, 'Invitation not found');
    assertCanManage(req.auth.role!, inv.role);
    await db.query('DELETE FROM invitations WHERE id = $1 AND org_id = $2', [id, req.auth.orgId]);
    await tenant(req, (tx) => audit(tx, req.auth.orgId!, req.auth.userId, 'invitation.cancelled', inv.email, {}, req.ip));
    return { ok: true };
  });

  // Links made by someone who lost their rights must not let them back in.
  const dropInvitesBy = (orgId: string, userId: string) => db.query('DELETE FROM invitations WHERE org_id = $1 AND invited_by = $2', [orgId, userId]);

  app.patch('/api/workspace/members/:userId', { preHandler: requirePerm('members:manage'), schema: { params: { type: 'object', properties: { userId: uuid } }, ...body({ role }, ['role']) } }, async (req) => {
    const { userId } = req.params as { userId: string };
    const { role: newRole } = req.body as { role: Role };
    const current = await memberRole(req.auth.orgId!, userId);
    assertCanManage(req.auth.role!, current);
    assertCanManage(req.auth.role!, newRole);
    if (current === 'owner' && newRole !== 'owner') await assertNotLastOwner(req.auth.orgId!, userId);
    await db.query('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [newRole, req.auth.orgId, userId]);
    if (ROLE_RANK[newRole] < ROLE_RANK[current]) await dropInvitesBy(req.auth.orgId!, userId);
    await tenant(req, (tx) => audit(tx, req.auth.orgId!, req.auth.userId, 'member.role_changed', userId, { from: current, to: newRole }, req.ip));
    return { ok: true };
  });

  app.delete('/api/workspace/members/:userId', { preHandler: requirePerm('members:manage'), schema: { params: { type: 'object', properties: { userId: uuid } } } }, async (req) => {
    const { userId } = req.params as { userId: string };
    const current = await memberRole(req.auth.orgId!, userId);
    assertCanManage(req.auth.role!, current);
    if (current === 'owner') await assertNotLastOwner(req.auth.orgId!, userId);
    await db.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [req.auth.orgId, userId]);
    await dropInvitesBy(req.auth.orgId!, userId);
    await db.query('UPDATE sessions SET active_org_id = NULL WHERE user_id = $1 AND active_org_id = $2', [userId, req.auth.orgId]);
    await tenant(req, (tx) => audit(tx, req.auth.orgId!, req.auth.userId, 'member.removed', userId, { role: current }, req.ip));
    return { ok: true };
  });

  // ---------- audit log ----------
  app.get('/api/audit', { preHandler: requirePerm('audit:read') }, async (req) => {
    return tenant(req, async (tx) => (await tx.query(
      `SELECT a.id, a.action, a.target, a.meta, a.created_at, u.name AS user_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 100`)).rows);
  });

  const ai = opts.ai === undefined ? anthropicCall() ?? ollamaCall() : opts.ai;
  const metaOpts = opts.meta === undefined ? (() => { const cfg = metaConfigFromEnv(); return cfg && { cfg, graph: graphClient(cfg) }; })() : opts.meta;
  const metaCfg = metaOpts?.cfg ?? null;
  // ---------- integrations status (truthful: nothing is reported connected unless verified) ----------
  const ffmpegVersion = promisify(execFile)('ffmpeg', ['-version']).then((r) => r.stdout.split('\n')[0], () => null);
  app.get('/api/integrations', { preHandler: requirePerm('workspace:read') }, async (req) => ({
    ffmpeg: { available: !!(await ffmpegVersion), detail: await ffmpegVersion },
    meta: { configured: !!metaCfg, activeConnections: Number(await tenant(req, async (tx) => (await tx.query("SELECT count(*) AS n FROM meta_connections WHERE status = 'active'")).rows[0].n)) },
    ai: { configured: !!ai, model: AI_MODEL },
    cutout: { available: cutoutAvailable() },
    imageGen: { configured: fluxConfigured() },
    mail: { configured: !!mail && !!publicUrl },
    // AI spend this calendar month, from our own request log (the provider's invoice is authoritative).
    aiMonthUsd: Number((await tenant(req, async (tx) => (await tx.query("SELECT coalesce(sum(cost_usd), 0) AS s FROM ai_requests WHERE created_at >= date_trunc('month', now())")).rows[0].s))),
  }));

  await businessRoutes(app, { db, requirePerm, tenant });
  await designRoutes(app, { db, requirePerm, tenant });
  await creativeRoutes(app, { db, requirePerm, tenant, ai });
  await mediaRoutes(app, { db, requirePerm, tenant });
  await videoRoutes(app, { db, requirePerm, tenant });
  await productionRoutes(app, { db, requirePerm, tenant, ai });
  await speechRoutes(app, { db, requirePerm, tenant, ai });
  await strategistRoutes(app, { db, requirePerm, tenant, ai });
  await metaRoutes(app, { db, requirePerm, tenant, cfg: metaCfg, graph: metaOpts?.graph ?? null });
  await campaignRoutes(app, { db, requirePerm, tenant, cfg: metaCfg, graph: metaOpts?.graph ?? null });
  await postRoutes(app, { db, requirePerm, tenant, cfg: metaCfg });
  await analyticsRoutes(app, { db, requirePerm, tenant, cfg: metaCfg, graph: metaOpts?.graph ?? null, ai });

  app.all('/api/*', async () => { throw new HttpError(404, 'Not found'); });

  // ---------- web app (production build) ----------
  const dist = join(import.meta.dirname, '..', 'web', 'dist');
  if (existsSync(dist)) {
    await app.register(fastifyStatic, { root: dist });
    app.setNotFoundHandler((_req, reply) => reply.sendFile('index.html'));
  }

  return app;
}
