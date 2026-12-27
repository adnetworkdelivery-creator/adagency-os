import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { backgroundPrompt, fluxConfigured, fluxImage, fluxSize, overlayProduct, productReference } from '../server/creative.ts';

test('fluxImage posts a multipart form (prompt, size, product photo) to FLUX.2 klein and decodes the image; errors carry the reason', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  let seen: any, fail = false, hits = 0, outages = 0;
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type']! }, body: Buffer.concat(chunks) }).formData();
    const img = form.get('input_image_0') as File | null;
    seen = { url: req.url, auth: req.headers.authorization, prompt: form.get('prompt'), width: form.get('width'), height: form.get('height'), image: img && Buffer.from(await img.arrayBuffer()) };
    res.setHeader('content-type', 'application/json');
    hits++;
    if (outages) { outages--; res.statusCode = 503; res.end('{}'); return; }
    if (fail) { res.statusCode = 429; res.end(JSON.stringify({ success: false, errors: [{ message: 'daily free allocation exceeded' }] })); return; }
    res.end(JSON.stringify({ success: true, result: { image: jpeg.toString('base64') } }));
  }).listen(0);
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  try {
    delete process.env.CLOUDFLARE_ACCOUNT_ID; delete process.env.CLOUDFLARE_API_TOKEN;
    assert.equal(fluxConfigured(), false);
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acc1'; process.env.CLOUDFLARE_API_TOKEN = 'tok';
    assert.equal(fluxConfigured(), true);
    const photo = Buffer.from('PNGDATA');
    assert.deepEqual(await fluxImage('x'.repeat(3000), { image: photo, width: 816, height: 1024 }, base), jpeg);
    assert.equal(seen.url, '/accounts/acc1/ai/run/@cf/black-forest-labs/flux-2-klein-4b');
    assert.equal(seen.auth, 'Bearer tok');
    assert.equal(seen.prompt.length, 2048);
    assert.deepEqual([seen.width, seen.height], ['816', '1024']);
    assert.deepEqual(seen.image, photo);
    await fluxImage('scene only', {}, base);
    assert.equal(seen.image, null);
    assert.deepEqual([seen.width, seen.height], ['1024', '1024']);
    hits = 0; outages = 2;
    assert.deepEqual(await fluxImage('x', { retryMs: 1 }, base), jpeg, 'recovers from a short outage');
    assert.equal(hits, 3);
    hits = 0; outages = 9;
    await assert.rejects(fluxImage('x', { retryMs: 1 }, base), /503/);
    assert.equal(hits, 3); outages = 0;
    hits = 0; fail = true;
    await assert.rejects(fluxImage('x', { retryMs: 1 }, base), /429: daily free allocation exceeded/);
    assert.equal(hits, 1, 'a used-up daily allowance is not retried');
  } finally { srv.close(); delete process.env.CLOUDFLARE_ACCOUNT_ID; delete process.env.CLOUDFLARE_API_TOKEN; }
});

test('fluxSize keeps the poster shape near its real pixels, within the model range, in multiples of 16', () => {
  assert.deepEqual(fluxSize(1080, 1080), { width: 1024, height: 1024 });
  assert.deepEqual(fluxSize(1080, 1350), { width: 1024, height: 1280 });
  assert.deepEqual(fluxSize(1080, 1920), { width: 1024, height: 1824 });
  assert.deepEqual(fluxSize(1200, 628), { width: 1200, height: 624 });
  assert.deepEqual(fluxSize(1920, 1080), { width: 1824, height: 1024 });
  assert.deepEqual(fluxSize(1920, 700), { width: 1920, height: 704 });
  assert.deepEqual(fluxSize(2480, 3508), { width: 1024, height: 1456 });
});

test('backgroundPrompt places the photographed product in a text-free scene, or draws the scene alone', () => {
  const b = { name: 'Kofi Bakes', industry: 'bakery', brand: { style: 'warm, rustic' } }, p = { name: 'Sourdough loaf', category: 'bread' };
  const withPhoto = backgroundPrompt(b, p, 'Christmas sale', true);
  assert.match(withPhoto, /^Christmas sale\. /);
  assert.match(withPhoto, /replace the white background of image 0 with a scene that suits the product \(Sourdough loaf \(bread\)\)/);
  assert.match(withPhoto, /exactly as it is in image 0: same position, size/);
  assert.match(withPhoto, /Style: warm, rustic/);
  assert.match(withPhoto, /No text/);
  const scene = backgroundPrompt(b, p);
  assert.doesNotMatch(scene, /image 0/);
  assert.match(scene, /Kofi Bakes, a bakery business, a setting that suits Sourdough loaf/);
  assert.doesNotMatch(backgroundPrompt({ name: 'X' }, null), /undefined|null/);
});

test('productReference puts the product in the poster\'s middle band on a white canvas of the poster\'s shape, max 512px', async () => {
  const red = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const { png: ref, box } = await productReference(red, 1080, 1350);
  const { data, info } = await sharp(ref).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [410, 512]);
  let [x0, y0, x1, y1] = [info.width, info.height, 0, 0];
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    const i = (y * info.width + x) * info.channels;
    if (data[i + 1] < 128) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  assert.ok(Math.abs((x0 + x1) / 2 - info.width / 2) <= 2, 'centred');
  assert.ok(x1 - x0 + 1 <= Math.round(410 * 0.72), 'at most 72% wide');
  assert.ok(Math.abs(y1 + 1 - Math.round(512 * 0.69)) <= 1, 'bottom at 69% of the height');
  assert.ok(y0 >= 512 * 0.33 - 1, 'top below the title area');
  assert.ok(Math.abs(box.left * 410 - x0) <= 1 && Math.abs(box.top * 512 - y0) <= 1 && Math.abs(box.width * 410 - (x1 - x0 + 1)) <= 1, 'box matches the pixels');
});

test('productReference follows the layout\'s product area and never leaves the canvas', async () => {
  const red = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const { box } = await productReference(red, 1000, 1000, { left: 0.5, top: 0.1, width: 0.4, height: 0.4 });
  assert.ok(Math.abs(box.left - 0.5) < 0.01 && Math.abs(box.top + box.height - 0.5) < 0.01, JSON.stringify(box));
  const { box: edge } = await productReference(red, 1000, 1000, { left: 0.9, top: 0.9, width: 1, height: 1 });
  assert.ok(edge.left >= 0 && edge.top >= 0 && edge.left + edge.width <= 1 && edge.top + edge.height <= 1, JSON.stringify(edge));
});

test('overlayProduct lays the sharp cut-out over the redrawn product it finds, else where the product was placed', async () => {
  const scene = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: '#0000ff' } }).jpeg().toBuffer();
  const cut = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ff0000ff' } }).png().toBuffer();
  const placed = { left: 0.3, top: 0.4, width: 0.4, height: 0.2 };
  const redBox = async (img: Buffer) => {
    const { data, info } = await sharp(img).raw().toBuffer({ resolveWithObject: true });
    let [x0, y0, x1, y1] = [1e9, 1e9, -1, -1];
    for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) { const i = (y * info.width + x) * info.channels; if (data[i] > 200 && data[i + 2] < 60) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } }
    return { x0, y0, x1, y1 };
  };
  let asked: { w: number; h: number } | null = null;
  // the model drew the product a little right of and below where it was placed
  const out = await overlayProduct(scene, cut, placed, async (crop) => { const m = await sharp(crop).metadata(); asked = { w: m.width!, h: m.height! }; return { left: 130, top: 60, width: 400, height: 200 }; });
  assert.deepEqual(asked, { w: 560, h: 280 }); // placed box padded by 20% each side
  const r = await redBox(out);
  assert.ok(Math.abs(r.x0 - (220 + 130 - 6)) <= 3 && Math.abs(r.x1 - (220 + 130 + 406)) <= 3, `x ${r.x0}-${r.x1}`);
  // nothing plausible found (far too small): falls back to the placed box
  const r2 = await redBox(await overlayProduct(scene, cut, placed, async () => ({ left: 0, top: 0, width: 10, height: 10 })));
  assert.ok(Math.abs(r2.x0 - (300 - 6)) <= 3 && Math.abs(r2.x1 - (700 + 6)) <= 3, `fallback x ${r2.x0}-${r2.x1}`);
});
