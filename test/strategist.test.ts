import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import type { AiCall } from '../server/creative.ts';
import { sanitizeStrategy } from '../server/strategist.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;
let noAi: Awaited<ReturnType<typeof buildApp>>;
const calls: Parameters<AiCall>[0][] = [];
let next: { text: string; refused?: boolean } = { text: '{}' };
const fakeAi: AiCall = async (req) => { calls.push(req); return { text: next.text, model: 'claude-opus-5-5', inputTokens: 5000, outputTokens: 4000, refused: !!next.refused }; };

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { openRegistration: true, ai: fakeAi });
  noAi = await buildApp(db, { openRegistration: true, ai: null });
});
after(async () => { await app.close(); await noAi.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object, a = app) {
  const res = await a.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, body: res.body ? res.json() : null, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;

const poster = (o: object = {}) => ({ name: 'Price punch', rationale: 'r', layout: 'bold', background: 'rays', headline: 'Big screen, small price', subheadline: '', offer: 'Save R2 000', cta: 'Shop now', primary: '#E30613', accent: '#FFD400', badge: 'burst', uppercase: true, ...o });
const plan = (o: object = {}) => ({
  summary: 'Sell the 55" TV to families before the holidays.',
  research: { positioning: 'Affordable big-screen TVs', customerNeeds: ['A big screen for movie night'], differentiators: ['Now R7 999,99', 'Rated #1 by 90% of buyers'], risks: [] },
  objective: 'sales', objectiveReason: 'Online shop with prices.',
  audiences: [{ name: 'Young families', description: 'd', ageMin: 10, ageMax: 99, gender: 'robot', locations: 'Gauteng', interests: ['Home cinema', 'Television'], reason: 'r' }],
  angles: [{ name: 'Price', message: 'Save R2 000 on a 55" screen' }, { name: 'Fake', message: '50% off today only' }],
  copy: { primaryTexts: ['Movie night, upgraded. Samsung 55" TV for R7 999.99.', 'Only 3 left!'], headlines: ['Save R2 000', 'Big screen, small price', 'x'.repeat(60)], descriptions: ['Free delivery'], ctas: ['SHOP_NOW', 'BUY_IT', 'SHOP_NOW'] },
  posters: [poster(), poster({ name: 'Fake', headline: '70% off everything' }), poster({ name: 'Bad offer', offer: 'Save R5 000', subheadline: 'Was R9 999' })],
  video: { recommended: true, style: 'warp', hook: 'Movie night, upgraded', reason: 'Has clips' },
  placements: ['ig_feed', 'ig_reels', 'moon'], budgetNote: 'Estimate: start around R150 per day.', testPlan: 'Test price vs lifestyle.',
  kpis: [{ metric: 'ROAS', why: 'Sales objective' }], assumptions: ['No budget given'], ...o,
});

let owner: string, viewer: string, outsider: string, biz: string, other: string, product: string, otherProduct: string;
const req = (o: object = {}) => ({ productId: product, instruction: 'Create a holiday campaign for this TV', ...o });

test('setup', async () => {
  owner = await register('o@s.test'); viewer = await register('v@s.test'); outsider = await register('x@s.test');
  const orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'v@s.test', role: 'viewer' });
  await call('POST', '/api/workspaces/switch', viewer, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy', currency: 'ZAR', brand: { colors: [{ name: 'Red', hex: '#E30613' }] }, adPreferences: { audience: 'Families', objective: 'sales' } })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
  product = (await call('POST', `/api/businesses/${biz}/products`, owner, { name: 'Samsung 55" TV', price: 7999.99, compareAtPrice: 9999, offer: 'Save R2 000' })).body.id;
  otherProduct = (await call('POST', `/api/businesses/${other}/products`, owner, { name: 'Other thing' })).body.id;
  assert.ok(product && otherProduct);
});

test('sanitizer: enums, ages, invented numbers dropped, real price kept', () => {
  const brief = { product: { name: 'Samsung 55" TV', price: '7999.99', originalPrice: '9999.00', offer: 'Save R2 000' } };
  const s = sanitizeStrategy(plan(), brief, ['#E30613']);
  assert.deepEqual([s.audiences[0].ageMin, s.audiences[0].ageMax, s.audiences[0].gender], [18, 65, 'all']);
  assert.deepEqual(s.copy.primaryTexts, ['Movie night, upgraded. Samsung 55" TV for R7 999.99.']); // "3 left" invented
  assert.deepEqual(s.copy.headlines, ['Save R2 000', 'Big screen, small price', 'x'.repeat(40)]);
  assert.deepEqual(s.copy.ctas, ['SHOP_NOW']);
  assert.deepEqual(s.research.differentiators, ['Now R7 999,99']); // "#1 by 90%" invented
  assert.deepEqual(s.angles.map((a) => a.name), ['Price']);
  assert.deepEqual(s.posters.map((p) => p.name), ['Price punch', 'Bad offer']);
  assert.deepEqual([s.posters[1].offer, s.posters[1].subheadline], ['', 'Was R9 999']); // R5 000 invented, R9 999 is the real old price
  assert.equal(s.video.style, 'social');
  assert.deepEqual(s.placements, ['ig_feed', 'ig_reels']);
  assert.equal(sanitizeStrategy(null, {}, []).objective, 'traffic');
});

test('strategy: context sent once from saved data, plan stored, cost logged', async () => {
  next = { text: JSON.stringify(plan()) };
  const r = await call('POST', `/api/businesses/${biz}/strategies`, owner, req());
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.productName, 'Samsung 55" TV');
  assert.equal(r.body.costUsd, 0.1); // 5000 × $4/M + 4000 × $20/M
  assert.equal(r.body.plan.objective, 'sales');
  const text = (calls[0].content[0] as { text: string }).text;
  assert.match(text, /Families/); assert.match(text, /Save R2 000/); assert.match(text, /holiday campaign/); assert.match(text, /ig_reels/);
  assert.equal((await call('GET', '/api/integrations', owner)).body.aiMonthUsd, 0.1);
  assert.ok((await call('GET', '/api/audit', owner)).body.some((e: any) => e.action === 'ai.strategy_created'));
  // The next request carries the previous strategy as context.
  await call('POST', `/api/businesses/${biz}/strategies`, owner, req({ productId: null, instruction: 'Brand awareness', objective: 'awareness' }));
  assert.match((calls[1].content[0] as { text: string }).text, /Sell the 55\\" TV/);
  const listed = await call('GET', `/api/businesses/${biz}/strategies`, viewer);
  assert.equal(listed.body.length, 2);
  assert.equal((await call('GET', `/api/strategies/${r.body.id}`, viewer)).body.plan.summary, r.body.plan.summary);
  const ctx = await call('GET', `/api/businesses/${biz}/context`, viewer);
  assert.equal(ctx.body.products, 1); assert.equal(ctx.body.strategies, 2);
  assert.ok(ctx.body.gaps.includes('monthly budget') && !ctx.body.gaps.includes('target audience'));
});

test('outputs link only creatives of the same business', async () => {
  const st = (await call('GET', `/api/businesses/${biz}/strategies`, owner)).body[0].id;
  const doc = { background: { type: 'solid', color: '#FFFFFF' }, layers: [] };
  const mine = (await call('POST', `/api/businesses/${biz}/designs`, owner, { name: 'A', width: 1080, height: 1350, document: doc })).body.id;
  const theirs = (await call('POST', `/api/businesses/${other}/designs`, owner, { name: 'B', width: 1080, height: 1350, document: doc })).body.id;
  assert.ok(mine && theirs);
  assert.deepEqual((await call('POST', `/api/strategies/${st}/outputs`, owner, { designIds: [mine] })).body, { designIds: [mine], productionIds: [] });
  assert.equal((await call('POST', `/api/strategies/${st}/outputs`, owner, { designIds: [theirs] })).status, 400);
  assert.equal((await call('POST', `/api/strategies/${st}/outputs`, viewer, { designIds: [mine] })).status, 403);
  assert.deepEqual((await call('GET', `/api/strategies/${st}`, owner)).body.outputs.designIds, [mine]);
});

test('failures, permissions, isolation, unconfigured AI', async () => {
  next = { text: '', refused: true };
  const refused = await call('POST', `/api/businesses/${biz}/strategies`, owner, req());
  assert.equal(refused.status, 502); assert.match(refused.body.error, /declined/);
  next = { text: 'nope' };
  assert.equal((await call('POST', `/api/businesses/${biz}/strategies`, owner, req())).status, 502);
  assert.equal((await call('GET', `/api/businesses/${biz}/strategies`, owner)).body.length, 2); // failures store no strategy
  assert.equal((await call('POST', `/api/businesses/${biz}/strategies`, viewer, req())).status, 403);
  assert.equal((await call('POST', `/api/businesses/${biz}/strategies`, outsider, req())).status, 404);
  assert.equal((await call('POST', `/api/businesses/${biz}/strategies`, owner, req({ productId: otherProduct }))).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/strategies`, owner, req({ objective: 'world_domination' }))).status, 400);
  const st = (await call('GET', `/api/businesses/${biz}/strategies`, owner)).body[0].id;
  assert.equal((await call('GET', `/api/strategies/${st}`, outsider)).status, 404);
  assert.deepEqual((await call('GET', `/api/businesses/${biz}/strategies`, outsider)).body, []); // other workspace sees nothing
  const off = await call('POST', `/api/businesses/${biz}/strategies`, owner, req(), noAi);
  assert.equal(off.status, 503); assert.match(off.body.error, /ANTHROPIC_API_KEY/);
  assert.equal((await call('DELETE', `/api/strategies/${st}`, owner)).status, 204);
  assert.equal((await call('GET', `/api/strategies/${st}`, owner)).status, 404);
});
