import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { audit, withTenant, type Tx } from './db.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';

// Meta Marketing API. Each business has its own connection, authorised in Meta's own consent screen by whoever
// owns the ad accounts (staff or the client through an invite link). Tokens live only on the server, encrypted.
// A connection is shown as connected only after Meta confirms the token (debug_token) and the user (/me).

export const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v26.0';
// ads_management creates and changes campaigns; pages_manage_posts and instagram_content_publish post (posts.ts). All of it runs only after a server-side approval (campaigns.ts).
export const SCOPES = ['ads_read', 'ads_management', 'business_management', 'pages_show_list', 'pages_read_engagement', 'instagram_basic', 'pages_manage_posts', 'instagram_content_publish'];
const REQUIRED = ['ads_read'];
const STAFF_LINK_MIN = 15, CLIENT_LINK_DAYS = 7;

export type MetaConfig = { appId: string; appSecret: string; publicUrl: string; key: Buffer; configId?: string };
export class MetaError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
export type MetaFile = { field: string; path: string; name: string; mime: string };
/** One Graph API request. token = a user token (appsecret_proof is added) or undefined for app-level calls. */
export type MetaGraph = (method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string>, token?: string, file?: MetaFile) => Promise<any>;

export function metaConfigFromEnv(): MetaConfig | null {
  const { META_APP_ID: appId, META_APP_SECRET: appSecret, PUBLIC_URL: publicUrl, TOKEN_ENCRYPTION_KEY: k, META_CONFIG_ID: configId } = process.env;
  if (!appId || !appSecret || !publicUrl || !k) return null;
  const key = Buffer.from(k, 'base64');
  if (key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 random bytes in base64 (openssl rand -base64 32)');
  return { appId, appSecret, publicUrl: publicUrl.replace(/\/$/, ''), key, configId: configId || undefined };
}

export function graphClient(cfg: MetaConfig): MetaGraph {
  return async (method, path, params, token, file) => {
    const q = new URLSearchParams(params);
    if (token) { q.set('access_token', token); q.set('appsecret_proof', createHmac('sha256', cfg.appSecret).update(token).digest('hex')); }
    let form: URLSearchParams | FormData | undefined;
    if (method === 'POST' && file) { form = new FormData(); for (const [k, v] of q) form.set(k, v); form.set(file.field, await openAsBlob(file.path, { type: file.mime }), file.name); }
    else if (method === 'POST') form = q;
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${path}${form ? '' : `?${q}`}`, { method, body: form, signal: AbortSignal.timeout(file ? 600_000 : 30_000) });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.error) throw new MetaError(body?.error?.code ?? res.status, body?.error?.message ?? `Meta returned ${res.status}`);
    return body;
  };
}

// ---------------------------------------------------------------- token encryption
export function encrypt(key: Buffer, text: string) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}
export function decrypt(key: Buffer, blob: string) {
  const [, iv, tag, ct] = blob.split(':');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

/** Meta's signed_request (deauthorise and data-deletion callbacks): HMAC-SHA256 over the payload with the app secret. */
export function parseSignedRequest(signed: string, secret: string): { user_id: string } | null {
  const [sig, payload] = (signed ?? '').split('.');
  if (!sig || !payload) return null;
  const expected = createHmac('sha256', secret).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data?.algorithm?.toUpperCase() === 'HMAC-SHA256' && data.user_id ? data : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- insights mapping
// Currencies Meta bills in whole units (no cents): budgets come back in these units, others in 1/100.
const NO_CENTS = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
export const budget = (v: string | undefined, currency: string) => (v ? Number(v) / (NO_CENTS.has(currency) ? 1 : 100) : null);
export const toMinor = (v: number, currency: string) => Math.round(v * (NO_CENTS.has(currency) ? 1 : 100));
const num = (v: unknown) => (v == null || v === '' ? null : Number(v));
const action = (list: { action_type: string; value: string }[] | undefined, types: string[]) => {
  const hit = list?.filter((a) => types.includes(a.action_type)) ?? [];
  return hit.length ? Math.max(...hit.map((a) => Number(a.value))) : null; // the same purchase is reported under several types
};
const PURCHASE = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];
const LEAD = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];
const INSIGHT_FIELDS = 'spend,reach,impressions,clicks,ctr,cpc,cpm,actions,action_values,purchase_roas';

/** Meta's insight row → the metrics we show. Missing metrics stay null ("not reported"), never 0. */
export function mapInsights(i: any) {
  if (!i) return null;
  const purchases = action(i.actions, PURCHASE), value = action(i.action_values, PURCHASE), spend = num(i.spend);
  return {
    spend, reach: num(i.reach), impressions: num(i.impressions), clicks: num(i.clicks), ctr: num(i.ctr), cpc: num(i.cpc), cpm: num(i.cpm),
    purchases, leads: action(i.actions, LEAD), purchaseValue: value,
    roas: num(i.purchase_roas?.find((r: any) => r.action_type === 'omni_purchase')?.value ?? i.purchase_roas?.[0]?.value) ?? (value != null && spend ? value / spend : null),
  };
}

// ---------------------------------------------------------------- routes
const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const RANGES = ['today', 'yesterday', 'last_7d', 'last_30d', 'this_month', 'last_month', 'maximum'] as const;
const LEVELS = { campaign: 'campaigns', adset: 'adsets', ad: 'ads' } as const;

function page(reply: FastifyReply, status: number, title: string, body: string) {
  return reply.status(status).type('text/html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#0f1117;color:#e7e9ee;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:560px;padding:32px;background:#171a23;border:1px solid #2a2f3d;border-radius:14px}a.btn{display:inline-block;background:#1877f2;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600}small{color:#9aa1b2}li{margin:4px 0}</style>
</head><body><main><h2>${esc(title)}</h2>${body}</main></body></html>`);
}

type Conn = { id: string; meta_user_id: string; token_enc: string | null; status: string; scopes: string[] };

/** The business's decrypted token, or a clear error when it has none that works. */
export async function liveToken(tx: Tx, businessId: string, cfg: MetaConfig) {
  const conn: Conn | undefined = (await tx.query('SELECT id, meta_user_id, token_enc, status, scopes FROM meta_connections WHERE business_id = $1', [businessId])).rows[0];
  if (!conn) throw new HttpError(409, 'This business has no Meta connection');
  if (conn.status !== 'active' || !conn.token_enc) throw new HttpError(409, 'The Meta connection is not active. Reconnect to restore access.');
  return { token: decrypt(cfg.key, conn.token_enc), conn };
}
/** Meta error → what the user is told. 190 = token no longer valid (the caller marks the connection expired). */
export function metaFailure(e: MetaError) {
  if (e.code === 190) return new HttpError(409, 'Meta no longer accepts this connection (expired, password changed or access removed). Reconnect to restore access.');
  if ([4, 17, 32, 613, 80000, 80004].includes(e.code)) return new HttpError(429, 'Meta is rate-limiting this ad account. Try again in a few minutes.');
  return new HttpError(502, `Meta: ${e.message}`);
}
export const markExpired = (tx: Tx, connId: string, msg: string) =>
  tx.query(`UPDATE meta_connections SET status = 'expired', last_error = $2, last_checked_at = now() WHERE id = $1`, [connId, msg.slice(0, 300)]);
/** Runs fn with the business's token; Meta errors become clear HTTP errors (and an invalid token marks the connection expired). */
export function metaCaller(tenant: Ctx['tenant'], cfg: MetaConfig | null, graph: MetaGraph | null) {
  return async <T>(req: any, businessId: string, fn: (token: string, graph: MetaGraph) => Promise<T>) => {
    if (!cfg || !graph) throw new HttpError(503, 'Meta is not configured on this server. See docs/META_SETUP.md.');
    const { token, conn } = await tenant(req, (tx) => liveToken(tx, businessId, cfg));
    try { return await fn(token, graph); } catch (e) {
      if (!(e instanceof MetaError)) throw e;
      if (e.code === 190) await tenant(req, (tx) => markExpired(tx, conn.id, e.message));
      throw metaFailure(e);
    }
  };
}

export async function metaRoutes(app: FastifyInstance, { db, requirePerm, tenant, cfg, graph }: Ctx & { cfg: MetaConfig | null; graph: MetaGraph | null }) {
  const need = () => { if (!cfg || !graph) throw new HttpError(503, 'Meta is not configured on this server (META_APP_ID, META_APP_SECRET, PUBLIC_URL, TOKEN_ENCRYPTION_KEY). See docs/META_SETUP.md.'); return { cfg, graph }; };
  const redirectUri = () => `${cfg!.publicUrl}/api/meta/callback`;

  /** Asks Meta whether the token is still valid for our app; returns granted scopes and expiry. */
  const verify = async (token: string) => {
    const { cfg, graph } = need();
    const d = (await graph('GET', 'debug_token', { input_token: token, access_token: `${cfg.appId}|${cfg.appSecret}` })).data ?? {};
    if (!d.is_valid || String(d.app_id) !== cfg.appId) throw new MetaError(190, 'Meta reports this access is no longer valid');
    const exp = [d.expires_at, d.data_access_expires_at].filter((x: number) => x > 0);
    return { scopes: (d.scopes ?? []) as string[], expiresAt: exp.length ? new Date(Math.min(...exp) * 1000) : null };
  };

  /** Reads the ad accounts, Pages and Instagram accounts the token can see and stores them (links are kept). */
  const syncAssets = async (tx: Tx, orgId: string, businessId: string, token: string) => {
    const g = need().graph;
    const all = async (path: string, fields: string) => {
      const out: any[] = [];
      let after: string | undefined;
      for (let i = 0; i < 10; i++) { // shortcut: at most 1000 of each; agencies with more need pagination in the UI
        const r = await g('GET', path, { fields, limit: '100', ...(after ? { after } : {}) }, token);
        out.push(...(r.data ?? []));
        after = r.paging?.next ? r.paging?.cursors?.after : undefined;
        if (!after) break;
      }
      return out;
    };
    const accounts = await all('me/adaccounts', 'id,account_id,name,currency,account_status,timezone_name,business{id,name}');
    const pages = await all('me/accounts', 'id,name,category,tasks,instagram_business_account{id,username}');
    const rows = [
      ...accounts.map((a) => ({ type: 'ad_account', id: a.id, name: a.name ?? a.id, details: { accountId: a.account_id, currency: a.currency, status: a.account_status, timezone: a.timezone_name, business: a.business?.name ?? null } })),
      ...pages.map((p) => ({ type: 'page', id: p.id, name: p.name ?? p.id, details: { category: p.category, tasks: p.tasks ?? [] } })),
      ...pages.filter((p) => p.instagram_business_account).map((p) => ({ type: 'instagram', id: p.instagram_business_account.id, name: `@${p.instagram_business_account.username ?? p.instagram_business_account.id}`, details: { pageId: p.id } })),
    ];
    await tx.query('UPDATE meta_assets SET available = false WHERE business_id = $1', [businessId]);
    for (const r of rows) {
      await tx.query(`INSERT INTO meta_assets (org_id, business_id, type, meta_id, name, details) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (business_id, type, meta_id) DO UPDATE SET name = EXCLUDED.name, details = EXCLUDED.details, available = true`, [orgId, businessId, r.type, r.id, r.name.slice(0, 200), r.details]);
    }
    return rows.length;
  };

  /** The business's live token, or a clear error. Meta's "invalid token" (190) marks the connection expired. */
  const withToken = async <T>(req: any, businessId: string, fn: (token: string, conn: Conn) => Promise<T>) => {
    const { token, conn } = await tenant(req, (tx) => liveToken(tx, businessId, need().cfg));
    try { return await fn(token, conn); } catch (e) {
      if (!(e instanceof MetaError)) throw e;
      if (e.code === 190) await tenant(req, (tx) => markExpired(tx, conn.id, e.message));
      throw metaFailure(e);
    }
  };

  // ---------- status ----------
  app.get('/api/businesses/:id/meta', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const { id } = req.params as { id: string };
    const c = (await tx.query(`SELECT meta_user_name AS "metaUserName", scopes, status, last_error AS "lastError", last_checked_at AS "lastCheckedAt",
      token_expires_at AS "expiresAt", connected_via AS "connectedVia", created_at AS "connectedAt" FROM meta_connections WHERE business_id = $1`, [id])).rows[0] ?? null;
    if (c && c.status === 'active' && c.expiresAt && new Date(c.expiresAt) < new Date()) c.status = 'expired';
    const assets = (await tx.query(`SELECT id, type, meta_id AS "metaId", name, details, linked, available FROM meta_assets WHERE business_id = $1 ORDER BY type, name`, [id])).rows;
    return { configured: !!cfg, graphVersion: GRAPH_VERSION, scopes: SCOPES, connection: c && { ...c, missingScopes: REQUIRED.filter((s) => !c.scopes.includes(s)), canManage: c.scopes.includes('ads_management') }, assets };
  }));

  // ---------- start authorisation (staff now, or a link for the client) ----------
  app.post('/api/businesses/:id/meta/authorize', {
    preHandler: requirePerm('meta:manage'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['via'], properties: { via: { type: 'string', enum: ['staff', 'client'] } } } },
  }, async (req) => {
    need();
    const { id } = req.params as { id: string };
    const { via } = req.body as { via: 'staff' | 'client' };
    const state = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + (via === 'staff' ? STAFF_LINK_MIN * 60e3 : CLIENT_LINK_DAYS * 86400e3));
    await tenant(req, async (tx) => {
      const b = (await tx.query('SELECT name FROM businesses WHERE id = $1 AND archived_at IS NULL', [id])).rows[0];
      if (!b) throw new HttpError(404, 'Business not found');
      await tx.query('INSERT INTO meta_auth_requests (state_hash, org_id, business_id, created_by, via, expires_at) VALUES ($1,$2,$3,$4,$5,$6)', [hash(state), req.auth.orgId, id, req.auth.userId, via, expiresAt]);
      if (via === 'client') await audit(tx, req.auth.orgId!, req.auth.userId, 'meta.client_link_created', b.name, { expiresAt }, req.ip);
    });
    return { url: `${cfg!.publicUrl}/api/meta/authorize?state=${state}`, expiresAt };
  });

  // Public: explains exactly what is asked, then sends the person to Meta's own consent screen.
  app.get('/api/meta/authorize', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!cfg) return page(reply, 503, 'Meta is not set up', '<p>This server has no Meta app configured.</p>');
    const state = String((req.query as { state?: string }).state ?? '');
    const r = (await db.query(`SELECT a.org_id, a.business_id, a.via, a.expires_at, o.name AS org FROM meta_auth_requests a JOIN organizations o ON o.id = a.org_id
      WHERE a.state_hash = $1 AND a.used_at IS NULL AND a.expires_at > now()`, [hash(state)])).rows[0];
    if (!r) return page(reply, 400, 'This link has expired', '<p>Ask your agency for a new authorisation link. Nothing was connected.</p>');
    const biz = await withTenant(db, r.org_id, async (tx) => (await tx.query('SELECT name FROM businesses WHERE id = $1', [r.business_id])).rows[0]?.name ?? '');
    const q = new URLSearchParams({ client_id: cfg.appId, redirect_uri: redirectUri(), state, response_type: 'code', ...(cfg.configId ? { config_id: cfg.configId } : { scope: SCOPES.join(',') }) });
    return page(reply, 200, `Connect ${biz} to Meta`, `<p><b>${esc(r.org)}</b> asks for access to the Meta advertising assets of <b>${esc(biz)}</b>, used only for this business:</p>
<ul><li>View your ad accounts, campaigns, ad sets, ads, budgets and results (ads_read)</li><li>Create campaigns and change budgets, targeting and status (ads_management)</li><li>Publish posts to the Pages and Instagram accounts you choose (pages_manage_posts, instagram_content_publish)</li><li>See the Business Manager, Pages and Instagram accounts you choose (business_management, pages_show_list, pages_read_engagement, instagram_basic)</li></ul>
<p>Nothing is published or changed until a person with approval rights approves that exact change; only the approved change is sent. Meta shows you which accounts to share, and you can remove access at any time in your Facebook settings under Business Integrations.</p>
<p><a class="btn" href="https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${esc(q.toString())}">Continue with Facebook</a></p><small>Link valid until ${esc(new Date(r.expires_at).toUTCString())}.</small>`);
  });

  // Public: Meta redirects here. The state (single use, expiring) identifies the workspace and business.
  app.get('/api/meta/callback', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!cfg || !graph) return page(reply, 503, 'Meta is not set up', '<p>This server has no Meta app configured.</p>');
    const q = req.query as { code?: string; state?: string; error?: string; error_description?: string };
    const r = (await db.query(`UPDATE meta_auth_requests SET used_at = now() WHERE state_hash = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING org_id, business_id, created_by, via`, [hash(String(q.state ?? ''))])).rows[0];
    if (!r) return page(reply, 400, 'This link has expired or was already used', '<p>Start the connection again. Nothing was connected.</p>');
    const done = (ok: boolean, title: string, msg: string) => (r.via === 'staff'
      ? reply.redirect(`/meta?${new URLSearchParams(ok ? { connected: '1' } : { error: msg })}`)
      : page(reply, ok ? 200 : 400, title, `<p>${esc(msg)}</p>`));
    if (q.error || !q.code) return done(false, 'Access was not granted', 'Access was not granted on Facebook, so nothing was connected.');
    try {
      const short = await graph('GET', 'oauth/access_token', { client_id: cfg.appId, client_secret: cfg.appSecret, redirect_uri: redirectUri(), code: q.code });
      const long = await graph('GET', 'oauth/access_token', { grant_type: 'fb_exchange_token', client_id: cfg.appId, client_secret: cfg.appSecret, fb_exchange_token: short.access_token });
      const token: string = long.access_token;
      const v = await verify(token);
      const missing = REQUIRED.filter((s) => !v.scopes.includes(s));
      if (missing.length) return done(false, 'Permission missing', `Meta did not grant ${missing.join(', ')}, which is needed to read ad accounts. Nothing was connected; try again and allow it.`);
      const me = await graph('GET', 'me', { fields: 'id,name' }, token);
      const n = await withTenant(db, r.org_id, async (tx) => {
        const b = (await tx.query('SELECT name FROM businesses WHERE id = $1 AND archived_at IS NULL', [r.business_id])).rows[0];
        if (!b) throw new MetaError(0, 'The business no longer exists');
        const old = (await tx.query('SELECT meta_user_id FROM meta_connections WHERE business_id = $1', [r.business_id])).rows[0];
        if (old && old.meta_user_id !== String(me.id)) await tx.query('DELETE FROM meta_assets WHERE business_id = $1', [r.business_id]); // a different person's assets
        await tx.query(`INSERT INTO meta_connections (org_id, business_id, meta_user_id, meta_user_name, token_enc, token_expires_at, scopes, status, connected_via, connected_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9) ON CONFLICT (business_id) DO UPDATE SET meta_user_id = EXCLUDED.meta_user_id, meta_user_name = EXCLUDED.meta_user_name,
          token_enc = EXCLUDED.token_enc, token_expires_at = EXCLUDED.token_expires_at, scopes = EXCLUDED.scopes, status = 'active', last_error = NULL, last_checked_at = now(),
          connected_via = EXCLUDED.connected_via, connected_by = EXCLUDED.connected_by, created_at = now()`,
        [r.org_id, r.business_id, String(me.id), String(me.name ?? ''), encrypt(cfg.key, token), v.expiresAt, v.scopes, r.via, r.via === 'staff' ? r.created_by : null]);
        const count = await syncAssets(tx, r.org_id, r.business_id, token);
        await tx.query('INSERT INTO meta_user_orgs (meta_user_id, org_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [String(me.id), r.org_id]);
        await audit(tx, r.org_id, r.via === 'staff' ? r.created_by : null, 'meta.connected', b.name, { via: r.via, metaUser: me.name, assets: count, scopes: v.scopes }, req.ip);
        return { business: b.name, count };
      });
      return done(true, 'Connected', `${n.business} is connected: ${n.count} ad account(s), Page(s) and Instagram account(s) were shared. The agency chooses which to use for this business; you can remove access at any time in your Facebook settings.`);
    } catch (e) {
      req.log.error(e);
      return done(false, 'Connection failed', `Meta did not confirm the connection (${e instanceof MetaError ? e.message : 'server error'}). Nothing was connected.`);
    }
  });

  // ---------- re-verify and refresh assets (permission monitoring) ----------
  app.post('/api/businesses/:id/meta/check', { preHandler: requirePerm('meta:manage'), schema: idParams, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = req.params as { id: string };
    return withToken(req, id, async (token, conn) => {
      const v = await verify(token);
      return tenant(req, async (tx) => {
        await tx.query('UPDATE meta_connections SET scopes = $2, token_expires_at = $3, last_checked_at = now(), last_error = NULL WHERE id = $1', [conn.id, v.scopes, v.expiresAt]);
        return { scopes: v.scopes, missingScopes: REQUIRED.filter((s) => !v.scopes.includes(s)), assets: await syncAssets(tx, req.auth.orgId!, id, token) };
      });
    });
  });

  // ---------- choose which shared assets this business uses ----------
  app.put('/api/businesses/:id/meta/assets', {
    preHandler: requirePerm('meta:manage'),
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['linked'], properties: { linked: { type: 'array', maxItems: 500, uniqueItems: true, items: uuid } } } },
  }, async (req) => tenant(req, async (tx) => {
    const { id } = req.params as { id: string };
    const { linked } = req.body as { linked: string[] };
    const ok = (await tx.query('SELECT count(*)::int AS n FROM meta_assets WHERE id = ANY($1) AND business_id = $2 AND available', [linked, id])).rows[0].n;
    if (ok !== linked.length) throw new HttpError(400, 'Choose assets shared with this business’s connection');
    const names = (await tx.query('UPDATE meta_assets SET linked = (id = ANY($1)) WHERE business_id = $2 RETURNING name, linked', [linked, id])).rows.filter((r) => r.linked).map((r) => r.name);
    await audit(tx, req.auth.orgId!, req.auth.userId, 'meta.assets_linked', null, { businessId: id, linked: names }, req.ip);
    return { linked: linked.length };
  }));

  // ---------- disconnect: revoke at Meta (best effort), then delete the token and assets ----------
  app.delete('/api/businesses/:id/meta', { preHandler: requirePerm('meta:manage'), schema: idParams }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const conn = await tenant(req, async (tx) => (await tx.query('SELECT meta_user_id, meta_user_name, token_enc FROM meta_connections WHERE business_id = $1', [id])).rows[0]);
    if (!conn) throw new HttpError(404, 'No Meta connection');
    let revoked = false;
    if (cfg && graph && conn.token_enc) { try { await graph('DELETE', `${conn.meta_user_id}/permissions`, {}, decrypt(cfg.key, conn.token_enc)); revoked = true; } catch (e) { req.log.warn(e); } }
    await tenant(req, async (tx) => {
      await tx.query('DELETE FROM meta_assets WHERE business_id = $1', [id]);
      await tx.query('DELETE FROM meta_connections WHERE business_id = $1', [id]);
      await audit(tx, req.auth.orgId!, req.auth.userId, 'meta.disconnected', conn.meta_user_name, { businessId: id, revokedAtMeta: revoked }, req.ip);
    });
    return reply.send({ revokedAtMeta: revoked });
  });

  // ---------- actual campaign data (live from Meta, linked ad accounts only) ----------
  const cache = new Map<string, { at: number; data: unknown }>(); // shortcut: per-process 5-minute cache; Stage 13 stores snapshots
  app.get('/api/businesses/:id/meta/objects', {
    preHandler: requirePerm('business:read'), config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { ...idParams, querystring: { type: 'object', additionalProperties: false, required: ['account', 'level'], properties: {
      account: uuid, level: { type: 'string', enum: Object.keys(LEVELS) }, range: { type: 'string', enum: RANGES, default: 'last_7d' },
      parent: { type: 'string', pattern: '^[0-9]{1,30}$' }, fresh: { type: 'boolean' },
    } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { account: string; level: keyof typeof LEVELS; range: string; parent?: string; fresh?: boolean };
    const acc = await tenant(req, async (tx) => (await tx.query(`SELECT meta_id, name, details FROM meta_assets WHERE id = $1 AND business_id = $2 AND type = 'ad_account' AND linked AND available`, [q.account, id])).rows[0]);
    if (!acc) throw new HttpError(404, 'Ad account is not linked to this business');
    const key = `${id}:${acc.meta_id}:${q.level}:${q.range}:${q.parent ?? ''}`;
    const hit = cache.get(key);
    if (hit && !q.fresh && Date.now() - hit.at < 300e3) return hit.data;
    const currency: string = acc.details.currency ?? '';
    const parentField = q.level === 'adset' ? 'campaign.id' : 'adset.id';
    const rows = await withToken(req, id, async (token) => (await graph!('GET', `${acc.meta_id}/${LEVELS[q.level]}`, {
      fields: `id,name,status,effective_status,${q.level === 'campaign' ? 'objective,' : ''}${q.level !== 'ad' ? 'daily_budget,lifetime_budget,' : ''}insights.date_preset(${q.range}){${INSIGHT_FIELDS}}`,
      limit: '100', ...(q.parent && q.level !== 'campaign' ? { filtering: JSON.stringify([{ field: parentField, operator: 'EQUAL', value: q.parent }]) } : {}),
    }, token)).data ?? []);
    const data = { account: { name: acc.name, currency }, range: q.range, fetchedAt: new Date().toISOString(), rows: rows.map((o: any) => ({
      id: String(o.id), name: o.name, status: o.effective_status ?? o.status, objective: o.objective ?? null,
      dailyBudget: budget(o.daily_budget, currency), lifetimeBudget: budget(o.lifetime_budget, currency), metrics: mapInsights(o.insights?.data?.[0]),
    })) };
    cache.set(key, { at: Date.now(), data });
    return data;
  });

  // ---------- Meta app callbacks (configured in the Meta app dashboard; required for App Review) ----------
  const forUser = async (metaUserId: string, fn: (tx: Tx, orgId: string) => Promise<unknown>) => {
    const orgs = (await db.query('SELECT org_id FROM meta_user_orgs WHERE meta_user_id = $1', [metaUserId])).rows;
    for (const { org_id } of orgs) await withTenant(db, org_id, (tx) => fn(tx, org_id));
  };
  app.post('/api/meta/deauthorize', async (req, reply) => {
    const data = cfg && parseSignedRequest((req.body as any)?.signed_request, cfg.appSecret);
    if (!data) return reply.status(400).send({ error: 'Invalid signed_request' });
    await forUser(String(data.user_id), async (tx, orgId) => {
      const n = (await tx.query(`UPDATE meta_connections SET status = 'revoked', token_enc = NULL, last_error = 'Access removed on Facebook', last_checked_at = now() WHERE meta_user_id = $1`, [String(data.user_id)])).rowCount;
      if (n) await audit(tx, orgId, null, 'meta.deauthorized', null, { connections: n }, null);
    });
    return { ok: true };
  });
  app.post('/api/meta/data-deletion', async (req, reply) => {
    const data = cfg && parseSignedRequest((req.body as any)?.signed_request, cfg.appSecret);
    if (!data) return reply.status(400).send({ error: 'Invalid signed_request' });
    const uid = String(data.user_id);
    await forUser(uid, async (tx, orgId) => {
      const biz = (await tx.query('DELETE FROM meta_connections WHERE meta_user_id = $1 RETURNING business_id', [uid])).rows.map((r) => r.business_id);
      if (biz.length) { await tx.query('DELETE FROM meta_assets WHERE business_id = ANY($1)', [biz]); await audit(tx, orgId, null, 'meta.data_deleted', null, { connections: biz.length }, null); }
    });
    await db.query('DELETE FROM meta_user_orgs WHERE meta_user_id = $1', [uid]);
    const code = randomBytes(12).toString('hex');
    await db.query('INSERT INTO meta_deletions (code) VALUES ($1)', [code]);
    return { url: `${cfg!.publicUrl}/api/meta/deletion-status?code=${code}`, confirmation_code: code };
  });
  app.get('/api/meta/deletion-status', async (req, reply) => {
    const r = (await db.query('SELECT created_at FROM meta_deletions WHERE code = $1', [String((req.query as { code?: string }).code ?? '')])).rows[0];
    return r ? page(reply, 200, 'Data deleted', `<p>Your Meta access token and the list of your shared accounts were deleted on ${esc(new Date(r.created_at).toUTCString())}.</p>`)
      : page(reply, 404, 'Unknown request', '<p>No deletion request with this code.</p>');
  });
}
