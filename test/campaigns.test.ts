import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { canon, executeApproval, payloadHash } from '../server/campaigns.ts';
import { storeFile } from '../server/storage.ts';
import { MetaError, type MetaConfig, type MetaGraph } from '../server/meta.ts';

process.env.UPLOAD_DIR ??= mkdtempSync(join(tmpdir(), 'campaigns-'));
const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const cfg: MetaConfig = { appId: '111', appSecret: 'app-secret', publicUrl: 'https://agency.test', key: randomBytes(32) };

// Fake Graph API with one live campaign (42) and ad set (77) in act_1, and a campaign in someone else's account (99).
const calls: { method: string; path: string; params: Record<string, string>; file?: { field: string; path: string } }[] = [];
let scopes = ['ads_read', 'ads_management', 'business_management', 'pages_show_list'];
const live: Record<string, any> = {
  42: { id: '42', name: 'Holiday TVs', account_id: '1', status: 'ACTIVE', daily_budget: '15000' },
  77: { id: '77', name: 'Gauteng 25-45', account_id: '1', status: 'ACTIVE', campaign_id: '42', targeting: { geo_locations: { countries: ['ZA'], regions: [{ key: '1', name: 'Gauteng' }] }, age_min: 25, age_max: 45 } },
  99: { id: '99', name: 'Not ours', account_id: '5', status: 'ACTIVE', daily_budget: '1000' },
};
const graph: MetaGraph = async (method, path, params, token, file) => {
  calls.push({ method, path, params, file });
  if (path === 'oauth/access_token') return { access_token: params.code ? 'SHORT' : 'LONG' };
  if (path === 'debug_token') return { data: { is_valid: true, app_id: '111', scopes, expires_at: 0, data_access_expires_at: 0 } };
  if (path === 'me') return { id: '9001', name: 'Owner' };
  if (path === 'me/adaccounts') return { data: [{ id: 'act_1', account_id: '1', name: 'Easy Buy ZA', currency: 'ZAR', account_status: 1 }] };
  if (path === 'me/accounts') return { data: [{ id: 'p1', name: 'Easy Buy Page', instagram_business_account: { id: 'ig1', username: 'easybuy' } }] };
  if (path === 'search') return { data: [{ id: '6003', name: 'Television', audience_size_lower_bound: 1000, audience_size_upper_bound: 2000 }] };
  if (path === 'act_1/adimages') return { images: { [file!.path]: { hash: 'imghash' } } };
  if (path === 'act_1/advideos') return { id: 'vid1' };
  if (path === 'vid1') return { status: { video_status: 'ready' } };
  if (method === 'POST' && path.startsWith('act_1/')) return { id: { campaigns: 'c1', adsets: 's1', adcreatives: `cr${calls.length}`, ads: `a${calls.length}` }[path.slice(6)] };
  if (live[path] && method === 'GET') return live[path];
  if (live[path] && method === 'POST') { Object.assign(live[path], params); return { success: true }; }
  if (live[path] && method === 'DELETE') return { success: true };
  throw new MetaError(100, `unexpected ${method} ${path}`);
};
const meta = { cfg, graph, pollMs: 0 };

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
const connect = async (bizId: string) => {
  const url = (await call('POST', `/api/businesses/${bizId}/meta/authorize`, owner, { via: 'staff' })).body.url;
  await call('GET', `/api/meta/callback?code=c&state=${new URL(url).searchParams.get('state')}`);
};
const pending = async () => (await call('GET', `/api/businesses/${biz}/approvals`, owner)).body.filter((a: any) => a.status === 'pending');
const decide = async (id: string, cookie = owner, decision = 'approve') => {
  const a = (await call('GET', `/api/approvals/${id}`, cookie)).body;
  return call('POST', `/api/approvals/${id}/decide`, cookie, { decision, payloadHash: a.payloadHash });
};
const run = (id: string) => executeApproval(db, orgId, id, meta);
const approval = (id: string) => call('GET', `/api/approvals/${id}`, owner).then((r) => r.body);

let owner: string, editor: string, outsider: string, orgId: string, biz: string, acct: string, page: string, ig: string, design: string, video: string, draft: any;

test('setup: workspace, Meta connection, linked assets, a design with its ad image and a rendered video', async () => {
  owner = await register('o@c.test'); editor = await register('e@c.test'); outsider = await register('x@c.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'e@c.test', role: 'editor' });
  await call('POST', '/api/workspaces/switch', editor, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  await connect(biz);
  const assets = (await call('GET', `/api/businesses/${biz}/meta`, owner)).body.assets;
  [acct, page, ig] = ['act_1', 'p1', 'ig1'].map((m) => assets.find((a: any) => a.metaId === m).id);
  assert.equal((await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [acct, page, ig] })).status, 200);

  design = (await call('POST', `/api/businesses/${biz}/designs`, owner, { name: 'TV poster', width: 1080, height: 1350,
    document: { background: { type: 'solid', color: '#000000' }, layers: [{ id: 'h', type: 'text', x: 0, y: 0, width: 500, height: 100, text: 'Hi', fontFamily: 'Anton', fontSize: 80, fill: '#FFFFFF' }] } })).body.id;
  assert.equal((await call('PUT', `/api/designs/${design}/ad-image`, editor, { image: 'data:image/png;base64,PHN2Zz4=' })).status, 400); // SVG bytes refused
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const saved = await call('PUT', `/api/designs/${design}/ad-image`, editor, { image: `data:image/png;base64,${png.toString('base64')}` });
  assert.equal(saved.status, 200); assert.ok(saved.body.adImageAt);

  const dir = mkdtempSync(join(tmpdir(), 'v-'));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=108x192:d=1', '-pix_fmt', 'yuv420p', join(dir, 'v.mp4')]);
  const { key } = await storeFile(orgId, (await import('node:fs')).readFileSync(join(dir, 'v.mp4')), 'mp4');
  video = await withTenant(db, orgId, async (tx) => {
    const v = (await tx.query(`INSERT INTO videos (org_id, business_id, name, document) VALUES ($1,$2,'Promo','{}') RETURNING id`, [orgId, biz])).rows[0].id;
    await tx.query(`INSERT INTO video_renders (org_id, business_id, video_id, document, status, duration_s, width, height, storage_key) VALUES ($1,$2,$3,'{}','ready',1,1080,1920,$4)`, [orgId, biz, v, key]);
    await tx.query(`UPDATE videos SET updated_at = now() - interval '1 hour' WHERE id = $1`, [v]);
    return v;
  });
});

test('a new draft prefills linked assets and is validated before anything can be requested', async () => {
  const r = await call('POST', `/api/businesses/${biz}/campaigns`, editor, { name: 'Holiday TVs 2' });
  assert.equal(r.status, 201);
  draft = r.body;
  assert.deepEqual([draft.spec.accountId, draft.spec.pageId, draft.spec.instagramId], [acct, page, ig]);
  const g = (await call('GET', `/api/campaigns/${draft.id}`, editor)).body;
  assert.ok(g.check.errors.some((e: string) => /daily budget/.test(e)));
  assert.ok(g.check.errors.some((e: string) => /country/.test(e)));
  assert.equal(g.currency, 'ZAR');
  assert.equal((await call('POST', `/api/campaigns/${draft.id}/request-publish`, editor)).status, 400);
  assert.equal((await call('GET', `/api/campaigns/${draft.id}`, outsider)).status, 404);

  const bad = { ...draft.spec, objective: 'sales', ads: [{ creative: { type: 'design', id: design }, primaryText: 'x', headline: 'y', description: '', cta: 'CALL_NOW' }] };
  assert.equal((await call('PUT', `/api/campaigns/${draft.id}`, editor, { name: draft.name, spec: { ...bad, hack: 1 } })).status, 400); // unknown fields refused
  await call('PUT', `/api/campaigns/${draft.id}`, editor, { name: draft.name, spec: bad });
  const errs = (await call('GET', `/api/campaigns/${draft.id}`, editor)).body.check.errors.join(' ');
  assert.match(errs, /pixel/); assert.match(errs, /CALL_NOW/); assert.match(errs, /https/);

  const interests = await call('GET', `/api/businesses/${biz}/meta/interests?q=tele`, editor);
  assert.deepEqual(interests.body.map((i: any) => i.id), ['6003']);

  draft.spec = { ...draft.spec, objective: 'traffic', dailyBudget: 150, countries: ['ZA'], ageMin: 25, ageMax: 45, interests: [{ id: '6003', name: 'Television' }],
    placements: ['fb_feed', 'ig_feed', 'ig_stories'], link: 'https://easybuy.test/tvs', activate: false,
    ads: [{ creative: { type: 'design', id: design }, primaryText: 'Big screens, small prices.', headline: 'TVs from R3 999', description: 'Free delivery', cta: 'SHOP_NOW' },
      { creative: { type: 'video', id: video }, primaryText: 'Watch the deal.', headline: 'Holiday TV deals', description: '', cta: 'LEARN_MORE' }] };
  assert.equal((await call('PUT', `/api/campaigns/${draft.id}`, editor, { name: draft.name, spec: draft.spec })).status, 200);
  const ok = (await call('GET', `/api/campaigns/${draft.id}`, editor)).body.check;
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.warnings.some((w: string) => /No end date/.test(w)));
});

test('publishing needs an admin to approve the exact payload; editors cannot approve', async () => {
  const req = await call('POST', `/api/campaigns/${draft.id}/request-publish`, editor);
  assert.equal(req.status, 201);
  const a = await approval(req.body.id);
  assert.equal(a.status, 'pending'); assert.equal(a.kind, 'publish');
  assert.equal(a.summary.account, 'Easy Buy ZA (act_1)');
  assert.match(a.summary.changes.find((c: any) => c.label === 'Daily budget').to, /ZAR 150\.00/);
  assert.match(a.summary.budgetImpact, /Nothing is spent while paused/);
  assert.ok(a.summary.risks.length);
  assert.equal(a.payloadHash, payloadHash(a.payload));

  assert.equal((await decide(req.body.id, editor)).status, 403);
  assert.equal((await call('POST', `/api/approvals/${req.body.id}/decide`, owner, { decision: 'approve', payloadHash: '0'.repeat(64) })).status, 409);
  assert.equal((await decide(req.body.id)).status, 200);
  assert.equal((await decide(req.body.id)).status, 409); // decided once
  const queued = await withTenant(db, orgId, async (tx) => (await tx.query(`SELECT payload FROM jobs WHERE kind = 'approval.execute'`)).rows);
  assert.deepEqual(queued.map((j) => j.payload.approvalId), [req.body.id]);

  calls.length = 0;
  await run(req.body.id);
  const done = await approval(req.body.id);
  assert.equal(done.status, 'done', done.error);
  const posts = calls.filter((c) => c.method === 'POST').map((c) => c.path);
  assert.deepEqual(posts, ['act_1/adimages', 'act_1/adimages', 'act_1/advideos', 'act_1/campaigns', 'act_1/adsets', 'act_1/adcreatives', 'act_1/ads', 'act_1/adcreatives', 'act_1/ads']);
  const camp = calls.find((c) => c.path === 'act_1/campaigns')!.params;
  assert.deepEqual([camp.status, camp.daily_budget, camp.objective, camp.special_ad_categories], ['PAUSED', '15000', 'OUTCOME_TRAFFIC', '[]']);
  const adset = calls.find((c) => c.path === 'act_1/adsets')!.params;
  assert.equal(adset.campaign_id, 'c1');
  assert.deepEqual(JSON.parse(adset.targeting), { geo_locations: { countries: ['ZA'] }, age_min: 25, age_max: 45, flexible_spec: [{ interests: [{ id: '6003', name: 'Television' }] }],
    targeting_automation: { advantage_audience: 0 }, publisher_platforms: ['facebook', 'instagram'], facebook_positions: ['feed'], instagram_positions: ['stream', 'story'] });
  const story = JSON.parse(calls.find((c) => c.path === 'act_1/adcreatives')!.params.object_story_spec);
  assert.deepEqual([story.page_id, story.instagram_user_id, story.link_data.image_hash, story.link_data.call_to_action.type], ['p1', 'ig1', 'imghash', 'SHOP_NOW']);
  assert.equal(JSON.parse(calls.filter((c) => c.path === 'act_1/adcreatives')[1].params.object_story_spec).video_data.video_id, 'vid1');
  assert.ok(!calls.some((c) => c.path === 'c1')); // not activated: it was approved as paused
  assert.equal((await call('GET', `/api/campaigns/${draft.id}`, editor)).body.metaCampaignId, 'c1');
  assert.equal((await call('PUT', `/api/campaigns/${draft.id}`, editor, { name: 'x', spec: draft.spec })).status, 409);

  calls.length = 0;
  await run(req.body.id); // a second run (retry, duplicate job) sends nothing
  assert.equal(calls.length, 0);
  assert.ok((await call('GET', '/api/audit', owner)).body.some((e: any) => e.action === 'campaign.executed'));
});

test('editing a draft cancels its pending request; a tampered payload is never sent', async () => {
  const d = (await call('POST', `/api/businesses/${biz}/campaigns`, editor, { name: 'Second' })).body;
  await call('PUT', `/api/campaigns/${d.id}`, editor, { name: 'Second', spec: { ...draft.spec, ads: [draft.spec.ads[0]] } });
  const r1 = (await call('POST', `/api/campaigns/${d.id}/request-publish`, editor)).body.id;
  await call('PUT', `/api/campaigns/${d.id}`, editor, { name: 'Second', spec: { ...draft.spec, dailyBudget: 900, ads: [draft.spec.ads[0]] } });
  assert.equal((await approval(r1)).status, 'cancelled');
  assert.equal((await decide(r1)).status, 409);

  const r2 = (await call('POST', `/api/campaigns/${d.id}/request-publish`, editor)).body.id;
  assert.equal((await decide(r2)).status, 200);
  await withTenant(db, orgId, (tx) => tx.query(`UPDATE approvals SET payload = jsonb_set(payload, '{campaign,daily_budget}', '"9999999"') WHERE id = $1`, [r2]));
  calls.length = 0;
  await run(r2);
  const a = await approval(r2);
  assert.equal(a.status, 'failed'); assert.match(a.error, /does not match/);
  assert.equal(calls.length, 0);
  assert.equal(canon({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
});

test('live changes show current vs proposed and run only if Meta still shows what was approved', async () => {
  assert.equal((await call('POST', `/api/businesses/${biz}/approvals`, editor, { kind: 'budget', account: acct, objectId: '99', dailyBudget: 10 })).status, 404); // other account
  const b = await call('POST', `/api/businesses/${biz}/approvals`, editor, { kind: 'budget', account: acct, objectId: '42', dailyBudget: 200 });
  assert.equal(b.status, 201);
  const a = await approval(b.body.id);
  assert.deepEqual(a.summary.changes, [{ label: 'Daily budget', from: 'ZAR 150.00', to: 'ZAR 200.00' }]);
  assert.match(a.summary.budgetImpact, /\+ZAR 50\.00 a day/); assert.match(a.summary.risks.join(' '), /learning phase/);
  await decide(b.body.id);
  live[42].daily_budget = '16000'; // someone changed it in Meta after the approval
  calls.length = 0;
  await run(b.body.id);
  assert.match((await approval(b.body.id)).error, /changed on Meta/);
  assert.ok(!calls.some((c) => c.method === 'POST'));

  const b2 = (await call('POST', `/api/businesses/${biz}/approvals`, editor, { kind: 'budget', account: acct, objectId: '42', dailyBudget: 200 })).body.id;
  await decide(b2); await run(b2);
  assert.equal((await approval(b2)).status, 'done');
  assert.equal(live[42].daily_budget, '20000');

  const p = (await call('POST', `/api/businesses/${biz}/approvals`, editor, { kind: 'status', account: acct, objectId: '42', status: 'PAUSED' })).body.id;
  assert.match((await approval(p)).summary.action, /Pause/);
  const rej = await decide(p, owner, 'reject');
  assert.equal(rej.body.status, 'rejected');
  await run(p);
  assert.equal(live[42].status, 'ACTIVE'); // rejected: nothing sent

  const t = (await call('POST', `/api/businesses/${biz}/approvals`, editor, { kind: 'targeting', account: acct, objectId: '77', targeting: { countries: ['ZA', 'NA'], ageMin: 30, ageMax: 65, gender: 'female' } })).body.id;
  const ta = await approval(t);
  assert.deepEqual(ta.summary.changes[0], { label: 'Locations', from: 'ZA, Gauteng', to: 'ZA, NA' });
  assert.match(ta.summary.risks.join(' '), /regions and cities/);
  await decide(t); await run(t);
  assert.deepEqual([live[77].targeting].map((x) => JSON.parse(x)).map((x) => [x.geo_locations, x.age_min, x.age_max, x.genders]), [[{ countries: ['ZA', 'NA'] }, 30, 65, [2]]]);

  const del = (await call('POST', `/api/businesses/${biz}/approvals`, editor, { kind: 'delete', account: acct, objectId: '42' })).body.id;
  assert.match((await approval(del)).summary.risks[0], /cannot be undone/);
  assert.equal((await call('POST', `/api/approvals/${del}/cancel`, editor)).status, 200);
  assert.equal((await decide(del)).status, 409);
  assert.deepEqual(await pending(), []);
  assert.deepEqual((await call('GET', `/api/businesses/${biz}/approvals`, outsider)).body, []);
});

test('without ads_management nothing can be requested for publishing', async () => {
  scopes = ['ads_read', 'business_management', 'pages_show_list'];
  await call('POST', `/api/businesses/${biz}/meta/check`, owner);
  const d = (await call('POST', `/api/businesses/${biz}/campaigns`, editor, {})).body;
  await call('PUT', `/api/campaigns/${d.id}`, editor, { name: 'x', spec: { ...draft.spec, ads: [draft.spec.ads[0]] } });
  const r = await call('POST', `/api/campaigns/${d.id}/request-publish`, editor);
  assert.equal(r.status, 400); assert.match(r.body.error, /ads_management/);
  assert.equal((await call('GET', `/api/businesses/${biz}/meta`, owner)).body.connection.canManage, false);
});
