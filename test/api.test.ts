import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { openRegistration: true });
});
after(async () => { await app.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object) {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  return { status: res.statusCode, body: res.body ? res.json() : null, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string, ws: string) => {
  const r = await call('POST', '/api/auth/register', undefined, { email, name: email.split('@')[0], password: 'correct-horse-1', workspaceName: ws });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return `sid=${r.cookie}`;
};

let alice: string, bob: string, carol: string, aliceOrg: string;

test('register creates owner workspace and session', async () => {
  alice = await register('alice@agency.test', 'Alice Agency');
  const me = await call('GET', '/api/me', alice);
  assert.equal(me.status, 200);
  assert.equal(me.body.activeWorkspace.role, 'owner');
  assert.ok(me.body.permissions.includes('members:manage'));
  aliceOrg = me.body.activeWorkspace.id;
  bob = await register('bob@other.test', 'Bob Brand');
  carol = await register('carol@agency.test', 'Carol Co');
});

test('duplicate email and bad login are rejected; good login works', async () => {
  assert.equal((await call('POST', '/api/auth/register', undefined, { email: 'ALICE@agency.test', name: 'x', password: 'correct-horse-1', workspaceName: 'x' })).status, 409);
  assert.equal((await call('POST', '/api/auth/login', undefined, { email: 'alice@agency.test', password: 'wrong-password' })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', undefined, { email: 'nobody@agency.test', password: 'wrong-password' })).status, 401);
  const ok = await call('POST', '/api/auth/login', undefined, { email: 'alice@agency.test', password: 'correct-horse-1' });
  assert.equal(ok.status, 200);
  assert.ok(ok.cookie);
});

test('unauthenticated and non-JSON requests are refused', async () => {
  assert.equal((await call('GET', '/api/me')).status, 401);
  const r = await app.inject({ method: 'POST', url: '/api/workspaces', headers: { cookie: alice, 'content-type': 'text/plain' }, payload: 'name=x' });
  assert.equal(r.statusCode, 415);
});

test('roles are enforced on the server', async () => {
  assert.equal((await call('POST', '/api/workspace/members', alice, { email: 'carol@agency.test', role: 'viewer' })).status, 200);
  const carolId = (await call('GET', '/api/workspace/members', alice)).body.find((m: any) => m.email === 'carol@agency.test').id;
  await call('POST', '/api/workspaces/switch', carol, { orgId: aliceOrg });

  // viewer: cannot rename, manage members or read audit
  assert.equal((await call('PATCH', '/api/workspace', carol, { name: 'Hijacked' })).status, 403);
  assert.equal((await call('GET', '/api/audit', carol)).status, 403);
  assert.equal((await call('POST', '/api/workspace/members', carol, { email: 'bob@other.test', role: 'owner' })).status, 403);

  // admin: can rename, cannot create owners or touch the owner
  assert.equal((await call('PATCH', `/api/workspace/members/${carolId}`, alice, { role: 'admin' })).status, 200);
  assert.equal((await call('PATCH', '/api/workspace', carol, { name: 'Alice Agency Ltd' })).status, 200);
  assert.equal((await call('POST', '/api/workspace/members', carol, { email: 'bob@other.test', role: 'owner' })).status, 403);
  const aliceId = (await call('GET', '/api/me', alice)).body.user.id;
  assert.equal((await call('DELETE', `/api/workspace/members/${aliceId}`, carol)).status, 403);

  // the last owner cannot be demoted
  assert.equal((await call('PATCH', `/api/workspace/members/${aliceId}`, alice, { role: 'admin' })).status, 400);
});

test('workspaces are isolated', async () => {
  // Bob is not a member of Alice's workspace
  assert.equal((await call('POST', '/api/workspaces/switch', bob, { orgId: aliceOrg })).status, 404);
  const bobAudit = await call('GET', '/api/audit', bob);
  assert.equal(bobAudit.status, 200);
  assert.ok(bobAudit.body.every((e: any) => e.target !== 'Alice Agency'));
  assert.ok(bobAudit.body.some((e: any) => e.target === 'Bob Brand'));

  // Database backstop: RLS hides tenant rows when no workspace is set, and limits them to the one set
  assert.equal((await db.query('SELECT count(*)::int AS n FROM audit_logs')).rows[0].n, 0);
  const rows = await withTenant(db, aliceOrg, async (tx) => (await tx.query('SELECT DISTINCT org_id FROM audit_logs')).rows);
  assert.deepEqual(rows.map((r) => r.org_id), [aliceOrg]);
  await assert.rejects(withTenant(db, aliceOrg, (tx) => tx.query("INSERT INTO audit_logs (org_id, action) SELECT id, 'x' FROM organizations WHERE id <> $1 LIMIT 1", [aliceOrg])));
});

test('audit log records actions; logout ends the session', async () => {
  const log = await call('GET', '/api/audit', alice);
  const actions = log.body.map((e: any) => e.action);
  for (const a of ['workspace.created', 'member.added', 'member.role_changed', 'workspace.renamed']) assert.ok(actions.includes(a), a);
  assert.equal((await call('POST', '/api/auth/logout', alice)).status, 200);
  assert.equal((await call('GET', '/api/me', alice)).status, 401);
});
