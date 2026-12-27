import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate } from '../server/db.ts';
import { buildApp } from '../server/app.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
const sent: { to: string; subject: string; text: string }[] = [];
let app: Awaited<ReturnType<typeof buildApp>>, ip = 1;
before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  app = await buildApp(db, { openRegistration: true, ai: null, meta: null, publicUrl: 'https://studio.test/', mail: async (to, subject, text) => { sent.push({ to, subject, text }); } });
});
after(async () => { await app.close(); await db.end(); });

// a new address per call, so the rate limit does not get in the way
const post = (url: string, payload: object, headers = {}, on = app) => on.inject({ method: 'POST', url: `/api/auth/${url}`, payload, headers: { 'x-forwarded-for': `10.0.0.${ip++}`, ...headers } });
const register = async (email: string) => `sid=${((await post('register', { email, name: 'n', password: 'old-password-1', workspaceName: 'ws' })).cookies as any[])[0].value}`;
const me = async (cookie: string) => (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode;
const login = async (email: string, password: string) => (await post('login', { email, password })).statusCode;
const settle = () => new Promise((r) => setTimeout(r, 150)); // the email is sent after the reply
const ask = async (email: string, headers = {}) => { sent.length = 0; const r = await post('forgot', { email }, headers); await settle(); return { r, token: sent[0]?.text.match(/https:\/\/studio\.test\/reset#(\S+)/)?.[1] ?? '' }; };

test('the emailed link changes the password once and signs out every device', async () => {
  const cookie = await register('a@pr.test');
  const { r, token } = await ask('A@pr.test', { host: 'evil.test' }); // the link never follows the request's Host
  assert.deepEqual([r.statusCode, sent[0].to], [200, 'a@pr.test']);
  assert.ok(token.length > 30);
  assert.ok(!sent[0].text.includes('evil.test'));
  const stored = (await db.query("SELECT encode(token_hash, 'escape') || encode(token_hash, 'base64') AS t FROM password_resets")).rows[0].t;
  assert.ok(!stored.includes(token)); // only its hash is stored
  const second = (await ask('a@pr.test')).token;

  assert.equal((await post('reset', { token, password: 'short' })).statusCode, 400);
  const both = await Promise.all([post('reset', { token, password: 'new-password-1' }), post('reset', { token, password: 'new-password-2' })]);
  assert.deepEqual(both.map((x) => x.statusCode).sort(), [200, 400]); // two at once: one wins
  const password = both[0].statusCode === 200 ? 'new-password-1' : 'new-password-2';
  assert.equal(await me(cookie), 401);
  assert.equal(await login('a@pr.test', 'old-password-1'), 401);
  assert.equal(await login('a@pr.test', password), 200);
  assert.equal((await post('reset', { token: second, password: 'other-password-1' })).statusCode, 400); // older links die too
  await settle();
  assert.equal(sent.at(-1)!.subject, 'Your password was changed');
  const org = (await db.query("SELECT org_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = 'a@pr.test'")).rows[0].org_id;
  const c = await db.connect();
  try {
    await c.query("BEGIN"); await c.query("SELECT set_config('app.org_id', $1, true)", [org]);
    assert.equal((await c.query("SELECT 1 FROM audit_logs WHERE action = 'user.password_reset'")).rowCount, 1);
  } finally { await c.query('ROLLBACK'); c.release(); }
});

test('an unknown address gets the same answer and no email', async () => {
  const known = await ask('a@pr.test'), unknown = await ask('nobody@pr.test');
  assert.deepEqual([unknown.r.statusCode, unknown.r.body, sent.length], [known.r.statusCode, known.r.body, 0]);
});

test('links expire, are limited per account, and only touch their own account', async () => {
  const cookie = await register('b@pr.test'), other = await register('c@pr.test');
  const { token } = await ask('b@pr.test');
  await ask('b@pr.test'); await ask('b@pr.test');
  await ask('b@pr.test');
  assert.equal(sent.length, 0); // a fourth within the hour is not sent
  await db.query("UPDATE password_resets SET expires_at = now() - interval '1 second'");
  assert.equal((await post('reset', { token, password: 'new-password-1' })).statusCode, 400);
  assert.equal(await me(cookie), 200); // a dead link changes nothing
  const fresh = (await ask('b@pr.test')).token;
  assert.equal((await post('reset', { token: fresh, password: 'new-password-1' })).statusCode, 200);
  assert.deepEqual([await me(cookie), await me(other), await login('c@pr.test', 'old-password-1')], [401, 200, 200]);
});

test('without email the server says so instead of pretending, and guessing is throttled', async () => {
  const plain = await buildApp(db, { openRegistration: true, ai: null, meta: null, mail: null, publicUrl: 'https://studio.test' });
  assert.equal((await post('forgot', { email: 'a@pr.test' }, {}, plain)).statusCode, 503);
  await plain.close();
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await post('reset', { token: 'x'.repeat(43), password: 'new-password-1' }, { 'x-forwarded-for': '10.9.9.9' })).statusCode;
  assert.equal(last, 429);
});
