import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { budget, decrypt, mapInsights, MetaError, type MetaConfig, type MetaGraph } from '../server/meta.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const cfg: MetaConfig = { appId: '111', appSecret: 'app-secret', publicUrl: 'https://agency.test', key: randomBytes(32) };

// Fake Graph API: answers by path; the real one needs an app and network.
const calls: { method: string; path: string; params: Record<string, string>; token?: string }[] = [];
let debug: any, me = { id: '9001', name: 'Thandi Client' }, insightsError: MetaError | null = null;
const graph: MetaGraph = async (method, path, params, token) => {
  calls.push({ method, path, params, token });
  if (path === 'oauth/access_token') return { access_token: params.code ? 'SHORT' : 'LONG-TOKEN-SECRET' };
  if (path === 'debug_token') return { data: debug };
  if (path === 'me') return me;
  if (path === 'me/adaccounts') return { data: [{ id: 'act_1', account_id: '1', name: 'Easy Buy ZA', currency: 'ZAR', account_status: 1 }, { id: 'act_2', account_id: '2', name: 'Personal', currency: 'JPY', account_status: 1 }] };
  if (path === 'me/accounts') return { data: [{ id: 'p1', name: 'Easy Buy Page', tasks: ['ADVERTISE'], instagram_business_account: { id: 'ig1', username: 'easybuy' } }] };
  if (path === 'act_1/campaigns') {
    if (insightsError) throw insightsError;
    return { data: [{ id: '42', name: 'Holiday TVs', status: 'ACTIVE', effective_status: 'ACTIVE', objective: 'OUTCOME_SALES', daily_budget: '15000',
      insights: { data: [{ spend: '1200.50', reach: '30000', impressions: '52000', clicks: '800', ctr: '1.53', cpc: '1.5', cpm: '23.08',
        actions: [{ action_type: 'purchase', value: '12' }, { action_type: 'omni_purchase', value: '12' }], action_values: [{ action_type: 'omni_purchase', value: '95988' }],
        purchase_roas: [{ action_type: 'omni_purchase', value: '79.95' }] }] } },
      { id: '43', name: 'Draft', status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' }] };
  }
  if (method === 'DELETE') return { success: true };
  throw new MetaError(100, `unexpected ${path}`);
};
const valid = () => ({ is_valid: true, app_id: '111', scopes: ['ads_read', 'business_management', 'pages_show_list'], expires_at: Math.floor(Date.now() / 1000) + 60 * 86400, data_access_expires_at: 0 });

let app: Awaited<ReturnType<typeof buildApp>>, off: Awaited<ReturnType<typeof buildApp>>;
before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { openRegistration: true, ai: null, meta: { cfg, graph } });
  off = await buildApp(db, { openRegistration: true, ai: null, meta: null });
});
after(async () => { await app.close(); await off.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object, a = app) {
  const res = await a.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : res.body, headers: res.headers, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
const stateOf = (url: string) => new URL(url).searchParams.get('state')!;
const signed = (payload: object, secret = cfg.appSecret) => {
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${createHmac('sha256', secret).update(p).digest('base64url')}.${p}`;
};
const form = (url: string, body: string) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: body });

let owner: string, editor: string, outsider: string, orgId: string, biz: string, other: string;

test('setup', async () => {
  owner = await register('o@m.test'); editor = await register('e@m.test'); outsider = await register('x@m.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'e@m.test', role: 'editor' });
  await call('POST', '/api/workspaces/switch', editor, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
});

test('helpers: budgets in minor units, insights mapped, missing metrics stay null', () => {
  assert.equal(budget('15000', 'ZAR'), 150); assert.equal(budget('15000', 'JPY'), 15000); assert.equal(budget(undefined, 'ZAR'), null);
  const m = mapInsights({ spend: '10', actions: [{ action_type: 'purchase', value: '2' }, { action_type: 'omni_purchase', value: '2' }], action_values: [{ action_type: 'purchase', value: '50' }] })!;
  assert.deepEqual([m.spend, m.purchases, m.purchaseValue, m.roas, m.reach, m.leads], [10, 2, 50, 5, null, null]);
  assert.equal(mapInsights(undefined), null);
});

test('not configured: honest status, no connect', async () => {
  const s = await call('GET', `/api/businesses/${biz}/meta`, owner, undefined, off);
  assert.equal(s.body.configured, false); assert.equal(s.body.connection, null);
  assert.equal((await call('POST', `/api/businesses/${biz}/meta/authorize`, owner, { via: 'staff' }, off)).status, 503);
  assert.equal((await call('GET', '/api/integrations', owner, undefined, off)).body.meta.configured, false);
});

test('staff connect: consent page, code exchange, verification, encrypted token, assets', async () => {
  assert.equal((await call('POST', `/api/businesses/${biz}/meta/authorize`, editor, { via: 'staff' })).status, 403);
  const a = await call('POST', `/api/businesses/${biz}/meta/authorize`, owner, { via: 'staff' });
  assert.equal(a.status, 200); assert.match(a.body.url, /^https:\/\/agency\.test\/api\/meta\/authorize\?state=/);
  const state = stateOf(a.body.url);
  const consent = await call('GET', `/api/meta/authorize?state=${state}`);
  assert.equal(consent.status, 200); assert.match(consent.body, /approves that exact change/); assert.match(consent.body, /Easy Buy/);
  const fb = new URL(consent.body.match(/href="([^"]+)"/)[1].replace(/&#38;/g, '&'));
  assert.equal(fb.hostname, 'www.facebook.com'); assert.equal(fb.searchParams.get('client_id'), '111');
  assert.equal(fb.searchParams.get('redirect_uri'), 'https://agency.test/api/meta/callback'); assert.match(fb.searchParams.get('scope')!, /ads_read/);
  assert.doesNotMatch(consent.body, /app-secret/);

  debug = valid();
  const cb = await call('GET', `/api/meta/callback?code=abc&state=${state}`);
  assert.equal(cb.status, 302); assert.equal(cb.headers.location, '/meta?connected=1');
  assert.ok(calls.some((c) => c.path === 'oauth/access_token' && c.params.code === 'abc' && c.params.redirect_uri === 'https://agency.test/api/meta/callback'));
  assert.ok(calls.some((c) => c.path === 'oauth/access_token' && c.params.fb_exchange_token === 'SHORT'));
  assert.equal((await call('GET', `/api/meta/callback?code=abc&state=${state}`)).status, 400); // single use

  const s = (await call('GET', `/api/businesses/${biz}/meta`, editor)).body;
  assert.equal(s.connection.status, 'active'); assert.equal(s.connection.metaUserName, 'Thandi Client'); assert.deepEqual(s.connection.missingScopes, []);
  assert.deepEqual(s.assets.map((x: any) => `${x.type}:${x.metaId}:${x.linked}`).sort(), ['ad_account:act_1:false', 'ad_account:act_2:false', 'instagram:ig1:false', 'page:p1:false']);
  assert.ok(!JSON.stringify(s).includes('LONG-TOKEN'));
  const row = await withTenant(db, orgId, async (tx) => (await tx.query('SELECT token_enc FROM meta_connections')).rows[0]);
  assert.ok(!row.token_enc.includes('LONG-TOKEN')); assert.equal(decrypt(cfg.key, row.token_enc), 'LONG-TOKEN-SECRET');
  assert.equal((await call('GET', `/api/businesses/${other}/meta`, owner)).body.connection, null); // other business stays unconnected
  assert.equal((await call('GET', '/api/integrations', owner)).body.meta.activeConnections, 1);
});

test('refused, wrong app, missing permission and expired links connect nothing', async () => {
  const start = async () => stateOf((await call('POST', `/api/businesses/${other}/meta/authorize`, owner, { via: 'staff' })).body.url);
  assert.match((await call('GET', `/api/meta/callback?error=access_denied&state=${await start()}`)).headers.location as string, /error=/);
  debug = { ...valid(), app_id: '999' };
  assert.match((await call('GET', `/api/meta/callback?code=x&state=${await start()}`)).headers.location as string, /error=/);
  debug = { ...valid(), scopes: ['pages_show_list'] };
  assert.match(decodeURIComponent((await call('GET', `/api/meta/callback?code=x&state=${await start()}`)).headers.location as string), /ads_read/);
  assert.equal((await call('GET', `/api/meta/callback?code=x&state=forged`)).status, 400);
  const st = await start();
  await db.query("UPDATE meta_auth_requests SET expires_at = now() - interval '1 minute'");
  assert.equal((await call('GET', `/api/meta/callback?code=x&state=${st}`)).status, 400);
  assert.equal((await call('GET', `/api/businesses/${other}/meta`, owner)).body.connection, null);
});

test('client invite: the client authorises their own assets without an account', async () => {
  const a = await call('POST', `/api/businesses/${other}/meta/authorize`, owner, { via: 'client' });
  assert.ok(new Date(a.body.expiresAt).getTime() > Date.now() + 6 * 86400e3);
  debug = valid(); me = { id: '7777', name: 'Other Owner' };
  const cb = await call('GET', `/api/meta/callback?code=c&state=${stateOf(a.body.url)}`);
  assert.equal(cb.status, 200); assert.match(cb.body, /Other is connected/);
  const s = (await call('GET', `/api/businesses/${other}/meta`, owner)).body;
  assert.equal(s.connection.connectedVia, 'client'); assert.equal(s.connection.metaUserName, 'Other Owner');
  me = { id: '9001', name: 'Thandi Client' };
});

test('linking assets and reading actual campaigns', async () => {
  const assets = (await call('GET', `/api/businesses/${biz}/meta`, owner)).body.assets;
  const act1 = assets.find((x: any) => x.metaId === 'act_1').id, foreign = (await call('GET', `/api/businesses/${other}/meta`, owner)).body.assets[0].id;
  assert.equal((await call('GET', `/api/businesses/${biz}/meta/objects?account=${act1}&level=campaign`, owner)).status, 404); // not linked yet
  assert.equal((await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [foreign] })).status, 400);
  assert.equal((await call('PUT', `/api/businesses/${biz}/meta/assets`, editor, { linked: [act1] })).status, 403);
  assert.equal((await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [act1] })).status, 200);

  const r = await call('GET', `/api/businesses/${biz}/meta/objects?account=${act1}&level=campaign&range=last_30d`, editor);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [c, draft] = r.body.rows;
  assert.deepEqual([c.dailyBudget, c.metrics.spend, c.metrics.purchases, c.metrics.roas, c.metrics.ctr], [150, 1200.5, 12, 79.95, 1.53]);
  assert.equal(draft.metrics, null); // no delivery: no numbers invented
  const sent = calls.findLast((x) => x.path === 'act_1/campaigns')!;
  assert.equal(sent.token, 'LONG-TOKEN-SECRET'); assert.match(sent.params.fields, /date_preset\(last_30d\)/);
  const adsets = await call('GET', `/api/businesses/${biz}/meta/objects?account=${act1}&level=adset&parent=42`, editor);
  assert.equal(adsets.status, 502); // the fake has no ad sets; the filter is what matters
  assert.match(calls.findLast((x) => x.path === 'act_1/adsets')!.params.filtering, /campaign\.id.*42/);
  assert.equal((await call('GET', `/api/businesses/${biz}/meta/objects?account=${act1}&level=adset&parent=42;DROP`, editor)).status, 400);
  assert.equal((await call('GET', `/api/businesses/${biz}/meta/objects?account=${act1}&level=campaign`, outsider)).status, 404);
});

test('an invalid token marks the connection expired', async () => {
  const act1 = (await call('GET', `/api/businesses/${biz}/meta`, owner)).body.assets.find((x: any) => x.metaId === 'act_1').id;
  insightsError = new MetaError(190, 'Error validating access token');
  const r = await call('GET', `/api/businesses/${biz}/meta/objects?account=${act1}&level=campaign&range=today`, owner);
  assert.equal(r.status, 409); assert.match(r.body.error, /Reconnect/);
  assert.equal((await call('GET', `/api/businesses/${biz}/meta`, owner)).body.connection.status, 'expired');
  insightsError = null;
  assert.equal((await call('POST', `/api/businesses/${biz}/meta/check`, owner)).status, 409);
});

test('Meta callbacks: signed deauthorisation and data deletion; forged ones rejected', async () => {
  assert.equal((await form('/api/meta/deauthorize', `signed_request=${signed({ algorithm: 'HMAC-SHA256', user_id: '7777' }, 'wrong')}`)).statusCode, 400);
  assert.equal((await form('/api/meta/deauthorize', `signed_request=${signed({ algorithm: 'HMAC-SHA256', user_id: '7777' })}`)).statusCode, 200);
  const s = (await call('GET', `/api/businesses/${other}/meta`, owner)).body.connection;
  assert.equal(s.status, 'revoked');
  assert.equal((await withTenant(db, orgId, (tx) => tx.query("SELECT token_enc FROM meta_connections WHERE meta_user_id = '7777'"))).rows[0].token_enc, null);
  const del = await form('/api/meta/data-deletion', `signed_request=${signed({ algorithm: 'HMAC-SHA256', user_id: '7777' })}`);
  assert.equal(del.statusCode, 200);
  const { url, confirmation_code } = del.json();
  assert.ok(confirmation_code); assert.match(url, /deletion-status\?code=/);
  assert.equal((await call('GET', `/api/businesses/${other}/meta`, owner)).body.connection, null);
  assert.equal((await call('GET', `/api/meta/deletion-status?code=${confirmation_code}`)).status, 200);
});

test('disconnect revokes at Meta and deletes token and assets', async () => {
  debug = valid();
  const st = stateOf((await call('POST', `/api/businesses/${biz}/meta/authorize`, owner, { via: 'staff' })).body.url);
  await call('GET', `/api/meta/callback?code=again&state=${st}`); // reconnect after expiry keeps the links
  assert.ok((await call('GET', `/api/businesses/${biz}/meta`, owner)).body.assets.some((x: any) => x.linked));
  assert.equal((await call('DELETE', `/api/businesses/${biz}/meta`, editor)).status, 403);
  const d = await call('DELETE', `/api/businesses/${biz}/meta`, owner);
  assert.equal(d.body.revokedAtMeta, true);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '9001/permissions'));
  const s = (await call('GET', `/api/businesses/${biz}/meta`, owner)).body;
  assert.equal(s.connection, null); assert.deepEqual(s.assets, []);
  assert.ok((await call('GET', '/api/audit', owner)).body.some((e: any) => e.action === 'meta.disconnected'));
});
