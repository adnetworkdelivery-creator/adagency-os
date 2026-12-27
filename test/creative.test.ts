import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { cutoutAvailable } from '../server/cutout.ts';
import type { AiCall } from '../server/creative.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;
let noAi: Awaited<ReturnType<typeof buildApp>>;

// Fake provider: records requests and returns whatever the test queues (the real one needs a key and network).
const calls: Parameters<AiCall>[0][] = [];
let next: { text: string; refused?: boolean } = { text: '{}' };
const fakeAi: AiCall = async (req) => { calls.push(req); return { text: next.text, model: 'claude-opus-5-5', inputTokens: 3000, outputTokens: 2000, refused: !!next.refused }; };

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  process.env.UPLOAD_DIR ??= '/tmp/adagency-test-uploads';
  app = await buildApp(db, { openRegistration: true, ai: fakeAi });
  noAi = await buildApp(db, { openRegistration: true, ai: null });
});
after(async () => { await app.close(); await noAi.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object, a = app) {
  const res = await a.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, body: res.body ? res.json() : null, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
// A red "product" on a light grey studio background.
const photo = () => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="450"><rect width="600" height="450" fill="#eeeeee"/><rect x="200" y="90" width="200" height="280" rx="30" fill="#c0392b"/></svg>`)).jpeg().toBuffer();
const upload = async (cookie: string, businessId: string, buf: Buffer) => (await app.inject({
  method: 'POST', url: `/api/businesses/${businessId}/assets?kind=product_image`,
  headers: { cookie, 'content-type': 'multipart/form-data; boundary=B', 'x-requested-with': 'fetch' },
  payload: Buffer.concat([Buffer.from('--B\r\nContent-Disposition: form-data; name="file"; filename="tv.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'), buf, Buffer.from('\r\n--B--\r\n')]),
})).json();

let owner: string, viewer: string, outsider: string, biz: string, other: string, product: string, otherProduct: string, asset: string;
const brief = () => ({ productId: product, instruction: 'Black Friday post for Instagram', width: 1080, height: 1080, count: 3 });

test('setup', async () => {
  owner = await register('o@c.test'); viewer = await register('v@c.test'); outsider = await register('x@c.test');
  const orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'v@c.test', role: 'viewer' });
  await call('POST', '/api/workspaces/switch', viewer, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy', currency: 'ZAR', brand: { colors: [{ name: 'Red', hex: '#E30613' }, { name: 'Yellow', hex: '#FFD400' }] } })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
  asset = (await upload(owner, biz, await photo())).id;
  product = (await call('POST', `/api/businesses/${biz}/products`, owner, { name: 'Samsung 55" TV', price: 7999.99, compareAtPrice: 9999, offer: 'Save R2 000', imageAssetId: asset })).body.id;
  otherProduct = (await call('POST', `/api/businesses/${other}/products`, owner, { name: 'Other thing' })).body.id;
  assert.ok(asset && product && otherProduct);
});

test('AI concepts: brief sent with product photo, output clamped, cost logged', async () => {
  next = { text: JSON.stringify({ concepts: [
    { name: 'Price punch', rationale: 'Bargain hunters', layout: 'bold', background: 'rays', headline: '55" of Black Friday', subheadline: '', offer: 'Save R2 000', cta: 'Shop now', primary: '#E30613', accent: '#FFD400', badge: 'burst', uppercase: true },
    { name: 'Bad values', rationale: 'x', layout: 'hologram', background: 'lava', headline: 'Big screen, small price'.repeat(10), subheadline: '', offer: '', cta: 'Buy', primary: 'red;}', accent: '#ffd400', badge: 'star', uppercase: 'yes' },
    { name: 'Empty', rationale: '', layout: 'clean', background: 'layout', headline: '', subheadline: '', offer: '', cta: '', primary: '#111111', accent: '#FFFFFF', badge: 'none', uppercase: false },
    { name: 'Extra', rationale: '', layout: 'minimal', background: 'layout', headline: 'Fourth', subheadline: '', offer: '', cta: '', primary: '#111111', accent: '#FFFFFF', badge: 'none', uppercase: false },
  ] }) };
  const r = await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, brief());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cached, false);
  assert.equal(r.body.costUsd, 0.052); // 3000 × $4/M + 2000 × $20/M
  assert.equal(r.body.concepts.length, 2); // count 3, the one without a headline dropped, the 4th cut off
  const bad = r.body.concepts[1];
  assert.deepEqual([bad.layout, bad.background, bad.badge, bad.primary, bad.accent, bad.uppercase], ['promo', 'layout', 'burst', '#E30613', '#FFD400', false]);
  assert.ok(bad.headline.length <= 80);
  const sent = calls[0];
  assert.equal(sent.content[0].type, 'image');
  const text = (sent.content[1] as { text: string }).text;
  assert.match(text, /Samsung 55\\" TV/); assert.match(text, /Black Friday post/); assert.match(text, /Save R2 000/);
  assert.ok((sent.schema as any).properties.concepts);
});

test('identical brief is served from cache; fresh bypasses it', async () => {
  const again = await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, brief());
  assert.equal(again.body.cached, true); assert.equal(again.body.costUsd, 0); assert.equal(calls.length, 1);
  const fresh = await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, { ...brief(), fresh: true });
  assert.equal(fresh.body.cached, false); assert.equal(calls.length, 2);
  const integ = await call('GET', '/api/integrations', owner);
  assert.equal(integ.body.aiMonthUsd, 0.104);
  assert.equal(integ.body.ai.configured, true);
  assert.ok((await call('GET', '/api/audit', owner)).body.some((e: any) => e.action === 'ai.concepts_generated'));
});

test('refusals and unusable output fail clearly (and are still logged as spend)', async () => {
  next = { text: '', refused: true };
  const r = await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, { ...brief(), instruction: 'something else' });
  assert.equal(r.status, 502); assert.match(r.body.error, /declined/);
  next = { text: 'not json' };
  assert.equal((await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, { ...brief(), instruction: 'third' })).status, 502);
  assert.equal((await call('GET', '/api/integrations', owner)).body.aiMonthUsd, 0.208);
});

test('AI access: permissions, other businesses, unconfigured server, bad input', async () => {
  assert.equal((await call('POST', `/api/businesses/${biz}/creative/concepts`, viewer, brief())).status, 403);
  assert.equal((await call('POST', `/api/businesses/${biz}/creative/concepts`, outsider, brief())).status, 404);
  assert.equal((await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, { ...brief(), productId: otherProduct })).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, { ...brief(), count: 50 })).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, { ...brief(), apiKey: 'x' })).status, 400);
  const off = await call('POST', `/api/businesses/${biz}/creative/concepts`, owner, brief(), noAi);
  assert.equal(off.status, 503); assert.match(off.body.error, /not configured/);
  assert.equal((await call('GET', '/api/integrations', owner, undefined, noAi)).body.ai.configured, false);
});

test('three directions: one plan, three different briefs and scenes; saved offer kept, invented numbers and misspelt names replaced', async () => {
  const own = await buildApp(db, { openRegistration: true, ai: fakeAi }); // its own rate limits
  const call2 = (u: string, payload: object) => call('POST', u, owner, payload, own);
  const url = `/api/businesses/${biz}/creative/concepts`, body = { ...brief(), directions: true };
  const brief1 = { subheadline: '', rationale: 'r' };
  next = { text: JSON.stringify({ minimalist: { ...brief1, headline: 'Quiet by design', scene: 'A white plinth' }, commercial: { ...brief1, headline: 'Now 70% off', scene: 'A red stage' }, editorial: { ...brief1, headline: 'The Samsnug evening', scene: '' } }) };
  const n = calls.length, r = await call2(url, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(calls.length, n + 1); assert.match(calls.at(-1)!.system, /creative director/);
  const c = r.body.concepts;
  assert.deepEqual(c.map((x: any) => [x.direction, x.layout, x.headline]), [['minimalist', 'minimal', 'Quiet by design'], ['commercial', 'bold', 'Samsung 55" TV'], ['editorial', 'editorial', 'Samsung 55" TV']]);
  assert.ok(c.every((x: any) => x.offer === 'Save R2 000'));
  assert.equal(new Set(c.map((x: any) => x.scene)).size, 3); assert.ok(c[2].scene.length > 10, 'built-in scene when the model gives none');
  assert.equal((await call2(url, body)).body.cached, true);
  next = { text: '{}' };
  assert.equal((await call2(url, { ...body, fresh: true })).status, 502);

  // the scenes: each direction sends its own prompt
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#f4f1ea' } }).jpeg().toBuffer();
  const prompts: string[] = [], real = globalThis.fetch;
  process.env.CLOUDFLARE_ACCOUNT_ID = 'a'; process.env.CLOUDFLARE_API_TOKEN = 't';
  globalThis.fetch = (async (_u: any, o: any) => { prompts.push(String(o.body.get('prompt'))); return Response.json({ result: { image: jpeg.toString('base64') } }); }) as any;
  try {
    const out = await Promise.all(c.map((x: any) => call2(`/api/businesses/${biz}/creative/background`, { width: 1080, height: 1080, direction: x.direction, scene: x.scene })));
    assert.deepEqual(out.map((o) => [o.status, o.body.light]), [[201, true], [201, true], [201, true]]);
    assert.equal(new Set(prompts).size, 3);
    assert.ok(prompts.some((q) => /A white plinth.*minimalist/i.test(q)) && prompts.some((q) => /A red stage.*retail/i.test(q)) && prompts.every((q) => /No text/.test(q)));
    assert.equal((await call2(`/api/businesses/${biz}/creative/background`, { direction: 'cubist' })).status, 400);
  } finally { globalThis.fetch = real; delete process.env.CLOUDFLARE_ACCOUNT_ID; delete process.env.CLOUDFLARE_API_TOKEN; await own.close(); }
});

test('background removal: local model, cached per image, scoped to the workspace', { skip: !cutoutAvailable() && 'model not installed (npm run models)' }, async () => {
  const r = await call('POST', `/api/assets/${asset}/cutout`, owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.kind, 'cutout'); assert.equal(r.body.mime, 'image/png'); assert.equal(r.body.businessId, biz);
  const file = await app.inject({ method: 'GET', url: `/api/assets/${r.body.id}/file`, headers: { cookie: owner } });
  const img = sharp(file.rawPayload);
  const meta = await img.metadata();
  assert.equal(meta.hasAlpha, true);
  assert.ok(meta.width! < 600 && meta.height! < 450, 'trimmed to the product'); // was 600×450 with background
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[((info.height >> 1) * info.width + (info.width >> 1)) * 4 + 3] > 200, 'product kept');
  const again = await call('POST', `/api/assets/${asset}/cutout`, owner);
  assert.equal(again.body.id, r.body.id); // cached, not recomputed
  assert.equal((await call('POST', `/api/assets/${r.body.id}/cutout`, owner)).body.id, r.body.id);
  assert.equal((await call('POST', `/api/assets/${asset}/cutout`, outsider)).status, 404);
  assert.equal((await call('POST', `/api/assets/${asset}/cutout`, viewer)).status, 403);
});
