import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  process.env.UPLOAD_DIR ??= '/tmp/adagency-test-uploads';
  app = await buildApp(db, { openRegistration: true });
});
after(async () => { await app.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object) {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, body: res.body ? res.json() : null, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const upload = async (cookie: string, businessId: string) => (await app.inject({
  method: 'POST', url: `/api/businesses/${businessId}/assets?kind=image`,
  headers: { cookie, 'content-type': 'multipart/form-data; boundary=B', 'x-requested-with': 'fetch' },
  payload: Buffer.concat([Buffer.from('--B\r\nContent-Disposition: form-data; name="file"; filename="p.png"\r\nContent-Type: image/png\r\n\r\n'), PNG, Buffer.from('\r\n--B--\r\n')]),
})).json();

const doc = (assetId?: string) => ({
  background: { type: 'linear', color: '#E30613', color2: '#7A0000', angle: 135 },
  layers: [
    { id: 'h1', type: 'text', name: 'Headline', x: 80, y: 80, width: 920, height: 120, text: 'Black Friday', fontFamily: 'Anton', fontSize: 110, fill: '#FFFFFF', uppercase: true },
    ...(assetId ? [{ id: 'p1', type: 'image', x: 140, y: 260, width: 800, height: 600, assetId, fit: 'contain', shadowBlur: 40, shadowOpacity: 0.4, shadowColor: '#000000' }] : []),
    { id: 'b1', type: 'badge', x: 760, y: 760, width: 260, height: 260, shape: 'burst', fill: '#FFD400', textColor: '#000000', top: 'ONLY', main: 'R7 999', bottom: 'R9 999', strikeBottom: true },
    { id: 'i1', type: 'icon', x: 80, y: 960, width: 60, height: 60, icon: 'truck', fill: '#FFFFFF' },
  ],
});

let owner: string, viewer: string, outsider: string, biz: string, other: string, asset: string, otherAsset: string, design: any;

test('setup', async () => {
  owner = await register('o@d.test'); viewer = await register('v@d.test'); outsider = await register('x@e.test');
  const orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'v@d.test', role: 'viewer' });
  await call('POST', '/api/workspaces/switch', viewer, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
  asset = (await upload(owner, biz)).id; otherAsset = (await upload(owner, other)).id;
});

test('create, read and list a layered design', async () => {
  const r = await call('POST', `/api/businesses/${biz}/designs`, owner, { name: 'BF poster', width: 1080, height: 1080, document: doc(asset), thumbnail: 'data:image/jpeg;base64,AAAA' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  design = r.body;
  assert.equal(design.version, 1);
  const full = await call('GET', `/api/designs/${design.id}`, viewer);
  assert.equal(full.body.document.layers.length, 4); // layers kept separate, never flattened
  const list = await call('GET', `/api/businesses/${biz}/designs`, viewer);
  assert.equal(list.body[0].thumbnail, 'data:image/jpeg;base64,AAAA');
});

test('invalid documents are rejected', async () => {
  const bad = (d: object) => call('POST', `/api/businesses/${biz}/designs`, owner, { name: 'x', width: 1080, height: 1080, document: d });
  assert.equal((await bad({ ...doc(), layers: [{ id: 'a', type: 'script', x: 0, y: 0, width: 1, height: 1 }] })).status, 400);
  assert.equal((await bad({ ...doc(), layers: [{ id: 'a', type: 'text', x: 0, y: 0, width: 1, height: 1, fill: 'red;}' }] })).status, 400);
  assert.equal((await bad({ ...doc(), layers: [{ id: 'a', type: 'text', x: 0, y: 0, width: 1, height: 1, onClick: 'x' }] })).status, 400);
  assert.equal((await bad(doc(otherAsset))).status, 400); // another business's image
  assert.equal((await call('POST', `/api/businesses/${biz}/designs`, owner, { name: 'x', width: 1080, height: 1080, document: doc(), thumbnail: 'javascript:alert(1)' })).status, 400);
});

test('saves need the current version (no silent overwrites)', async () => {
  const d2 = doc(asset); d2.layers[0].text = 'Cyber Monday';
  const ok = await call('PUT', `/api/designs/${design.id}`, owner, { version: 1, document: d2, name: 'CM poster' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.version, 2);
  assert.equal((await call('PUT', `/api/designs/${design.id}`, owner, { version: 1, name: 'stale' })).status, 409);
  assert.equal((await call('GET', `/api/designs/${design.id}`, owner)).body.document.layers[0].text, 'Cyber Monday');
});

test('roles and workspaces are enforced', async () => {
  assert.equal((await call('PUT', `/api/designs/${design.id}`, viewer, { version: 2, name: 'v' })).status, 403);
  assert.equal((await call('DELETE', `/api/designs/${design.id}`, viewer)).status, 403);
  assert.equal((await call('GET', `/api/designs/${design.id}`, outsider)).status, 404);
  assert.equal((await call('PUT', `/api/designs/${design.id}`, outsider, { version: 2, name: 'pwn' })).status, 404);
  assert.equal((await call('POST', `/api/businesses/${biz}/designs`, outsider, { name: 'x', width: 1080, height: 1080, document: doc() })).status, 404);
});

test('duplicate and delete', async () => {
  const dup = await call('POST', `/api/designs/${design.id}/duplicate`, owner);
  assert.equal(dup.status, 201);
  assert.equal(dup.body.name, 'CM poster (copy)');
  assert.equal((await call('DELETE', `/api/designs/${dup.body.id}`, owner)).status, 200);
  assert.equal((await call('GET', `/api/businesses/${biz}/designs`, owner)).body.length, 1);
  const actions = (await call('GET', '/api/audit', owner)).body.map((e: any) => e.action);
  for (const a of ['design.created', 'design.renamed', 'design.duplicated', 'design.deleted']) assert.ok(actions.includes(a), a);
});

test('generation history: kept per business, paged, validated and staff only', async () => {
  const url = `/api/businesses/${biz}/generations`, set = (n: string, a = asset) => ({ width: 1080, height: 1080, brief: 'Weekend', items: [{ name: n, document: doc(a) }, { name: 'B', document: doc() }] });
  for (let i = 0; i < 11; i++) assert.equal((await call('POST', url, owner, set(`A${i}`))).status, 201);
  const first = (await call('GET', url, owner)).body;
  assert.deepEqual([first.length, first[0].items[0].name, first[0].brief, first[0].createdBy], [10, 'A10', 'Weekend', 'x']);
  assert.deepEqual(first[0].items[0].document, doc(asset)); // exactly what was made
  assert.deepEqual((await call('GET', `${url}?before=${first[9].createdAt}`, owner)).body.map((g: any) => g.items[0].name), ['A0']);
  assert.equal((await call('GET', `/api/businesses/${other}/generations`, owner)).body.length, 0);
  assert.equal((await call('POST', url, owner, set('x', otherAsset))).status, 400); // another business's image
  assert.equal((await call('POST', url, owner, { ...set('x'), items: [] })).status, 400);
  assert.equal((await call('GET', url, viewer)).status, 403);
  assert.equal((await call('POST', url, viewer, set('x'))).status, 403);
  assert.equal((await call('POST', url, outsider, set('x'))).status, 404);
  assert.equal((await call('GET', url, outsider)).body.length, 0);
});
