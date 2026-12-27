import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { runOnce } from '../server/worker.ts';
import { probe } from '../server/media.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;
const dir = mkdtempSync(join(tmpdir(), 'media-fixtures-'));
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const file = (name: string) => readFileSync(join(dir, name));

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  process.env.UPLOAD_DIR ??= '/tmp/adagency-test-uploads';
  app = await buildApp(db, { openRegistration: true, ai: null });
  // 4 s landscape clip with a hard cut at 2 s and a tone; 1 s silent portrait clip; 3 s MP3.
  ff('-f', 'lavfi', '-i', 'testsrc=d=2:s=320x240:r=25', '-f', 'lavfi', '-i', 'smptebars=d=2:s=320x240:r=25', '-f', 'lavfi', '-i', 'sine=f=440:d=4',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'clip.mp4'));
  ff('-f', 'lavfi', '-i', 'testsrc=d=1:s=1080x1920:r=25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'portrait.mov'));
  ff('-f', 'lavfi', '-i', 'sine=f=220:d=3', '-c:a', 'libmp3lame', join(dir, 'tone.mp3'));
  ff('-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', join(dir, 'red.png'));
});
after(async () => { await app.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...headers, ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  let body: any = null; try { body = res.json(); } catch { body = res.rawPayload; }
  return { status: res.statusCode, body, headers: res.headers, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
const upload = async (cookie: string, businessId: string, buf: Buffer, filename: string, query: string) => {
  const res = await app.inject({
    method: 'POST', url: `/api/businesses/${businessId}/media?${query}`,
    headers: { cookie, 'content-type': 'multipart/form-data; boundary=B', 'x-requested-with': 'fetch' },
    payload: Buffer.concat([Buffer.from(`--B\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), buf, Buffer.from('\r\n--B--\r\n')]),
  });
  return { status: res.statusCode, body: res.json() };
};
const drain = async () => { while (await runOnce(db)); };
const tmpLeft = () => { const t = join(process.env.UPLOAD_DIR!, 'tmp'); return existsSync(t) ? readdirSync(t).length : 0; };

let orgId: string;
const keys = async (id: string) => withTenant(db, orgId, async (tx) => (await tx.query('SELECT storage_key, poster_key, proxy_key FROM media WHERE id = $1', [id])).rows[0]);
let owner: string, viewer: string, client: string, outsider: string, biz: string, other: string;
let clip: any, portrait: any, tone: any;

test('setup', async () => {
  owner = await register('o@m.test'); viewer = await register('v@m.test'); client = await register('c@m.test'); outsider = await register('x@m.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  for (const [email, role, cookie] of [['v@m.test', 'viewer', viewer], ['c@m.test', 'client', client]] as const) {
    await call('POST', '/api/workspace/members', owner, { email, role });
    await call('POST', '/api/workspaces/switch', cookie, { orgId });
  }
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
  const clientId = (await call('GET', '/api/workspace/members', owner)).body.find((m: any) => m.email === 'c@m.test').id;
  assert.equal((await call('PUT', `/api/workspace/members/${clientId}/businesses`, owner, { businessIds: [biz] })).status, 200);
});

test('upload: probed by content, purpose and licence enforced, permissions', async () => {
  const r = await upload(owner, biz, file('clip.mp4'), 'Store tour.mp4', 'purpose=clip');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  clip = r.body;
  assert.equal(clip.kind, 'video'); assert.equal(clip.status, 'processing'); assert.equal(clip.title, 'Store tour');
  assert.equal(clip.width, 320); assert.equal(clip.height, 240); assert.equal(clip.hasAudio, true);
  assert.ok(Math.abs(clip.duration - 4) < 0.2); assert.equal(clip.fps, 25); assert.equal(clip.probe.videoCodec, 'h264');

  assert.equal((await upload(owner, biz, file('tone.mp3'), 'tone.mp3', 'purpose=clip')).status, 400); // audio as a video purpose
  assert.equal((await upload(owner, biz, file('clip.mp4'), 'a.mp4', 'purpose=music')).status, 400);   // video as music
  assert.equal((await upload(owner, biz, file('tone.mp3'), 'tone.mp3', 'purpose=music')).status, 400); // no licence
  assert.equal((await upload(owner, biz, Buffer.from('not a video at all'), 'fake.mp4', 'purpose=clip')).status, 400);
  assert.equal((await upload(owner, biz, file('red.png'), 'red.mp4', 'purpose=clip')).status, 400); // a still image is not video
  assert.equal((await upload(owner, biz, file('clip.mp4'), 'a.mp4', 'purpose=clip&extra=1')).status, 400);

  const t = await upload(owner, biz, file('tone.mp3'), 'Jingle.mp3', 'purpose=music&licence=royalty_free&licenceNote=Free%20music%20archive%2C%20CC0');
  assert.equal(t.status, 201); tone = t.body;
  assert.equal(tone.kind, 'audio'); assert.equal(tone.mime, 'audio/mpeg'); assert.equal(tone.licence, 'royalty_free'); assert.equal(tone.width, null);

  const p = await upload(owner, other, file('portrait.mov'), 'Vertical.mov', 'purpose=product_demo');
  assert.equal(p.status, 201); portrait = p.body; assert.equal(portrait.hasAudio, false);

  assert.equal((await upload(viewer, biz, file('tone.mp3'), 't.mp3', 'purpose=voiceover')).status, 403);
  assert.equal((await upload(client, biz, file('tone.mp3'), 't.mp3', 'purpose=voiceover')).status, 403);
  assert.equal((await upload(outsider, biz, file('tone.mp3'), 't.mp3', 'purpose=voiceover')).status, 404);

  process.env.MAX_MEDIA_BYTES = '1000';
  try { assert.equal((await upload(owner, biz, file('clip.mp4'), 'big.mp4', 'purpose=clip')).status, 413); }
  finally { delete process.env.MAX_MEDIA_BYTES; }
  assert.equal(tmpLeft(), 0, 'rejected uploads leave no temp files');
});

test('worker: poster, 720p proxy, scene cuts, waveform', async () => {
  await drain();
  const v = (await call('GET', `/api/media/${clip.id}`, owner)).body;
  assert.equal(v.status, 'ready'); assert.ok(v.hasPoster && v.hasProxy);
  assert.ok(v.scenes.some((s: number) => Math.abs(s - 2) < 0.2), `cut near 2 s, got ${v.scenes}`);
  assert.ok(v.peaks.length > 100 && v.peaks.length <= 1000 && Math.max(...v.peaks) > 0.1);
  assert.equal(v.storage_key, undefined, 'storage paths are never exposed');

  const vert = (await call('GET', `/api/media/${portrait.id}`, owner)).body;
  assert.equal(vert.status, 'ready'); assert.equal(vert.peaks, null);
  const pk = await keys(portrait.id);
  const pp = await probe(join(process.env.UPLOAD_DIR!, pk.proxy_key));
  assert.equal(pp?.width, 720); assert.equal(pp?.height, 1280); // short side capped at 720

  const a = (await call('GET', `/api/media/${tone.id}`, owner)).body;
  assert.equal(a.status, 'ready'); assert.equal(a.hasPoster, false); assert.equal(a.scenes, null); assert.ok(a.peaks.length > 100);
});

test('files: range requests for seeking, scoped to the business', async () => {
  const poster = await call('GET', `/api/media/${clip.id}/file?variant=poster`, owner);
  assert.equal(poster.status, 200); assert.equal(poster.headers['content-type'], 'image/jpeg');

  const full = await call('GET', `/api/media/${clip.id}/file?variant=proxy`, owner);
  const size = Number(full.headers['content-length']);
  assert.equal(full.status, 200); assert.equal(full.headers['accept-ranges'], 'bytes'); assert.ok(size > 1000);
  const part = await call('GET', `/api/media/${clip.id}/file?variant=proxy`, owner, undefined, { range: 'bytes=0-99' });
  assert.equal(part.status, 206); assert.equal(part.headers['content-range'], `bytes 0-99/${size}`); assert.equal(part.headers['content-length'], '100');
  const tail = await call('GET', `/api/media/${clip.id}/file?variant=proxy`, owner, undefined, { range: 'bytes=-10' });
  assert.equal(tail.headers['content-range'], `bytes ${size - 10}-${size - 1}/${size}`);
  assert.equal((await call('GET', `/api/media/${clip.id}/file?variant=proxy`, owner, undefined, { range: `bytes=${size + 5}-` })).status, 416);
  assert.equal((await call('GET', `/api/media/${tone.id}/file`, owner)).headers['content-type'], 'audio/mpeg');
  assert.equal((await call('GET', `/api/media/${tone.id}/file?variant=proxy`, owner)).status, 404);

  // client: read-only, only granted business
  assert.equal((await call('GET', `/api/media/${clip.id}/file?variant=proxy`, client)).status, 200);
  assert.equal((await call('GET', `/api/businesses/${biz}/media`, client)).body.length, 2);
  assert.equal((await call('GET', `/api/media/${portrait.id}`, client)).status, 404);
  assert.equal((await call('GET', `/api/businesses/${other}/media`, client)).status, 200);
  assert.equal((await call('GET', `/api/businesses/${other}/media`, client)).body.length, 0);
  assert.equal((await call('PATCH', `/api/media/${clip.id}`, client, { title: 'x' })).status, 403);
  assert.equal((await call('GET', `/api/media/${clip.id}/file`, outsider)).status, 404);
  assert.equal((await call('GET', `/api/media/${clip.id}/file?variant=thumbnail`, owner)).status, 400);
});

test('edit: rename, purpose must fit the file, music keeps a licence', async () => {
  const r = await call('PATCH', `/api/media/${clip.id}`, owner, { title: 'Store walkthrough', purpose: 'testimonial' });
  assert.equal(r.status, 200); assert.equal(r.body.title, 'Store walkthrough'); assert.equal(r.body.purpose, 'testimonial');
  assert.equal((await call('PATCH', `/api/media/${clip.id}`, owner, { purpose: 'music' })).status, 400);
  assert.equal((await call('PATCH', `/api/media/${tone.id}`, owner, { licence: null })).status, 400);
  assert.equal((await call('PATCH', `/api/media/${tone.id}`, owner, { purpose: 'voiceover', licence: null })).status, 200);
  assert.equal((await call('PATCH', `/api/media/${tone.id}`, viewer, { title: 'x' })).status, 403);
  assert.equal((await call('POST', `/api/media/${clip.id}/retry`, owner)).status, 409);
});

test('failed processing is retried, then reported, and can be run again', async () => {
  const r = await upload(owner, biz, file('portrait.mov'), 'broken.mov', 'purpose=clip');
  // Same bytes as the processed portrait clip: remove its derived files and the original so FFmpeg fails.
  const m = await keys(portrait.id);
  const backup = file('portrait.mov');
  for (const k of [m.storage_key, m.poster_key, m.proxy_key]) unlinkSync(join(process.env.UPLOAD_DIR!, k));
  for (let i = 0; i < 3; i++) { await db.query(`UPDATE jobs SET run_after = now() WHERE status = 'queued'`); await runOnce(db); }
  const failed = (await call('GET', `/api/media/${r.body.id}`, owner)).body;
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /Processing failed/);
  assert.equal((await db.query(`SELECT attempts FROM jobs WHERE status = 'failed'`)).rows[0].attempts, 3);

  // restore the original and process again
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(process.env.UPLOAD_DIR!, m.storage_key), backup);
  assert.equal((await call('POST', `/api/media/${r.body.id}/retry`, viewer)).status, 403);
  assert.equal((await call('POST', `/api/media/${r.body.id}/retry`, owner)).body.status, 'processing');
  await drain();
  assert.equal((await call('GET', `/api/media/${r.body.id}`, owner)).body.status, 'ready');
});

test('delete: shared files stay until the last copy is gone; audited', async () => {
  const dup = (await upload(owner, other, file('clip.mp4'), 'copy.mp4', 'purpose=clip')).body;
  await drain();
  const k = await keys(clip.id);
  const paths = [k.storage_key, k.poster_key, k.proxy_key].map((x: string) => join(process.env.UPLOAD_DIR!, x));
  assert.equal((await call('DELETE', `/api/media/${clip.id}`, viewer)).status, 403);
  assert.equal((await call('DELETE', `/api/media/${clip.id}`, owner)).status, 200);
  assert.ok(paths.every(existsSync), 'still used by the copy');
  assert.equal((await call('DELETE', `/api/media/${dup.id}`, owner)).status, 200);
  assert.ok(!paths.some(existsSync), 'removed with the last copy');
  assert.equal((await call('GET', `/api/media/${clip.id}`, owner)).status, 404);
  const actions = (await call('GET', '/api/audit', owner)).body.map((e: any) => e.action);
  for (const a of ['media.uploaded', 'media.updated', 'media.retried', 'media.deleted']) assert.ok(actions.includes(a), a);
});
