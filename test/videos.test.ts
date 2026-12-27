import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { runOnce } from '../server/worker.ts';
import { probe } from '../server/media.ts';
import { buildRender } from '../server/render.ts';
import { blankVideo, type VideoDoc } from '../shared/timeline.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;
const dir = mkdtempSync(join(tmpdir(), 'video-fixtures-'));
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const solid = (name: string, hex: string, d: number) =>
  ff('-f', 'lavfi', '-i', `color=c=${hex}:s=320x180:r=30:d=${d}`, '-f', 'lavfi', '-i', `sine=f=440:d=${d}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, name));

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  process.env.UPLOAD_DIR ??= '/tmp/adagency-test-uploads';
  app = await buildApp(db, { openRegistration: true, ai: null });
  solid('red.mp4', '0xFF0000', 2); solid('lime.mp4', '0x00FF00', 2);
  ff('-f', 'lavfi', '-i', 'sine=f=220:d=3', '-c:a', 'libmp3lame', join(dir, 'tone.mp3'));
  ff('-f', 'lavfi', '-i', 'color=c=0x0000FF:s=200x200', '-frames:v', '1', join(dir, 'blue.png'));
});
after(async () => { await app.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...headers, ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  let body: any = null; try { body = res.json(); } catch { body = null; }
  return { status: res.statusCode, body, headers: res.headers, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
const multipart = (cookie: string, url: string, name: string) => app.inject({
  method: 'POST', url, headers: { cookie, 'content-type': 'multipart/form-data; boundary=B', 'x-requested-with': 'fetch' },
  payload: Buffer.concat([Buffer.from(`--B\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), readFileSync(join(dir, name)), Buffer.from('\r\n--B--\r\n')]),
}).then((r) => r.json());
const drain = async () => { while (await runOnce(db)); };
// RGB of one pixel of a frame.
const pixel = (path: string, t: number, x: number, y: number) =>
  [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', path, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])].slice(0, 3); // 2×2: 4:2:0 video
const near = (got: number[], want: number[], tol = 45) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= tol), `pixel ${got} ≠ ${want}`);

const vclip = (o: object) => ({ type: 'video', in: 0, speed: 1, volume: 1, fit: 'cover', box: { x: 0, y: 0, w: 1, h: 1 }, zoom: 1, panX: 0, panY: 0, brightness: 0, contrast: 1, saturation: 1, transition: { type: 'none', duration: 0 }, ...o });

let owner: string, viewer: string, outsider: string, orgId: string, biz: string, other: string;
let red: string, lime: string, tone: string, blue: string, otherClip: string, videoId: string;
const doc = (): VideoDoc => {
  const d = blankVideo(320, 180);
  d.tracks[0].clips = [vclip({ id: 'r', mediaId: red, start: 0, out: 2 }), vclip({ id: 'g', mediaId: lime, start: 2, out: 2, transition: { type: 'fade', duration: 1 } })] as any;
  d.tracks[1].clips = [vclip({ id: 'b', type: 'image', assetId: blue, start: 1, out: 1, box: { x: 0.5, y: 0, w: 0.5, h: 1 } })] as any;
  d.tracks[2].clips = [{ id: 's', type: 'text', start: 0, duration: 4, text: 'SALE R99\n50% off', font: 'Inter', bold: true, size: 120, color: '#FFFFFF', background: '#000000CC', x: 0.5, y: 0.8, align: 'center', animation: 'pop' }];
  d.tracks[3].clips = [{ id: 'm', type: 'audio', mediaId: tone, start: 0, in: 0, out: 3, volume: 0.5, fadeIn: 0.5, fadeOut: 0.5 }];
  return d;
};

test('setup', async () => {
  owner = await register('o@v.test'); viewer = await register('v@v.test'); outsider = await register('x@v.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'v@v.test', role: 'viewer' });
  await call('POST', '/api/workspaces/switch', viewer, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
  red = (await multipart(owner, `/api/businesses/${biz}/media?purpose=clip`, 'red.mp4')).id;
  lime = (await multipart(owner, `/api/businesses/${biz}/media?purpose=clip`, 'lime.mp4')).id;
  tone = (await multipart(owner, `/api/businesses/${biz}/media?purpose=music&licence=own`, 'tone.mp3')).id;
  blue = (await multipart(owner, `/api/businesses/${biz}/assets?kind=image`, 'blue.png')).id;
  otherClip = (await multipart(owner, `/api/businesses/${other}/media?purpose=clip`, 'red.mp4')).id;
  assert.ok(red && lime && tone && blue && otherClip);
  await drain();
});

test('projects: validated against the business, its media and the tracks', async () => {
  const r = await call('POST', `/api/businesses/${biz}/videos`, owner, { name: 'Black Friday reel', document: doc() });
  assert.equal(r.status, 201, JSON.stringify(r.body)); videoId = r.body.id; assert.equal(r.body.version, 1);

  const bad = (mut: (d: any) => void) => { const d: any = doc(); mut(d); return call('POST', `/api/businesses/${biz}/videos`, owner, { name: 'x', document: d }); };
  assert.equal((await bad((d) => { d.tracks[3].clips[0].mediaId = otherClip; })).status, 400, 'media of another business');
  assert.equal((await bad((d) => { d.tracks[2].clips.push(d.tracks[3].clips[0]); d.tracks[2].clips[1].id = 'z'; })).status, 400, 'audio on a text track');
  assert.equal((await bad((d) => { d.tracks[0].clips[0].out = 9; })).status, 400, 'trim beyond source');
  assert.equal((await bad((d) => { d.tracks[0].clips[1].id = 'r'; })).status, 400, 'duplicate ids');
  assert.equal((await bad((d) => { d.tracks[0].clips[0].evil = 1; })).status, 400, 'unknown field');
  assert.equal((await bad((d) => { d.tracks[2].clips[0].font = "x'; rm"; })).status, 400, 'font names are plain');
  assert.equal((await bad((d) => { d.tracks[3].clips[0].mediaId = blue; })).status, 400, 'an image id is not media');
  assert.equal((await call('POST', `/api/businesses/${biz}/videos`, viewer, { name: 'x', document: doc() })).status, 403);
  assert.equal((await call('GET', `/api/videos/${videoId}`, outsider)).status, 404);

  const saved = await call('PUT', `/api/videos/${videoId}`, owner, { version: 1, name: 'Black Friday reel v2' });
  assert.equal(saved.body.version, 2);
  assert.equal((await call('PUT', `/api/videos/${videoId}`, owner, { version: 1, name: 'stale' })).status, 409);
});

test('render arguments: speed, safe text, layering', () => {
  const d = doc();
  (d.tracks[0].clips[0] as any).speed = 4; (d.tracks[0].clips[1] as any).speed = 0.25;
  const src = new Map(['r', 'g', 'b', 'm'].map((k) => [k, { path: `/x/${k}`, width: 320, height: 180, hasAudio: true }]));
  const { script, args, duration } = buildRender(d, src, new Map([['s', '/f.ttf']]), new Map([['s', '/t.txt']]), '/out.mp4');
  assert.match(script, /atempo=2,atempo=2/); assert.match(script, /atempo=0\.5,atempo=0\.5/);
  assert.match(script, /expansion=none/, 'user text is never expanded');
  assert.ok(script.indexOf('[c2]') < script.indexOf('[c3]') && script.indexOf('drawtext') > script.indexOf('[c3]'), 'tracks drawn bottom to top, text above');
  assert.equal(duration, 10); // the slowed clip starts at 2 s and lasts 2 / 0.25 = 8 s
  assert.ok(args.includes('-filter_complex_script'));
});

test('render: FFmpeg output matches the timeline', async () => {
  const r = await call('POST', `/api/videos/${videoId}/render`, owner);
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.status, 'queued');
  assert.equal((await call('POST', `/api/videos/${videoId}/render`, owner)).status, 409, 'one render at a time');
  assert.equal((await call('POST', `/api/videos/${videoId}/render`, viewer)).status, 403);
  await drain();
  const [done] = (await call('GET', `/api/videos/${videoId}/renders`, owner)).body;
  assert.equal(done.status, 'ready', done.error); assert.equal(done.progress, 1); assert.ok(done.sizeBytes > 1000);

  const { rows: [k] } = await withTenant(db, orgId, (tx) => tx.query('SELECT storage_key FROM video_renders WHERE id = $1', [done.id]));
  const out = join(process.env.UPLOAD_DIR!, k.storage_key);
  const p = await probe(out);
  assert.equal(p?.width, 320); assert.equal(p?.height, 180); assert.ok(p?.hasAudio); assert.ok(Math.abs(p!.duration - 4) < 0.1, `duration ${p?.duration}`);
  near(pixel(out, 0.5, 160, 60), [255, 0, 0]);   // red clip
  near(pixel(out, 1.5, 60, 60), [255, 0, 0]);    // left half still red
  near(pixel(out, 1.5, 260, 60), [0, 0, 255]);   // image overlay in the right half
  near(pixel(out, 2.5, 160, 60), [128, 128, 0], 50); // half-way through the cross-fade (red held under lime)
  near(pixel(out, 3.5, 160, 60), [0, 255, 0]);   // lime clip
  const caption = pixel(out, 3.5, 160, 145);    // text box over the bottom area
  assert.ok(caption[1] < 200, `caption drawn, got ${caption}`);

  const part = await call('GET', `/api/renders/${done.id}/file`, owner, undefined, { range: 'bytes=0-9' });
  assert.equal(part.status, 206);
  assert.equal((await call('GET', `/api/renders/${done.id}/file`, outsider)).status, 404);
  const actions = (await call('GET', '/api/audit', owner)).body.map((e: any) => e.action);
  assert.ok(actions.includes('video.render_requested') && actions.includes('video.created'));
});

test('a source deleted before rendering fails at once with a clear message', async () => {
  const d = doc();
  const victim = (await multipart(owner, `/api/businesses/${biz}/media?purpose=voiceover`, 'tone.mp3')).id;
  (d.tracks[3].clips[0] as any).mediaId = victim;
  const v = (await call('POST', `/api/businesses/${biz}/videos`, owner, { name: 'Doomed', document: d })).body;
  await drain();
  assert.equal((await call('POST', `/api/videos/${v.id}/render`, owner)).status, 201);
  assert.equal((await call('DELETE', `/api/media/${victim}`, owner)).status, 200);
  await drain();
  const [r] = (await call('GET', `/api/videos/${v.id}/renders`, owner)).body;
  assert.equal(r.status, 'failed'); assert.match(r.error, /deleted from the Media Library/);
  assert.equal((await call('POST', `/api/videos/${v.id}/render`, owner)).status, 400, 'checked again before queueing');
});

test('deleting a video removes its rendered files', async () => {
  const { rows } = await withTenant(db, orgId, (tx) => tx.query('SELECT storage_key FROM video_renders WHERE video_id = $1', [videoId]));
  const path = join(process.env.UPLOAD_DIR!, rows[0].storage_key);
  assert.ok(existsSync(path));
  assert.equal((await call('POST', `/api/videos/${videoId}/duplicate`, owner)).status, 201);
  assert.equal((await call('DELETE', `/api/videos/${videoId}`, viewer)).status, 403);
  assert.equal((await call('DELETE', `/api/videos/${videoId}`, owner)).status, 200);
  assert.ok(!existsSync(path));
  assert.equal((await call('GET', `/api/businesses/${biz}/videos`, owner)).body.length, 2); // the copy and "Doomed"
});
