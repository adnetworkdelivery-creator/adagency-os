import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { creativeLearnings } from '../server/analytics.ts';
import { MetaError, type MetaConfig, type MetaGraph } from '../server/meta.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const cfg: MetaConfig = { appId: '111', appSecret: 'app-secret', publicUrl: 'https://agency.test', key: randomBytes(32) };
const today = new Date().toISOString().slice(0, 10);
const ago = (k: number) => new Date(Date.parse(today) - k * 864e5).toISOString().slice(0, 10);

// Three ads over 14 days: a1 strong, a2 spends without results, a3's CTR halves in the last week.
const ad = (k: number, id: string, adset: string, spend: number, clicks: number, purchases: number) => ({
  date_start: ago(k), date_stop: ago(k), campaign_id: 'c1', campaign_name: 'Holiday', adset_id: adset, adset_name: `Set ${adset}`, ad_id: id, ad_name: `Ad ${id}`,
  spend: String(spend), impressions: '2000', reach: '1500', clicks: String(clicks),
  ...(purchases ? { actions: [{ action_type: 'purchase', value: String(purchases) }], action_values: [{ action_type: 'purchase', value: String(purchases * 250) }] } : {}),
});
const adRows = Array.from({ length: 14 }, (_, k) => [ad(k, '201', '301', 100, 60, 2), ad(k, '202', '302', 100, 10, 0), ad(k, '203', '302', 50, k < 7 ? 30 : 60, 1)]).flat();
const calls: { path: string; params: Record<string, string> }[] = [];
const live: Record<string, any> = {
  301: { id: '301', name: 'Set 301', account_id: '1', status: 'ACTIVE', campaign_id: 'c1', daily_budget: '10000' },
  202: { id: '202', name: 'Ad 202', account_id: '1', status: 'ACTIVE', campaign_id: 'c1', adset_id: '302' },
};
const graph: MetaGraph = async (method, path, params) => {
  calls.push({ path, params });
  if (path === 'oauth/access_token') return { access_token: params.code ? 'SHORT' : 'LONG' };
  if (path === 'debug_token') return { data: { is_valid: true, app_id: '111', scopes: ['ads_read', 'ads_management', 'business_management'], expires_at: 0, data_access_expires_at: 0 } };
  if (path === 'me') return { id: '9001', name: 'Owner' };
  if (path === 'me/adaccounts') return { data: [{ id: 'act_1', account_id: '1', name: 'Easy Buy ZA', currency: 'ZAR', account_status: 1 }] };
  if (path === 'me/accounts') return { data: [] };
  if (path === 'act_1/insights' && params.level === 'ad') return params.after ? { data: adRows.slice(21) } : { data: adRows.slice(0, 21), paging: { cursors: { after: 'p2' }, next: 'x' } };
  if (path === 'act_1/insights' && params.breakdowns) return { data: [
    { age: '25-34', gender: 'female', spend: '1200', impressions: '9000', clicks: '400', actions: [{ action_type: 'purchase', value: '18' }] },
    { age: '25-34', gender: 'male', spend: '550', impressions: '12000', clicks: '70', actions: [{ action_type: 'purchase', value: '3' }] }] };
  if (path === 'act_1/insights') return { data: Array.from({ length: 14 }, (_, k) => ({ date_start: ago(k), spend: '250', impressions: '6000', reach: '4000', clicks: k < 7 ? '100' : '130',
    actions: [{ action_type: 'purchase', value: '3' }], action_values: [{ action_type: 'purchase', value: '750' }] })) };
  if (live[path] && method === 'GET') return live[path];
  throw new MetaError(100, `unexpected ${method} ${path}`);
};

let app: Awaited<ReturnType<typeof buildApp>>;
before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { openRegistration: true, ai: null, meta: { cfg, graph } });
});
after(async () => { await app.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object) {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : res.body };
}
const register = async (email: string) => {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, name: email.split('@')[0], password: 'correct-horse-1', workspaceName: 'ws' } });
  return `sid=${(res.cookies as any[]).find((c) => c.name === 'sid').value}`;
};
let owner: string, outsider: string, orgId: string, biz: string, acct: string;

test('setup: a business with a linked ad account', async () => {
  owner = await register('o@a.test'); outsider = await register('x@a.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  const url = (await call('POST', `/api/businesses/${biz}/meta/authorize`, owner, { via: 'staff' })).body.url;
  await call('GET', `/api/meta/callback?code=c&state=${new URL(url).searchParams.get('state')}`);
  acct = (await call('GET', `/api/businesses/${biz}/meta`, owner)).body.assets.find((a: any) => a.metaId === 'act_1').id;
  assert.equal((await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [acct] })).status, 200);
});

test('a sync stores daily actual results from every page, and re-syncing replaces them', async () => {
  const before = (await call('GET', `/api/businesses/${biz}/analytics?account=${acct}&days=7`, owner)).body;
  assert.equal(before.total.spend, 0); assert.deepEqual(before.findings, []);
  for (let i = 0; i < 2; i++) {
    const r = await call('POST', `/api/businesses/${biz}/analytics/sync`, owner, { account: acct, days: 7 });
    assert.equal(r.status, 200); assert.equal(r.body.rows, 42 + 14); assert.equal(r.body.since, ago(13));
  }
  assert.ok(calls.some((c) => c.params.after === 'p2'));
  const n = await withTenant(db, orgId, async (tx) => (await tx.query('SELECT count(*)::int AS n FROM insight_daily')).rows[0].n);
  assert.equal(n, 56);
});

test('the report shows totals against the previous period, comparisons and rule-based findings', async () => {
  const r = (await call('GET', `/api/businesses/${biz}/analytics?account=${acct}&days=7`, owner)).body;
  assert.equal(r.currency, 'ZAR'); assert.equal(r.since, ago(6));
  assert.equal(r.total.spend, 1750); assert.equal(r.total.clicks, 700); assert.equal(r.total.conversions, 21);
  assert.equal(r.total.roas, 3); assert.equal(r.previous.clicks, 910);
  assert.equal(r.daily.length, 7); assert.equal(r.daily[0].reach, 4000);
  assert.equal(r.campaigns.length, 1); assert.equal(r.adsets.length, 2); assert.equal(r.ads.length, 3);
  assert.equal(r.ads.find((a: any) => a.id === '202').conversions, 0);
  const f = (type: string, adId?: string) => r.findings.filter((x: any) => x.type === type && (!adId || x.adId === adId));
  assert.equal(f('underperforming', '202')[0].severity, 'high');
  assert.deepEqual(f('underperforming', '202')[0].action, { kind: 'status', objectId: '202', status: 'PAUSED', label: 'Request approval to pause this ad' });
  assert.equal(f('strong', '201').length, 1);
  assert.equal(f('fatigue', '203').length, 1); assert.match(f('fatigue', '203')[0].evidence, /3\.00 % → 1\.50 %/);
  assert.equal(f('budget').find((x: any) => x.action.objectId === '301').action.budgetChangePercent, 20);
  assert.equal(f('budget').find((x: any) => x.action.objectId === '302').action.budgetChangePercent, -20);
  assert.match(f('audience')[0].title, /male 25-34 responds poorly/);
  assert.equal(f('tracking').length, 0);
});

test('findings become approval requests; ads can only be paused or deleted', async () => {
  const b = await call('POST', `/api/businesses/${biz}/approvals`, owner, { kind: 'budget', account: acct, objectId: '301', budgetChangePercent: 20 });
  assert.equal(b.status, 201);
  const get = (id: string) => call('GET', `/api/approvals/${id}`, owner).then((r) => r.body);
  assert.deepEqual((await get(b.body.id)).summary.changes[0], { label: 'Daily budget', from: 'ZAR 100.00', to: 'ZAR 120.00' });
  const p = await call('POST', `/api/businesses/${biz}/approvals`, owner, { kind: 'status', account: acct, objectId: '202', status: 'PAUSED' });
  assert.equal(p.status, 201); assert.equal((await get(p.body.id)).summary.action, 'Pause this ad');
  assert.equal((await call('POST', `/api/businesses/${biz}/approvals`, owner, { kind: 'budget', account: acct, objectId: '202', budgetChangePercent: 20 })).status, 400);
});

test('results feed the creative briefs; other workspaces and the AI analyst are kept out', async () => {
  const learn = await withTenant(db, orgId, (tx) => creativeLearnings(tx, biz));
  assert.equal(learn!.best[0].ad, 'Ad 201'); assert.equal(learn!.worst[0].ad, 'Ad 202');
  assert.equal((await call('GET', `/api/businesses/${biz}/analytics?account=${acct}&days=7`, outsider)).status, 404);
  assert.equal((await call('POST', `/api/businesses/${biz}/analytics/sync`, outsider, { account: acct, days: 7 })).status, 404);
  assert.equal((await call('POST', `/api/businesses/${biz}/analytics/ai`, owner, { account: acct, days: 7 })).status, 503); // no API key
});
