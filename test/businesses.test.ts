import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, withTenant } from '../server/db.ts';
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
const register = async (email: string) => {
  const r = await call('POST', '/api/auth/register', undefined, { email, name: email.split('@')[0], password: 'correct-horse-1', workspaceName: `${email} ws` });
  assert.equal(r.status, 201);
  return `sid=${r.cookie}`;
};
function upload(cookie: string, businessId: string, kind: string, data: Buffer, filename = 'logo.png', headers: Record<string, string> = { 'x-requested-with': 'fetch' }) {
  const body = Buffer.concat([
    Buffer.from(`--B\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`), data, Buffer.from('\r\n--B--\r\n'),
  ]);
  return app.inject({ method: 'POST', url: `/api/businesses/${businessId}/assets?kind=${kind}`, headers: { cookie, 'content-type': 'multipart/form-data; boundary=B', ...headers }, payload: body });
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

let owner: string, editor: string, viewer: string, client: string, outsider: string;
let orgId: string, easyBuy: any, other: any, clientId: string;

test('setup members', async () => {
  owner = await register('owner@a.test'); editor = await register('editor@a.test'); viewer = await register('viewer@a.test');
  client = await register('client@a.test'); outsider = await register('outsider@b.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  for (const [email, role, cookie] of [['editor@a.test', 'editor', editor], ['viewer@a.test', 'viewer', viewer], ['client@a.test', 'client', client]] as const) {
    assert.equal((await call('POST', '/api/workspace/members', owner, { email, role })).status, 200);
    await call('POST', '/api/workspaces/switch', cookie, { orgId });
  }
  clientId = (await call('GET', '/api/workspace/members', owner)).body.find((m: any) => m.email === 'client@a.test').id;
});

test('editors create and edit businesses with brand profiles; viewers cannot', async () => {
  const brand = { colors: [{ name: 'Primary', hex: '#E30613' }, { name: 'Accent', hex: '#FFD400' }], headingFont: 'Montserrat', bodyFont: 'Inter', tagline: 'Big deals, easy', voice: 'Friendly, energetic' };
  const r = await call('POST', '/api/businesses', editor, { name: 'Easy Buy', industry: 'Retail', currency: 'ZAR', brand,
    adPreferences: { objective: 'sales', platforms: ['facebook', 'instagram'], ageMin: 18, ageMax: 45, ctas: ['Shop now'] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  easyBuy = r.body;
  assert.equal(easyBuy.brand.colors[0].hex, '#E30613');
  assert.equal(easyBuy.adPreferences.objective, 'sales');
  other = (await call('POST', '/api/businesses', owner, { name: 'Other Client' })).body;

  assert.equal((await call('POST', '/api/businesses', viewer, { name: 'Nope' })).status, 403);
  assert.equal((await call('PATCH', `/api/businesses/${easyBuy.id}`, viewer, { name: 'Nope' })).status, 403);
  assert.equal((await call('POST', '/api/businesses', editor, { name: 'Bad', brand: { colors: [{ name: 'x', hex: 'red' }] } })).status, 400);
  assert.equal((await call('POST', '/api/businesses', editor, { name: 'Bad', currency: 'rand' })).status, 400);
  assert.equal((await call('POST', '/api/businesses', editor, { name: 'Bad', orgId: 'x' })).status, 400);

  const p = await call('PATCH', `/api/businesses/${easyBuy.id}`, editor, { description: 'Discount electronics and home goods' });
  assert.equal(p.status, 200);
  assert.equal(p.body.brand.tagline, 'Big deals, easy'); // untouched fields stay
  assert.equal((await call('GET', '/api/businesses', viewer)).body.length, 2);
});

test('products: create, validate prices, update, delete', async () => {
  const r = await call('POST', `/api/businesses/${easyBuy.id}/products`, editor, { name: '55" 4K TV', price: 7999.99, compareAtPrice: 9999, offer: 'Black Friday deal' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.price, '7999.99');
  assert.equal((await call('POST', `/api/businesses/${easyBuy.id}/products`, editor, { name: 'x', price: 100, compareAtPrice: 50 })).status, 400);
  // null must stay null (not coerced to 0), as the product form sends it
  const plain = await call('POST', `/api/businesses/${easyBuy.id}/products`, editor, { name: 'Plain price', price: 100, compareAtPrice: null, imageAssetId: null });
  assert.equal(plain.status, 201); assert.equal(plain.body.compareAtPrice, null);
  assert.equal((await call('DELETE', `/api/products/${plain.body.id}`, editor)).status, 200);
  assert.equal((await call('POST', `/api/businesses/${easyBuy.id}/products`, editor, { name: 'x', price: -1 })).status, 400);
  assert.equal((await call('PATCH', `/api/products/${r.body.id}`, editor, { compareAtPrice: 10 })).status, 400); // below existing price
  assert.equal((await call('PATCH', `/api/products/${r.body.id}`, editor, { price: 7499 })).body.price, '7499.00');
  await call('POST', `/api/businesses/${easyBuy.id}/products`, editor, { name: 'Delivery & installation', kind: 'service', price: null });
  assert.equal((await call('GET', `/api/businesses/${easyBuy.id}/products`, viewer)).body.length, 2);
  assert.equal((await call('DELETE', `/api/products/${r.body.id}`, viewer)).status, 403);
  assert.equal((await call('DELETE', `/api/products/${r.body.id}`, editor)).status, 200);
});

test('image uploads are validated by content and bound to their business', async () => {
  const ok = await upload(editor, easyBuy.id, 'logo', PNG);
  assert.equal(ok.statusCode, 201, ok.body);
  const logo = ok.json();
  assert.equal(logo.mime, 'image/png');
  assert.equal((await upload(editor, easyBuy.id, 'logo', Buffer.from('<svg onload=alert(1)>'), 'evil.png')).statusCode, 400);
  assert.equal((await upload(editor, easyBuy.id, 'logo', Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]))).statusCode, 413);
  assert.equal((await upload(editor, easyBuy.id, 'logo', PNG, 'a.png', {})).statusCode, 415); // missing CSRF header
  assert.equal((await upload(viewer, easyBuy.id, 'logo', PNG)).statusCode, 403);

  assert.equal((await call('PATCH', `/api/businesses/${easyBuy.id}`, editor, { logoAssetId: logo.id })).body.logoAssetId, logo.id);
  assert.equal((await call('PATCH', `/api/businesses/${other.id}`, editor, { logoAssetId: logo.id })).status, 400); // another business's image
  const file = await app.inject({ method: 'GET', url: `/api/assets/${logo.id}/file`, headers: { cookie: viewer } });
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'image/png');
  assert.ok(file.rawPayload.equals(PNG));
});

test('clients only see the businesses granted to them', async () => {
  assert.equal((await call('GET', '/api/businesses', client)).body.length, 0);
  assert.equal((await call('PUT', `/api/workspace/members/${clientId}/businesses`, editor, { businessIds: [easyBuy.id] })).status, 403);
  assert.equal((await call('PUT', `/api/workspace/members/${clientId}/businesses`, owner, { businessIds: [easyBuy.id] })).status, 200);

  const list = (await call('GET', '/api/businesses', client)).body;
  assert.deepEqual(list.map((b: any) => b.name), ['Easy Buy']);
  assert.equal((await call('GET', `/api/businesses/${other.id}`, client)).status, 404);
  assert.equal((await call('GET', `/api/businesses/${other.id}/products`, client)).status, 404);
  assert.equal((await call('PATCH', `/api/businesses/${easyBuy.id}`, client, { name: 'x' })).status, 403);
  assert.equal((await call('GET', '/api/workspace/members', client)).status, 403);
  const logoId = (await call('GET', `/api/businesses/${easyBuy.id}`, client)).body.logoAssetId;
  assert.equal((await app.inject({ method: 'GET', url: `/api/assets/${logoId}/file`, headers: { cookie: client } })).statusCode, 200);

  // DB backstop: the same scope at the RLS level
  const seen = await withTenant(db, orgId, async (tx) => (await tx.query('SELECT name FROM businesses')).rows, [easyBuy.id]);
  assert.deepEqual(seen.map((r) => r.name), ['Easy Buy']);
  assert.equal((await withTenant(db, orgId, async (tx) => (await tx.query('SELECT count(*)::int n FROM products')).rows[0].n, [])), 0);
});

test('other workspaces cannot reach businesses, products or files', async () => {
  assert.equal((await call('GET', '/api/businesses', outsider)).body.length, 0);
  assert.equal((await call('GET', `/api/businesses/${easyBuy.id}`, outsider)).status, 404);
  assert.equal((await call('PATCH', `/api/businesses/${easyBuy.id}`, outsider, { name: 'Pwned' })).status, 404);
  assert.equal((await call('POST', `/api/businesses/${easyBuy.id}/products`, outsider, { name: 'x' })).status, 404);
  assert.equal((await upload(outsider, easyBuy.id, 'logo', PNG)).statusCode, 404);
  const logoId = (await call('GET', `/api/businesses/${easyBuy.id}`, owner)).body.logoAssetId;
  assert.equal((await app.inject({ method: 'GET', url: `/api/assets/${logoId}/file`, headers: { cookie: outsider } })).statusCode, 404);
});

test('archiving is admin-only, reversible and logged', async () => {
  assert.equal((await call('POST', `/api/businesses/${other.id}/archive`, editor, { archived: true })).status, 403);
  assert.equal((await call('POST', `/api/businesses/${other.id}/archive`, owner, { archived: true })).status, 200);
  assert.deepEqual((await call('GET', '/api/businesses', owner)).body.map((b: any) => b.name), ['Easy Buy']);
  assert.deepEqual((await call('GET', '/api/businesses?archived=true', owner)).body.map((b: any) => b.name), ['Other Client']);
  const actions = (await call('GET', '/api/audit', owner)).body.map((e: any) => e.action);
  for (const a of ['business.created', 'business.updated', 'product.created', 'product.deleted', 'asset.uploaded', 'member.business_access', 'business.archived']) assert.ok(actions.includes(a), a);
});
