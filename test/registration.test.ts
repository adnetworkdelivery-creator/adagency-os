import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const sent: { to: string; text: string }[] = [];
let mailWorks = true, ip = 1;
let app: Awaited<ReturnType<typeof buildApp>>;
before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { ai: null, meta: null, openRegistration: false, publicUrl: 'https://studio.test/', mail: async (to, _s, text) => { if (!mailWorks) throw new Error('smtp down'); sent.push({ to, text }); } });
});
after(async () => { await app.close(); await db.end(); });

const call = async (method: string, url: string, cookie?: string, payload?: object) => {
  const r = await app.inject({ method: method as any, url: `/api${url}`, headers: { 'x-forwarded-for': `10.1.0.${ip++}`, ...(cookie ? { cookie } : {}), ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: r.statusCode, body: r.json(), cookie: `sid=${(r.cookies as any[])[0]?.value}` };
};
const signUp = (email: string) => call('POST', '/auth/register', undefined, { email, name: 'n', password: 'correct-horse-1', workspaceName: 'Agency' });
const invite = async (cookie: string, email: string, role: string) => {
  const r = await call('POST', '/workspace/members', cookie, { email, role });
  return { ...r, body: { ...r.body, token: r.body.link?.split('/join#')[1] } };
};
const join = (token: string) => call('POST', '/auth/join', undefined, { token, name: 'New', password: 'correct-horse-1' });
const idOf = async (cookie: string, email: string) => (await call('GET', '/workspace/members', cookie)).body.find((m: any) => m.email === email).id;
let owner: string, admin: string;

test('the first account sets the server up, even in a race; after that sign-up is closed', async () => {
  assert.equal((await call('GET', '/auth/registration')).body.open, true);
  const both = await Promise.all([signUp('one@r.test'), signUp('two@r.test')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 403]);
  owner = both.find((r) => r.status === 201)!.cookie;
  assert.equal((await call('GET', '/auth/registration')).body.open, false);
  assert.equal((await signUp('three@r.test')).status, 403);
});

test('an invitation creates one account, with its own email and role', async () => {
  const i = await invite(owner, 'Admin@r.test', 'admin');
  assert.deepEqual([i.body.invited, i.body.emailed, sent[0].to], [true, true, 'admin@r.test']);
  assert.ok(sent[0].text.includes(`https://studio.test/join#${i.body.token}`));
  assert.deepEqual((await call('POST', '/auth/invitation', undefined, { token: i.body.token })).body, { email: 'admin@r.test', role: 'admin', workspace: 'Agency' });
  const list = (await call('GET', '/workspace/invitations', owner)).body;
  assert.equal(list.length, 1);
  assert.ok(!JSON.stringify(list).includes(i.body.token));
  const both = await Promise.all([join(i.body.token), join(i.body.token)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 400]);
  admin = both.find((r) => r.status === 201)!.cookie;
  const me = (await call('GET', '/me', admin)).body;
  assert.deepEqual([me.user.email, me.activeWorkspace.role, me.canCreateWorkspace], ['admin@r.test', 'admin', true]);
  assert.equal((await call('GET', '/workspace/invitations', owner)).body.length, 0);
});

test('expired, replaced and cancelled links do not work', async () => {
  const first = (await invite(owner, 'x@r.test', 'viewer')).body.token, second = (await invite(owner, 'x@r.test', 'editor')).body.token;
  assert.equal((await join(first)).status, 400);
  await db.query("UPDATE invitations SET expires_at = now() - interval '1 second'");
  assert.equal((await join(second)).status, 400);
  const third = (await invite(owner, 'x@r.test', 'editor')).body.token;
  const [{ id }] = (await call('GET', '/workspace/invitations', owner)).body;
  assert.equal((await call('DELETE', `/workspace/invitations/${id}`, owner)).status, 200);
  assert.equal((await join(third)).status, 400);
});

test('admins cannot invite, replace or cancel above their role; viewers cannot invite', async () => {
  assert.equal((await invite(admin, 'boss@r.test', 'owner')).status, 403);
  const { token } = (await invite(owner, 'boss@r.test', 'owner')).body;
  assert.equal((await invite(admin, 'boss@r.test', 'viewer')).status, 403);
  const [{ id }] = (await call('GET', '/workspace/invitations', admin)).body;
  assert.equal((await call('DELETE', `/workspace/invitations/${id}`, admin)).status, 403);
  assert.equal((await call('POST', '/auth/invitation', undefined, { token })).status, 200);
  const viewer = (await join((await invite(owner, 'viewer@r.test', 'viewer')).body.token)).cookie;
  assert.equal((await invite(viewer, 'y@r.test', 'viewer')).status, 403);
  assert.equal((await call('GET', '/workspace/invitations', viewer)).status, 403);
  assert.equal((await call('POST', '/workspaces', viewer, { name: 'Mine' })).status, 403);
});

test('a failed email is reported, and the link still works', async () => {
  mailWorks = false;
  const { body } = await invite(owner, 'client@r.test', 'client');
  mailWorks = true;
  assert.equal(body.emailed, false);
  const client = await join(body.token);
  assert.equal(client.status, 201);
  assert.deepEqual((await call('GET', '/businesses', client.cookie)).body, []); // nothing until a business is granted
});

test("another workspace cannot see or cancel the invitations, and a removed admin's links die", async () => {
  const other = (await call('POST', '/workspaces', admin, { name: 'Second' })).body.id;
  const org = (await call('GET', '/me', owner)).body.activeWorkspace.id;
  const [{ id }] = (await call('GET', '/workspace/invitations', owner)).body;
  assert.deepEqual((await call('GET', '/workspace/invitations', admin)).body, []);
  assert.equal((await call('DELETE', `/workspace/invitations/${id}`, admin)).status, 404);
  await call('POST', '/workspaces/switch', admin, { orgId: org });
  const back = (await invite(admin, 'backdoor@r.test', 'editor')).body.token;
  const mine = (await call('POST', '/workspaces/switch', admin, { orgId: other }), await invite(admin, 'mine@r.test', 'editor')).body.token;
  assert.equal((await call('DELETE', `/workspace/members/${await idOf(owner, 'admin@r.test')}`, owner)).status, 200);
  assert.equal((await join(back)).status, 400);
  assert.equal((await join(mine)).status, 201); // their own workspace is untouched
  assert.equal((await call('POST', '/auth/login', undefined, { email: 'mine@r.test', password: 'correct-horse-1' })).status, 200);
});
