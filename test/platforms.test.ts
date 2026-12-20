import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adaptLayers, adaptVideo, groupBySize, newOverlaps, PLACEMENTS, unionSafe, videoIssues, type BoxLayer } from '../shared/platforms.ts';
import { blankVideo, type TextClip, type VisualClip } from '../shared/timeline.ts';

// A typical 1080×1080 product poster: photo background, headline, product, price badge, CTA, logo.
const poster: BoxLayer[] = [
  { id: 'bg', type: 'image', x: 0, y: 0, width: 1080, height: 1080 },
  { id: 'logo', type: 'image', x: 40, y: 40, width: 160, height: 80 },
  { id: 'head', type: 'text', x: 90, y: 150, width: 900, height: 150, fontSize: 96 },
  { id: 'product', type: 'image', x: 240, y: 330, width: 600, height: 450 },
  { id: 'price', type: 'badge', x: 780, y: 620, width: 240, height: 240 },
  { id: 'cta', type: 'text', x: 340, y: 900, width: 400, height: 110, fontSize: 48, cornerRadius: 20 },
];

test('every placement: designs stay in bounds and out of the safe zone, without new text collisions', () => {
  for (const p of PLACEMENTS) {
    const out = adaptLayers(poster, { width: 1080, height: 1080 }, p, p.safe);
    const bg = out[0];
    assert.deepEqual([bg.x, bg.y, bg.width, bg.height], [0, 0, p.width, p.height], `${p.id}: background fills the canvas`);
    for (const l of out.slice(1)) {
      assert.ok(l.x >= p.safe.left * p.width - 0.01 && l.x + l.width <= (1 - p.safe.right) * p.width + 0.01, `${p.id}/${l.id} x ${l.x}+${l.width}`);
      assert.ok(l.y >= p.safe.top * p.height - 0.01 && l.y + l.height <= (1 - p.safe.bottom) * p.height + 0.01, `${p.id}/${l.id} y ${l.y}+${l.height}`);
      assert.ok(Math.abs(l.width / l.height - poster.find((x) => x.id === l.id)!.width / poster.find((x) => x.id === l.id)!.height) < 1e-6, `${p.id}/${l.id} keeps its shape`);
    }
    assert.equal(newOverlaps(poster, out), 0, p.id);
    // Text scales with its box and stays at least as large as a plain fit of the whole poster would make it.
    const head = out.find((l) => l.id === 'head')!;
    assert.ok(Math.abs(head.fontSize! / 96 - head.width / 900) < 1e-6);
    const room = Math.min((1 - p.safe.left - p.safe.right) * p.width / 1080, (1 - p.safe.top - p.safe.bottom) * p.height / 1080);
    assert.ok(head.fontSize! >= 96 * room * 0.9, `${p.id} headline ${head.fontSize}`);
  }
  // Square → story never shrinks the text; square → banner shrinks it but less than a plain fit would.
  const story = adaptLayers(poster, { width: 1080, height: 1080 }, { width: 1080, height: 1920 });
  assert.ok(story.find((l) => l.id === 'head')!.fontSize! >= 96);
  const banner = adaptLayers(poster, { width: 1080, height: 1080 }, { width: 1200, height: 628 });
  assert.ok(banner.find((l) => l.id === 'head')!.fontSize! > 96 * 628 / 1080, 'larger than a plain fit');
});

test('placements that share a size are adapted once, with the strictest safe zone', () => {
  const groups = groupBySize(['ig_reels', 'tiktok', 'ig_feed', 'fb_feed', 'web_banner']);
  assert.deepEqual(groups.map((g) => g.map((p) => p.id)), [['fb_feed', 'ig_feed'], ['ig_reels', 'tiktok'], ['web_banner']]);
  assert.deepEqual(unionSafe(groups[1]), { top: 0.14, bottom: 0.35, left: 0.06, right: 0.12 });
});

test('video adaptation: footage refits, captions wrap and move above the Reels buttons, logo stays visible', () => {
  const doc = blankVideo(1920, 1080);
  const full: VisualClip = { id: 'v', type: 'video', mediaId: 'm', start: 0, in: 0, out: 5, speed: 1, volume: 1, fit: 'cover', box: { x: 0, y: 0, w: 1, h: 1 }, zoom: 1, panX: 0, panY: 0, brightness: 0, contrast: 1, saturation: 1, transition: { type: 'none', duration: 0.5 } };
  const logo: VisualClip = { ...full, id: 'logo', type: 'image', mediaId: undefined, assetId: 'a', box: { x: 0.8, y: 0.85, w: 0.15, h: 0.12 }, fit: 'contain' };
  const cap: TextClip = { id: 't', type: 'text', start: 0, duration: 3, text: 'The new Smart TV 55 inch is now only R7,999 at Easy Buy', font: 'Inter', bold: true, size: 64, color: '#fff', background: null, x: 0.5, y: 0.9, align: 'center', animation: 'none' };
  doc.tracks[0].clips.push(full); doc.tracks[1].clips.push(logo); doc.tracks[2].clips.push(cap);
  const reels = PLACEMENTS.find((p) => p.id === 'ig_reels')!;
  const out = adaptVideo(doc, reels.width, reels.height, reels.safe);
  assert.equal(out.width, 1080); assert.equal(out.height, 1920);
  assert.deepEqual((out.tracks[0].clips[0] as VisualClip).box, full.box);
  const t = out.tracks[2].clips[0] as TextClip;
  assert.ok(t.text.includes('\n'), t.text);
  assert.equal(t.text.replace(/\n/g, ' '), cap.text, 'words unchanged');
  assert.ok(t.text.split('\n').every((l) => l.length * 64 * 0.55 <= 1080 * 0.84), t.text);
  assert.ok(t.y < 1 - 0.35, `caption above the buttons: ${t.y}`);
  const b = (out.tracks[1].clips[0] as VisualClip).box;
  assert.ok(b.y + b.h <= 1 - 0.35 + 1e-9 && b.x + b.w <= 1 - 0.06 + 1e-9, JSON.stringify(b));
  assert.equal(doc.width, 1920, 'source untouched');
});

test('rendered videos are checked against each placement', () => {
  const reels = PLACEMENTS.find((p) => p.id === 'ig_reels')!, tiktok = PLACEMENTS.find((p) => p.id === 'tiktok')!, banner = PLACEMENTS.find((p) => p.id === 'web_banner')!;
  assert.deepEqual(videoIssues({ width: 1080, height: 1920, duration: 30, sizeBytes: 20e6 }, reels), []);
  assert.deepEqual(videoIssues({ width: 1920, height: 1080, duration: 30, sizeBytes: 20e6 }, reels), ['needs 1080×1920']);
  assert.deepEqual(videoIssues({ width: 720, height: 1280, duration: 75, sizeBytes: 600 * 1024 ** 2 }, tiktok), ['low resolution (720×1280)', 'longer than 60 s', 'over 500 MB']);
  assert.ok(videoIssues({ width: 1200, height: 628, duration: 5, sizeBytes: 1 }, banner).includes('images only'));
});
