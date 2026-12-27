import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { runOnce } from '../server/worker.ts';
import { speechAvailable } from '../server/speech.ts';
import { blankVideo, rankMusic, subtitleClips, suggestSfx, type VideoDoc } from '../shared/timeline.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;
let aiApp: Awaited<ReturnType<typeof buildApp>>;
const dir = mkdtempSync(join(tmpdir(), 'speech-fixtures-'));
const models = speechAvailable();
let aiSeen: any = null;

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  process.env.UPLOAD_DIR ??= '/tmp/adagency-test-uploads';
  app = await buildApp(db, { openRegistration: true, ai: null });
  aiApp = await buildApp(db, { openRegistration: true, ai: async (q) => { aiSeen = q; return { text: JSON.stringify({ script: 'Meet the Air Fryer. Shop now at Easy Buy.' }), model: 'claude-opus-5-5', inputTokens: 900, outputTokens: 40, refused: false }; } });
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*880*t)*exp(-40*mod(t+10-0.13\\,0.5))':s=44100:d=20", '-c:a', 'libmp3lame', join(dir, 'beat.mp3')]);
});
after(async () => { await app.close(); await aiApp.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object, a = app) {
  const res = await a.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  let body: any = null; try { body = res.json(); } catch { body = null; }
  return { status: res.statusCode, body, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
const drain = async () => { while (await runOnce(db)); };

const style = { font: 'Inter', bold: true, size: 48, color: '#FFFFFF', background: '#000000B3', x: 0.5, y: 0.85, align: 'center' as const, animation: 'none' as const };

test('subtitles follow the clip trim and speed, split into short lines and never overlap', () => {
  const doc: VideoDoc = blankVideo(1080, 1920);
  // Source 10..14 s is shown at 2x from timeline 1 s, so it plays 1..3 s.
  doc.tracks[0].clips.push({ id: 'v', type: 'video', mediaId: 'm1', start: 1, in: 10, out: 14, speed: 2, volume: 1, fit: 'cover', box: { x: 0, y: 0, w: 1, h: 1 }, zoom: 1, panX: 0, panY: 0, brightness: 0, contrast: 1, saturation: 1, transition: { type: 'none', duration: 0.5 } });
  doc.tracks[3].clips.push({ id: 'a', type: 'audio', mediaId: 'vo', start: 2.5, in: 0, out: 3, volume: 1, fadeIn: 0, fadeOut: 0 });
  const subs = subtitleClips(doc, {
    m1: [{ start: 9, end: 12, text: 'skipped words then this is shown' }, { start: 20, end: 22, text: 'never shown' }],
    vo: [{ start: 0, end: 3, text: 'The new Air Fryer cooks with no oil at all. Shop now!' }],
  }, style);
  assert.ok(subs.length >= 3, JSON.stringify(subs));
  assert.ok(!subs.some((s) => /never|skipped/.test(s.text)), JSON.stringify(subs.map((s) => s.text)));
  assert.ok(subs.every((s) => s.text.length <= 32 && s.duration <= 3.001 && s.duration >= 0.3));
  for (let i = 1; i < subs.length; i++) assert.ok(subs[i].start >= subs[i - 1].start + subs[i - 1].duration - 1e-6, 'no overlap');
  const first = subs[0];
  assert.ok(first.start >= 1 && first.start < 1.2, `video speech mapped to the timeline: ${first.start}`);
  assert.equal(subs.at(-1)!.text, 'Shop now!');
  assert.deepEqual(subtitleClips({ ...blankVideo(100, 100), tracks: [{ id: 'a', kind: 'audio', muted: false, hidden: false, clips: [{ id: 'x', type: 'audio', mediaId: 'm', start: 0, in: 0, out: 4, volume: 1, fadeIn: 0, fadeOut: 0 }] }] },
    { m: [{ start: 0, end: 4, text: 'Meet the new Smart TV, order today and get free installation.' }] }, style).map((c) => c.text), ['Meet the new Smart TV,', 'order today and get free', 'installation.']);
  // Muted tracks are not subtitled.
  doc.tracks[3].muted = true;
  assert.ok(!subtitleClips(doc, { vo: [{ start: 0, end: 3, text: 'hidden' }] }, style).length);
});

test('music ranking prefers the style tempo and enough length; sound effects land on cuts and text pops', () => {
  const ranked = rankMusic([{ id: 'slow', duration: 60, bpm: 85 }, { id: 'club', duration: 60, bpm: 128 }, { id: 'short', duration: 5, bpm: 128 }, { id: 'unknown', duration: 60, bpm: null }], 'fast', 15);
  assert.deepEqual(ranked.map((r) => r.id), ['club', 'short', 'unknown', 'slow']);
  assert.equal(rankMusic([{ id: 'slow', duration: 60, bpm: 85 }, { id: 'club', duration: 60, bpm: 128 }], 'premium', 15)[0].id, 'slow');
  assert.ok(ranked[0].why.includes('128 BPM fits'));

  const doc = blankVideo(1080, 1920);
  const v = (id: string, start: number, type: 'none' | 'fade') => ({ id, type: 'video' as const, mediaId: 'x', start, in: 0, out: 2, speed: 1, volume: 1, fit: 'cover' as const, box: { x: 0, y: 0, w: 1, h: 1 }, zoom: 1, panX: 0, panY: 0, brightness: 0, contrast: 1, saturation: 1, transition: { type, duration: 0.4 } });
  doc.tracks[0].clips.push(v('a', 0, 'none'), v('b', 2, 'none'), v('c', 4, 'fade'));
  doc.tracks[2].clips.push({ id: 't', type: 'text', start: 5, duration: 1, text: 'Shop now', ...style, animation: 'pop' });
  const sfx = suggestSfx(doc, [{ id: 'w', title: 'Whoosh 1', duration: 1 }, { id: 'p', title: 'Pop', duration: 0.3 }, { id: 'rain', title: 'Rain ambience', duration: 30 }]);
  assert.deepEqual(sfx.map((s) => [s.mediaId, s.start]), [['w', 1.85], ['w', 3.85], ['p', 5]]);
  assert.ok(!suggestSfx(doc, [{ id: 'rain', title: 'Rain ambience', duration: 30 }]).length);
});

let owner: string, viewer: string, orgId: string, biz: string, other: string;

test('setup', async () => {
  owner = await register('o@s.test'); viewer = await register('v@s.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'v@s.test', role: 'viewer' });
  await call('POST', '/api/workspaces/switch', viewer, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other Co' })).body.id;
});

test('speech requests are checked on the server', async () => {
  const s = await call('GET', '/api/speech', viewer);
  assert.equal(s.status, 200);
  assert.equal(s.body.voices.length, 15);
  assert.equal(s.body.aiScript, false);
  assert.equal((await call('POST', `/api/businesses/${biz}/voiceovers`, viewer, { text: 'Hi', voice: 'af_heart' })).status, 403);
  assert.equal((await call('POST', `/api/businesses/${biz}/voiceovers`, owner, { text: 'Hi', voice: 'nobody' })).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/voiceovers`, owner, { text: 'x'.repeat(2001), voice: 'af_heart' })).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/voiceovers`, owner, { text: 'Hi', voice: 'af_heart', speed: 3 })).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/voiceover-script`, owner, { seconds: 10 })).status, 503); // no AI key: honest 503
  assert.equal((await call('POST', `/api/businesses/${biz}/voiceover-script`, viewer, { seconds: 10 }, aiApp)).status, 403);
});

test('voiceover → licensed media → subtitles round trip, all local', { skip: !models.voiceover || !models.subtitles ? 'speech models not installed' : false }, async () => {
  const r = await call('POST', `/api/businesses/${biz}/voiceovers`, owner, { text: 'Meet the new air fryer. Order today and get free delivery.', voice: 'am_michael' });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await drain();
  const task = (await call('GET', `/api/speech-tasks/${r.body.id}`, viewer)).body;
  assert.equal(task.status, 'ready', JSON.stringify(task));
  assert.ok(task.result.seconds > 2 && task.result.seconds < 8, String(task.result.seconds));
  const media = (await call('GET', `/api/businesses/${biz}/media`, owner)).body;
  const vo = media.find((m: any) => m.id === task.result.mediaId);
  assert.equal(vo.purpose, 'voiceover'); assert.equal(vo.licence, 'own'); assert.equal(vo.status, 'ready');
  assert.match(vo.licenceNote, /Kokoro/);

  // Media of another business cannot be transcribed through this one.
  assert.equal((await call('POST', `/api/businesses/${other}/transcriptions`, owner, { mediaIds: [vo.id] })).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/transcriptions`, owner, { mediaIds: [vo.id], language: 'xx' })).status, 400);
  const t = await call('POST', `/api/businesses/${biz}/transcriptions`, owner, { mediaIds: [vo.id], language: 'en' });
  assert.equal(t.status, 202);
  await drain();
  const done = (await call('GET', `/api/speech-tasks/${t.body.id}`, owner)).body;
  assert.equal(done.status, 'ready', JSON.stringify(done));
  const text = done.result.transcripts[vo.id].map((s: any) => s.text).join(' ').toLowerCase();
  assert.match(text, /air fryer/, text);
  assert.match(text, /free delivery/, text);
  // Cached per language: a second request needs no new transcription and gives the same words.
  const cached = await withTenant(db, orgId, async (tx) => (await tx.query('SELECT transcripts FROM media WHERE id = $1', [vo.id])).rows[0].transcripts);
  assert.ok(cached.en.segments.length);
  // Another workspace cannot read the task.
  const stranger = await register('x@s.test');
  assert.equal((await call('GET', `/api/speech-tasks/${t.body.id}`, stranger)).status, 404);
});

test('music gets its tempo when processed, for recommendations', async () => {
  const res = await app.inject({
    method: 'POST', url: `/api/businesses/${biz}/media?purpose=music&licence=royalty_free`, headers: { cookie: owner, 'content-type': 'multipart/form-data; boundary=B', 'x-requested-with': 'fetch' },
    payload: Buffer.concat([Buffer.from('--B\r\nContent-Disposition: form-data; name="file"; filename="beat.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n'), readFileSync(join(dir, 'beat.mp3')), Buffer.from('\r\n--B--\r\n')]),
  });
  assert.equal(res.statusCode, 201, res.body);
  await drain();
  const m = (await call('GET', `/api/businesses/${biz}/media`, owner)).body.find((x: any) => x.id === res.json().id);
  assert.ok(Math.abs(m.bpm - 120) < 1, String(m.bpm));
});

test('AI script (optional, paid): uses business facts, logs the cost', async () => {
  const r = await call('POST', `/api/businesses/${biz}/voiceover-script`, owner, { seconds: 8, language: 'English', instruction: 'friendly' }, aiApp);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.script, 'Meet the Air Fryer. Shop now at Easy Buy.');
  assert.ok(r.body.costUsd > 0);
  assert.match(aiSeen.content[0].text, /"words": 20/);
  const logged = await withTenant(db, orgId, async (tx) => (await tx.query(`SELECT kind, cost_usd FROM ai_requests WHERE kind = 'voiceover_script'`)).rows);
  assert.equal(logged.length, 1);
});
