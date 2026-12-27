import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { executeApproval } from '../server/campaigns.ts';
import { isPublicUrl } from '../server/posts.ts';
import { MetaError, type MetaConfig, type MetaGraph } from '../server/meta.ts';

process.env.UPLOAD_DIR ??= mkdtempSync(join(tmpdir(), 'posts-'));
const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const cfg: MetaConfig = { appId: '111', appSecret: 's', publicUrl: 'https://agency.test', key: randomBytes(32) };

// Fake Graph API: one Page with an Instagram account. `fail` breaks a single call.
let calls: { method: string; path: string; params: Record<string, string>; token?: string; file?: any }[] = [];
let scopes = ['ads_read', 'pages_manage_posts', 'instagram_content_publish'];
let fail: Record<string, () => never> = {}, container = ['IN_PROGRESS', 'FINISHED'];
const graph: MetaGraph = async (method, path, params, token, file) => {
  calls.push({ method, path, params, token, file });
  fail[path]?.();
  if (path === 'oauth/access_token') return { access_token: 'USER' };
  if (path === 'debug_token') return { data: { is_valid: true, app_id: '111', scopes, expires_at: 0, data_access_expires_at: 0 } };
  if (path === 'me') return { id: '9', name: 'Owner' };
  if (path === 'me/adaccounts') return { data: [] };
  if (path === 'me/accounts') return { data: [{ id: 'p1', name: 'Kaya Page', tasks: ['CREATE_CONTENT'], instagram_business_account: { id: 'ig1', username: 'kaya' } }] };
  if (path === 'p1') return { access_token: 'PAGE' };
  if (path === 'p1/photos') return { id: '5', post_id: 'p1_5' };
  if (path === 'ig1/media') return { id: 'box' };
  if (path === 'box') return { status_code: container.length > 1 ? container.shift() : container[0] };
  if (path === 'ig1/media_publish') return { id: 'media9' };
  if (path === 'media9') return { permalink: 'https://www.instagram.com/p/abc/' };
  throw new MetaError(100, `unexpected ${method} ${path}`);
};
let app: Awaited<ReturnType<typeof buildApp>>;
before(async () => { await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); await migrate(db); app = await buildApp(db, { openRegistration: true, ai: null, meta: { cfg, graph } }); });
after(async () => { await app.close(); await db.end(); });

const call = async (method: string, url: string, cookie?: string, payload?: object) => {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, raw: res.rawPayload, body: res.headers['content-type']?.includes('json') ? res.json() : res.body };
};
const register = async (email: string) => {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, name: email, password: 'correct-horse-1', workspaceName: 'ws' } });
  return `sid=${(res.cookies as any[]).find((c) => c.name === 'sid').value}`;
};
const connect = async () => {
  const url = (await call('POST', `/api/businesses/${biz}/meta/authorize`, owner, { via: 'staff' })).body.url;
  await call('GET', `/api/meta/callback?code=c&state=${new URL(url).searchParams.get('state')}`);
};
const makeDesign = async (width: number, height: number) => {
  const id = (await call('POST', `/api/businesses/${biz}/designs`, owner, { name: `Poster ${width}`, width, height, document: { background: { type: 'solid', color: '#000000' }, layers: [] } })).body.id;
  const png = await sharp({ create: { width, height, channels: 4, background: '#ff0000' } }).png().toBuffer();
  assert.equal((await call('PUT', `/api/designs/${id}/ad-image`, owner, { image: `data:image/png;base64,${png.toString('base64')}` })).status, 200);
  return id;
};
const request = (o: object = {}, cookie = editor) => call('POST', `/api/businesses/${biz}/posts`, cookie, { designId: design, accounts: [page], caption: 'Only R1,299!\n#kaya', scheduledAt: null, ...o });
const get = async (id: string) => (await call('GET', `/api/approvals/${id}`, owner)).body;
const approve = async (id: string, cookie = owner) => call('POST', `/api/approvals/${id}/decide`, cookie, { decision: 'approve', payloadHash: (await get(id)).payloadHash });
const run = async (id: string) => { calls = []; await executeApproval(db, orgId, id, { cfg, graph, pollMs: 0 }); return get(id); };
const soon = (min: number) => new Date(Date.now() + min * 60e3).toISOString();
const list = async (cookie = owner) => call('GET', `/api/businesses/${biz}/posts?from=${soon(-600)}&to=${soon(6000)}`, cookie);
let owner: string, editor: string, outsider: string, orgId: string, biz: string, page: string, ig: string, design: string;

test('setup', async () => {
  owner = await register('o@p.test'); editor = await register('e@p.test'); outsider = await register('x@p.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'e@p.test', role: 'editor' });
  await call('POST', '/api/workspaces/switch', editor, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Kaya Audio' })).body.id;
  await connect();
  const assets = (await call('GET', `/api/businesses/${biz}/meta`, owner)).body.assets;
  [page, ig] = ['p1', 'ig1'].map((m) => assets.find((a: any) => a.metaId === m).id);
  design = await makeDesign(1080, 1080);
  assert.equal((await request()).status, 400); // accounts exist but are not chosen for this business yet
  await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [page, ig] });
});

test('a Facebook post is sent once, only after an admin approves it, exactly as requested', async () => {
  const id = (await request()).body.ids[0];
  assert.equal((await run(id)).status, 'pending'); assert.equal(calls.length, 0); // running it unapproved sends nothing
  assert.equal((await approve(id, editor)).status, 403);
  await call('DELETE', `/api/designs/${design}`, owner); // the picture was pinned with the request
  assert.equal((await approve(id)).status, 200);
  const a = await run(id);
  assert.equal(a.status, 'done'); assert.equal(a.result.link, 'https://www.facebook.com/p1_5');
  const sent = calls.find((c) => c.path === 'p1/photos')!;
  assert.equal(sent.params.caption, 'Only R1,299!\n#kaya'); assert.equal(sent.token, 'PAGE'); assert.equal((await sharp(sent.file.path).metadata()).format, 'jpeg');
  assert.equal((await run(id)).status, 'done'); assert.equal(calls.length, 0); // a duplicate job sends nothing
  design = await makeDesign(1080, 1080);
});

test('Instagram waits for processing and downloads the picture from a link nobody can guess', async () => {
  const id = (await request({ accounts: [page, ig] })).body.ids[1];
  await approve(id);
  const a = await run(id);
  assert.equal(a.status, 'done'); assert.equal(a.result.link, 'https://www.instagram.com/p/abc/');
  assert.deepEqual(calls.map((c) => c.path), ['p1', 'ig1/media', 'box', 'box', 'ig1/media_publish', 'media9']);
  const url = new URL(calls[1].params.image_url); assert.equal(url.origin, 'https://agency.test');
  const img = await call('GET', url.pathname + url.search); // no login
  assert.equal(img.status, 200); assert.equal((await sharp(img.raw).metadata()).width, 1080);
  assert.ok(!url.search.includes(orgId));
  for (const t of ['', 'x', url.searchParams.get('t')!.slice(0, -6) + 'AAAAAA']) assert.equal((await call('GET', `/api/public/post-image?t=${t}`)).status, 404);
  assert.equal((await call('GET', `/api/approvals/${id}/image`)).status, 401);
  assert.equal((await call('GET', `/api/approvals/${id}/image`, outsider)).status, 404);
  assert.equal((await call('GET', `/api/approvals/${id}/image`, owner)).status, 200);
});

test('a scheduled post waits in the queue, can be withdrawn after approval, and is not sent late', async () => {
  assert.equal((await request({ scheduledAt: soon(-5) })).status, 400);
  const at = soon(120), id = (await request({ scheduledAt: at })).body.ids[0];
  await approve(id);
  const job = async (x: string) => (await db.query(`SELECT status, run_after FROM jobs WHERE payload->>'approvalId' = $1`, [x])).rows[0];
  assert.equal((await job(id)).run_after.toISOString(), at);
  const row = (await list()).body.find((p: any) => p.id === id);
  assert.equal(row.status, 'approved'); assert.equal(row.at, at); assert.equal(row.caption, 'Only R1,299!\n#kaya');
  assert.equal((await list(outsider)).body.length, 0);
  assert.equal((await call('POST', `/api/approvals/${id}/cancel`, editor)).status, 200);
  assert.equal((await run(id)).status, 'cancelled'); assert.equal(calls.length, 0);

  const late = (await request({ scheduledAt: soon(30) })).body.ids[0]; await approve(late);
  const real = Date.now; Date.now = () => real() + 3 * 3600e3;
  try { const a = await run(late); assert.equal(a.status, 'failed'); assert.match(a.error, /not sent late/); assert.equal(calls.some((c) => c.method === 'POST'), false); } finally { Date.now = real; }

  const passed = (await request({ scheduledAt: soon(30) })).body.ids[0];
  const c = await db.connect(); await c.query(`SELECT set_config('app.org_id', $1, false), set_config('app.business_ids', '*', false)`, [orgId]);
  await c.query(`UPDATE approvals SET run_at = now() - interval '1 minute' WHERE id = $1`, [passed]); c.release(true);
  assert.equal((await approve(passed)).status, 409);
});

test('failures are honest: rejected by Meta, or possibly sent', async () => {
  const go = async (accounts: string[]) => { const id = (await request({ accounts })).body.ids[0]; await approve(id); return run(id); };
  fail = { 'p1/photos': () => { throw new MetaError(368, 'Blocked'); } };
  let a = await go([page]); assert.equal(a.status, 'failed'); assert.match(a.error, /Blocked/); assert.doesNotMatch(a.error, /may have gone out/);
  fail = { 'p1/photos': () => { throw new TypeError('fetch failed'); } };
  a = await go([page]); assert.match(a.error, /may have gone out/);
  fail = { 'ig1/media': () => { throw new TypeError('fetch failed'); } };
  a = await go([ig]); assert.equal(a.status, 'failed'); assert.doesNotMatch(a.error, /may have gone out/);
  fail = { media9: () => { throw new MetaError(100, 'no'); } }; container = ['FINISHED'];
  a = await go([ig]); assert.equal(a.status, 'done'); assert.equal(a.result.link, null); // live even though the link could not be read
  fail = {}; container = ['ERROR'];
  a = await go([ig]); assert.match(a.error, /Nothing was posted/); assert.equal(calls.some((c) => c.path === 'ig1/media_publish'), false);
  container = ['FINISHED'];
  // the server died mid-post: the re-queued job reports it instead of posting again
  const id = (await request()).body.ids[0]; await approve(id);
  const c = await db.connect(); await c.query(`SELECT set_config('app.org_id', $1, false), set_config('app.business_ids', '*', false)`, [orgId]);
  await c.query(`UPDATE approvals SET status = 'executing' WHERE id = $1`, [id]); c.release(true);
  a = await run(id); assert.equal(a.status, 'failed'); assert.match(a.error, /may have gone out/); assert.equal(calls.length, 0);
});

test('requests Meta would refuse are stopped early with a reason', async () => {
  const bad = async (o: object, re: RegExp, status = 400) => { const r = await request(o); assert.equal(r.status, status, JSON.stringify(r.body)); assert.match(r.body.error, re); };
  const story = await makeDesign(1080, 1920), tall = await makeDesign(1080, 1350);
  await bad({ designId: story, accounts: [ig] }, /4:5/);
  assert.equal((await request({ designId: story })).status, 201); // Facebook takes any shape
  assert.equal((await request({ designId: tall, accounts: [ig] })).status, 201);
  await bad({ accounts: [ig], caption: 'x'.repeat(2201) }, /2,200/);
  await bad({ accounts: [ig], caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') }, /30 hashtags/);
  const v = (await call('GET', `/api/designs/${tall}`, owner)).body;
  await call('PUT', `/api/designs/${tall}`, owner, { version: v.version, name: 'Edited' });
  await bad({ designId: tall }, /Save for ads/);
  assert.equal((await request({}, outsider)).status, 404);
  cfg.publicUrl = 'http://localhost:3000';
  await bad({ accounts: [ig] }, /public https address/); assert.equal((await request()).status, 201);
  cfg.publicUrl = 'https://agency.test';
  const early = (await request()).body.ids[0]; await approve(early);
  await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [ig] });
  assert.match((await run(early)).error, /no longer linked/);
  await call('PUT', `/api/businesses/${biz}/meta/assets`, owner, { linked: [page, ig] });
  scopes = ['ads_read']; await connect();
  await bad({}, /pages_manage_posts/, 409);
  for (const [u, ok] of [['https://a.example.com', true], ['https://127.0.0.1', false], ['https://192.168.1.4:3000', false], ['https://mypc', false], ['https://mypc.local', false], ['http://a.com', false], ['https://10.co.za', true]] as const) assert.equal(isPublicUrl(u), ok, u);
});
