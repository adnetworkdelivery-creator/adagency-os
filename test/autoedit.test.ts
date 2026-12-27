import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, migrate, withTenant } from '../server/db.ts';
import { buildApp } from '../server/app.ts';
import { runOnce } from '../server/worker.ts';
import { analyzeAudio, analyzeVideo } from '../server/analyze.ts';
import { produceVideos, sanitizePlans, type Facts } from '../server/autoedit.ts';
import { clipEnd, docDuration, type VideoDoc } from '../shared/timeline.ts';

const db = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://adagency:adagency_dev@127.0.0.1:5432/adagency_test');
let app: Awaited<ReturnType<typeof buildApp>>;
const dir = mkdtempSync(join(tmpdir(), 'autoedit-fixtures-'));
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  process.env.UPLOAD_DIR ??= '/tmp/adagency-test-uploads';
  app = await buildApp(db, { openRegistration: true, ai: null });
  // Moving 3 s | black 1 s | moving 3 s | frozen 2 s: the black and frozen parts are dead time.
  const src = (f: string, d: number) => ['-f', 'lavfi', '-i', `${f}${f.includes('=') ? ':' : '='}s=320x180:r=30:d=${d}`];
  ff(...src('testsrc', 3), ...src('color=c=black', 1), ...src('testsrc2', 3), ...src('color=c=blue', 2),
    '-f', 'lavfi', '-i', 'sine=f=440:d=9', '-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0[v]', '-map', '[v]', '-map', '4:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'shots.mp4'));
  ff(...src('testsrc2', 5), '-f', 'lavfi', '-i', 'sine=f=300:d=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'talk.mp4'));
  // 120 BPM: strong click on the beat (0.13 s + k·0.5 s), weaker off-beat.
  ff('-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*880*t)*exp(-40*mod(t+10-0.13\\,0.5))+0.3*sin(2*PI*220*t)*exp(-30*mod(t+10-0.38\\,0.5))':s=44100:d=30", '-c:a', 'libmp3lame', join(dir, 'beat.mp3'));
  ff('-f', 'lavfi', '-i', 'sine=f=220:d=10', '-c:a', 'libmp3lame', join(dir, 'tone.mp3'));
  ff('-f', 'lavfi', '-i', 'color=c=0xFFAA00:s=200x200', '-frames:v', '1', join(dir, 'logo.png'));
});
after(async () => { await app.close(); await db.end(); });

async function call(method: string, url: string, cookie?: string, payload?: object) {
  const res = await app.inject({ method: method as any, url, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' ? undefined : JSON.stringify(payload ?? {}) });
  let body: any = null; try { body = res.json(); } catch { body = null; }
  return { status: res.statusCode, body, cookie: (res.cookies as any[]).find((c) => c.name === 'sid')?.value };
}
const register = async (email: string) => `sid=${(await call('POST', '/api/auth/register', undefined, { email, name: 'x', password: 'correct-horse-1', workspaceName: 'ws' })).cookie}`;
const upload = (cookie: string, url: string, name: string) => app.inject({
  method: 'POST', url, headers: { cookie, 'content-type': 'multipart/form-data; boundary=B', 'x-requested-with': 'fetch' },
  payload: Buffer.concat([Buffer.from(`--B\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), readFileSync(join(dir, name)), Buffer.from('\r\n--B--\r\n')]),
}).then((r) => r.json());
const drain = async () => { while (await runOnce(db)); };

test('analysis: dead time is skipped, beats and tempo are found', async () => {
  const v = await analyzeVideo(join(dir, 'shots.mp4'), 9, [3, 4, 7], true, 60_000);
  assert.ok(v.shots.length >= 2, JSON.stringify(v));
  for (const s of v.shots) assert.ok((s.end <= 3.05 || s.start >= 3.95) && s.end <= 7.1, `shot ${s.start}-${s.end} overlaps dead time`);
  assert.ok(v.deadSeconds >= 2.5 && v.deadSeconds <= 3.5, String(v.deadSeconds));
  const beat = await analyzeAudio(join(dir, 'beat.mp3'), 60_000);
  assert.ok(Math.abs(beat.bpm! - 120) < 1, JSON.stringify(beat));
  assert.ok(Math.abs(beat.offset - 0.13) < 0.04, JSON.stringify(beat));
  assert.equal((await analyzeAudio(join(dir, 'tone.mp3'), 60_000)).bpm, null); // no beat in a steady tone
});

test('AI plans are untrusted: unknown shots, invented numbers and prices are removed', () => {
  const f: Facts = { business: 'Easy Buy', product: 'Air Fryer', price: 'R999 (was R1,299)', offer: 'Free delivery', cta: 'Shop now', endLine: 'easybuy.test', instruction: '', description: '5 litre basket' };
  const [p] = sanitizePlans({ variations: [
    { style: 'fast', name: 'Punchy', rationale: 'r', hook: '50% off today!', cta: 'Buy now', endLine: 'easybuy.test', shots: [3, 99, 3, -1, 1],
      captions: [{ text: '5 litre basket', role: 'benefit' }, { text: 'Only R499', role: 'price' }, { text: 'Save 70%', role: 'offer' }] },
    { style: 'premium', shots: [] },
  ] }, ['fast', 'premium'], 5, f);
  assert.deepEqual(p.shots, [3, 1]);
  assert.equal(p.hook, 'Air Fryer'); // invented "50%" rejected
  assert.deepEqual(p.captions, [{ text: '5 litre basket', role: 'benefit' }, { text: 'R999 (was R1,299)', role: 'price' }]);
  assert.equal(p.cta, 'Buy now');
});

let owner: string, viewer: string, orgId: string, biz: string, other: string, product: string;
let shots: string, talk: string, beat: string, otherClip: string;

test('setup', async () => {
  owner = await register('o@a.test'); viewer = await register('v@a.test');
  orgId = (await call('GET', '/api/me', owner)).body.activeWorkspace.id;
  await call('POST', '/api/workspace/members', owner, { email: 'v@a.test', role: 'viewer' });
  await call('POST', '/api/workspaces/switch', viewer, { orgId });
  biz = (await call('POST', '/api/businesses', owner, { name: 'Easy Buy' })).body.id;
  other = (await call('POST', '/api/businesses', owner, { name: 'Other' })).body.id;
  const logo = (await upload(owner, `/api/businesses/${biz}/assets?kind=logo`, 'logo.png')).id;
  const r = await call('PATCH', `/api/businesses/${biz}`, owner, { logoAssetId: logo, currency: 'ZAR', website: 'https://easybuy.test',
    brand: { colors: [{ name: 'Navy', hex: '#1E2A78' }, { name: 'Gold', hex: '#FFC400' }], headingFont: 'Montserrat' }, adPreferences: { ctas: ['Shop now'] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  product = (await call('POST', `/api/businesses/${biz}/products`, owner, { name: 'Air Fryer', kind: 'product', price: 999, compareAtPrice: 1299, offer: 'Free delivery', imageAssetId: logo })).body.id;
  assert.ok(product);
  shots = (await upload(owner, `/api/businesses/${biz}/media?purpose=clip`, 'shots.mp4')).id;
  talk = (await upload(owner, `/api/businesses/${biz}/media?purpose=testimonial`, 'talk.mp4')).id;
  beat = (await upload(owner, `/api/businesses/${biz}/media?purpose=music&licence=royalty_free`, 'beat.mp3')).id;
  otherClip = (await upload(owner, `/api/businesses/${other}/media?purpose=clip`, 'talk.mp4')).id;
  assert.ok(shots && talk && beat && otherClip);
  await drain();
});

const req = (o: object = {}) => ({ name: 'Air Fryer launch', duration: 12, format: 'square', mediaIds: [shots, talk], musicId: beat, productId: product, styles: ['fast', 'premium'], useAi: false, ...o });

test('production requests are checked on the server', async () => {
  assert.equal((await call('POST', `/api/businesses/${biz}/productions`, viewer, req())).status, 403);
  assert.equal((await call('POST', `/api/businesses/${biz}/productions`, owner, req({ useAi: true }))).status, 400); // no AI key on this server
  assert.equal((await call('POST', `/api/businesses/${biz}/productions`, owner, req({ mediaIds: [otherClip] }))).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/productions`, owner, req({ mediaIds: [beat] }))).status, 400); // audio is not a clip
  assert.equal((await call('POST', `/api/businesses/${biz}/productions`, owner, req({ musicId: shots }))).status, 400);
  assert.equal((await call('POST', `/api/businesses/${biz}/productions`, owner, req({ styles: ['dance'] }))).status, 400);
  assert.equal((await call('POST', `/api/businesses/${other}/productions`, owner, req())).status, 400); // media of another business
});

const versionsOf = async (cookie: string) => (await call('GET', `/api/businesses/${biz}/productions`, cookie)).body;

test('rules production: editable timelines cut on the beat, branded, with ducked music and a CTA card', async () => {
  const r = await call('POST', `/api/businesses/${biz}/productions`, owner, req());
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await drain();
  const [p] = await versionsOf(viewer); // viewers can compare versions
  assert.equal(p.status, 'ready', p.error); assert.equal(p.planner, 'rules'); assert.equal(p.versions.length, 2);
  assert.deepEqual(p.versions.map((v: any) => v.style), ['fast', 'premium']);
  for (const v of p.versions) {
    const d: VideoDoc = v.video.document;
    const [main, over, captions, card, audio] = d.tracks;
    const texts = { clips: [...captions.clips, ...card.clips] };
    assert.equal(d.width, 1080); assert.equal(d.height, 1080); assert.equal(d.background, '#1E2A78');
    assert.ok(Math.abs(docDuration(d) - 12) < 0.6, `${v.style} duration ${docDuration(d)} ${JSON.stringify(main.clips.map((c: any) => [c.mediaId === talk ? "talk" : "shots", c.start, c.in, c.out]))}`);
    for (const c of main.clips) assert.ok(Math.abs((c.start / 0.5) - Math.round(c.start / 0.5)) < 0.01, `cut at ${c.start} is off the beat`);
    const endCard = Math.max(...main.clips.map(clipEnd));
    assert.ok(over.clips.some((c) => c.type === 'image' && c.start === 0), 'logo over the footage');
    assert.ok(texts.clips.some((c) => c.type === 'text' && c.text === 'Shop now' && c.start >= endCard), 'CTA on the end card');
    assert.ok(texts.clips.some((c) => c.type === 'text' && c.text.includes('R')), 'price shown');
    assert.ok(audio.clips.length >= 1 && audio.clips.every((c) => c.type === 'audio' && Math.abs(c.in - c.start - 0.13) < 0.05), 'music starts on its first beat');
    // Testimonial shots keep their sound; the music is ducked under them.
    for (const c of main.clips) if (c.type === 'video' && c.mediaId === talk) {
      assert.equal(c.volume, 1);
      assert.ok(audio.clips.some((a) => a.type === 'audio' && Math.abs(a.start - c.start) < 0.01 && a.volume < 0.5), 'music ducked');
    }
    for (const c of main.clips) if (c.type === 'video' && c.mediaId === shots) assert.ok((c.out <= 3.05 || c.in >= 3.95) && c.out <= 7.1, 'dead time used');
  }
  // The versions are ordinary videos: they open in the editor and render.
  const id = p.versions[0].videoId;
  assert.equal((await call('POST', `/api/videos/${id}/render`, owner)).status, 201);
  await drain();
  const [render] = (await call('GET', `/api/videos/${id}/renders`, owner)).body;
  assert.equal(render.status, 'ready', render.error);
});

test('AI production: the model picks shots and copy; numbers it invents are dropped and the cost is logged', async () => {
  const r = await call('POST', `/api/businesses/${biz}/productions`, owner, req({ styles: ['social', 'cinematic'], duration: 10, format: 'story' }));
  await withTenant(db, orgId, (tx) => tx.query(`UPDATE video_productions SET request = request || '{"useAi": true}' WHERE id = $1`, [r.body.id]));
  let seen: any;
  const fakeAi = async (q: any) => {
    seen = q;
    const shotCount = q.content.filter((c: any) => c.type === 'image').length;
    return { model: 'claude-opus-5-5', inputTokens: 3000, outputTokens: 800, refused: false, text: JSON.stringify({ variations: [
      { style: 'cinematic', name: 'Slow reveal', rationale: 'Moody', hook: 'Crispy without the oil', captions: [{ text: 'Free delivery', role: 'offer' }], cta: 'Order today', endLine: 'easybuy.test', shots: [shotCount - 1, 0] },
      { style: 'social', name: 'Scroll stopper', rationale: 'Fast', hook: 'Win 3 fryers!', captions: [{ text: 'x', role: 'price' }], cta: 'Shop now', endLine: 'easybuy.test', shots: [0, 1, 2] },
    ] }) };
  };
  await produceVideos(db, orgId, r.body.id, fakeAi);
  assert.ok(seen.content.some((c: any) => c.type === 'image'), 'shots are shown to the model as frames');
  assert.ok(seen.content.some((c: any) => c.type === 'text' && /R.999 \(was R.1,299\)/.test(c.text)), 'real price in the brief');
  const p = (await versionsOf(owner)).find((x: any) => x.id === r.body.id);
  assert.equal(p.planner, 'ai'); assert.ok(p.costUsd > 0);
  assert.deepEqual(p.versions.map((v: any) => v.name), ['Scroll stopper', 'Slow reveal']); // requested order
  const texts = (v: any) => v.video.document.tracks[2].clips.map((c: any) => c.text);
  assert.ok(texts(p.versions[1]).includes('Crispy without the oil'));
  assert.ok(!texts(p.versions[0]).includes('Win 3 fryers!'), 'invented prize removed');
  assert.ok(texts(p.versions[0]).some((t: string) => /^R.999 \(was R.1,299\)$/.test(t)), JSON.stringify(texts(p.versions[0]))); // price role uses the real price
  assert.equal(p.versions[0].video.document.height, 1920);
  const logged = await withTenant(db, orgId, async (tx) => (await tx.query(`SELECT count(*)::int AS n FROM ai_requests WHERE kind = 'video_production'`)).rows[0].n);
  assert.equal(logged, 1);
});

test('a production with no usable footage fails with a clear message', async () => {
  ff('-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'black.mp4'));
  const black = (await upload(owner, `/api/businesses/${biz}/media?purpose=clip`, 'black.mp4')).id;
  await drain();
  const r = await call('POST', `/api/businesses/${biz}/productions`, owner, req({ mediaIds: [black] }));
  await drain();
  const p = (await versionsOf(owner)).find((x: any) => x.id === r.body.id);
  assert.equal(p.status, 'failed'); assert.match(p.error, /No usable footage/);
});
