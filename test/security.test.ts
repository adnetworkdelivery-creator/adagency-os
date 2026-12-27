import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import type { MetaConfig, MetaGraph } from '../server/meta.ts';

// Stage 14: sweeps over every registered route, so a route added later without auth or tenant checks fails here.
const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const cfg: MetaConfig = { appId: '111', appSecret: 'app-secret', publicUrl: 'https://agency.test', key: randomBytes(32) };
const graph: MetaGraph = async () => { throw new Error('no Meta calls expected'); };
let app: Awaited<ReturnType<typeof buildApp>>;
before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { openRegistration: true, production: true, ai: null, meta: { cfg, graph } });
  await app.ready();
});
after(async () => { await app.close(); await db.end(); });

/** Fastify's printRoutes tree → [method, path] pairs. */
function routes() {
  const out: [string, string][] = [], stack: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = line.match(/^([│ ]*)[├└]── (\S+)(?: \(([^)]+)\))?/);
    if (!m) continue;
    const depth = m[1].length / 4;
    stack.length = depth;
    stack[depth] = (stack[depth - 1] ?? '') + m[2];
    for (const method of (m[3] ?? '').split(', ').filter((x) => x && x !== 'HEAD' && x !== 'OPTIONS')) out.push([method, stack[depth]]);
  }
  return out.filter(([, p]) => p.startsWith('/api/'));
}
// Routes that must work without a session: sign-up/in, health, and Meta's own callbacks (state- or HMAC-checked).
const PUBLIC = new Set(['POST /api/auth/register', 'POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/forgot', 'POST /api/auth/reset', 'GET /api/auth/registration', 'POST /api/auth/invitation', 'POST /api/auth/join', 'GET /api/health', 'GET /api/meta/callback',
  'POST /api/meta/deauthorize', 'POST /api/meta/data-deletion', 'GET /api/meta/deletion-status', 'GET /api/meta/authorize', 'GET /api/meta/invite/:token', 'GET /api/me',
  'GET /api/public/post-image', // Instagram fetches a post's picture; needs an encrypted link that expires (posts.test.ts)
]);
const fill = (p: string, id: string) => p.replace(/:[a-zA-Z]+/g, id);
const inject = (method: string, url: string, cookie?: string) => app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  payload: method === 'GET' ? undefined : '{}' });
const register = async (email: string) => {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, name: 'n', password: 'correct-horse-1', workspaceName: 'ws' } });
  const c = (res.cookies as any[]).find((x) => x.name === 'sid');
  return { cookie: `sid=${c.value}`, raw: c };
};

test('the route sweep sees the whole API', () => {
  const r = routes();
  assert.ok(r.length > 80, `only ${r.length} routes found`);
  assert.ok(r.some(([m, p]) => m === 'POST' && p === '/api/approvals/:id/decide'));
});

test('every non-public route refuses a request without a session', async () => {
  const id = '00000000-0000-4000-8000-000000000000';
  const open: string[] = [];
  for (const [method, path] of routes()) {
    if (PUBLIC.has(`${method} ${path}`)) continue;
    const res = await inject(method, fill(path, id));
    if (res.statusCode !== 401) open.push(`${method} ${path} → ${res.statusCode}`);
  }
  assert.deepEqual(open, []);
});

test("no route returns another workspace's data, whatever id it is given", async () => {
  const a = await register('a@sec.test'), b = await register('b@sec.test');
  const marker = 'Zx9SecretMarker';
  const biz = (await app.inject({ method: 'POST', url: '/api/businesses', headers: { cookie: a.cookie }, payload: { name: `${marker} Co`, description: marker } })).json().id;
  const prod = (await app.inject({ method: 'POST', url: `/api/businesses/${biz}/products`, headers: { cookie: a.cookie }, payload: { name: `${marker} TV`, kind: 'product' } })).json();
  const design = (await app.inject({ method: 'POST', url: `/api/businesses/${biz}/designs`, headers: { cookie: a.cookie },
    payload: { name: `${marker} poster`, width: 100, height: 100, document: { background: { type: 'solid', color: '#000000' }, layers: [] } } })).json();
  assert.ok(biz && prod.id && design.id);
  const leaks: string[] = [];
  for (const id of [biz, prod.id, design.id]) for (const [method, path] of routes()) {
    if (method !== 'GET' || !path.includes(':')) continue;
    const res = await inject(method, fill(path, id), b.cookie);
    if (res.statusCode < 300 && res.body.includes(marker)) leaks.push(`${path} (${id})`);
  }
  assert.deepEqual(leaks, []);
  // and writes against A's business from B change nothing
  for (const [method, path] of routes()) {
    if (method === 'GET' || !path.startsWith('/api/businesses/:id')) continue;
    const res = await inject(method, fill(path, biz), b.cookie);
    assert.ok(res.statusCode >= 400, `${method} ${path} → ${res.statusCode}`);
  }
  const still = await app.inject({ method: 'GET', url: `/api/businesses/${biz}`, headers: { cookie: a.cookie } });
  assert.equal(still.json().name, `${marker} Co`);
});

test('sessions, CSRF, headers and login throttling', async () => {
  const { raw, cookie } = await register('c@sec.test');
  assert.equal(raw.httpOnly, true); assert.equal(raw.secure, true); assert.equal(raw.sameSite, 'Lax');
  const form = await app.inject({ method: 'POST', url: '/api/businesses', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'name=x' });
  assert.equal(form.statusCode, 415);
  const h = (await app.inject({ method: 'GET', url: '/api/health' })).headers;
  assert.match(String(h['content-security-policy']), /default-src 'self'/);
  assert.match(String(h['content-security-policy']), /frame-ancestors 'self'/);
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.ok(h['strict-transport-security']);
  const stored = (await db.query("SELECT password_hash FROM users WHERE email = 'c@sec.test'")).rows[0].password_hash;
  assert.ok(!stored.includes('correct-horse-1'));
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'c@sec.test', password: 'wrong-password-1' } })).statusCode;
  assert.equal(last, 429);
});

test('the built frontend contains no server secrets', { skip: !existsSync('web/dist') && 'run npm run build first' }, () => {
  const files = readdirSync('web/dist/assets').map((f) => readFileSync(join('web/dist/assets', f), 'latin1')).join('\n');
  for (const s of ['sk-ant-', 'postgres://', 'adagency_dev', 'app-secret']) assert.ok(!files.includes(s), s); // the help text may name the variables, never their values
  for (const v of [process.env.ANTHROPIC_API_KEY, process.env.META_APP_SECRET, process.env.TOKEN_ENCRYPTION_KEY].filter((x) => x && x.length > 8)) assert.ok(!files.includes(v!));
});
