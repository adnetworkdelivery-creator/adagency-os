// Social media placements (Stage 9): recommended sizes, safe zones and limits, plus automatic adaptation
// of a design (pixel layers) or a video (relative timeline) from one format to another.
// Specs are the platforms' published recommendations at the time of writing; platforms change them, so
// the UI shows them as guidance and checks, never as a guarantee of acceptance.
import type { VideoDoc } from './timeline.ts';

/** Fractions of the canvas to keep clear of text and logos (platform buttons, captions, profile bar). */
export type Safe = { top: number; bottom: number; left: number; right: number };
export type Placement = {
  id: string; label: string; width: number; height: number; kinds: ('image' | 'video')[];
  safe: Safe; maxSeconds: number | null; maxVideoMB: number | null; maxImageMB: number | null; note: string;
};
const NONE: Safe = { top: 0, bottom: 0, left: 0, right: 0 };

export const PLACEMENTS: Placement[] = [
  { id: 'fb_feed', label: 'Facebook Feed', width: 1080, height: 1350, kinds: ['image', 'video'], safe: NONE, maxSeconds: 240 * 60, maxVideoMB: 4096, maxImageMB: 30, note: '4:5 shows largest in the feed; 1:1 also works.' },
  { id: 'ig_feed', label: 'Instagram Feed', width: 1080, height: 1350, kinds: ['image', 'video'], safe: NONE, maxSeconds: 60 * 60, maxVideoMB: 4096, maxImageMB: 30, note: '4:5 shows largest in the feed; 1:1 also works.' },
  { id: 'ig_stories', label: 'Instagram Stories', width: 1080, height: 1920, kinds: ['image', 'video'], safe: { top: 0.14, bottom: 0.2, left: 0.05, right: 0.05 }, maxSeconds: 60, maxVideoMB: 4096, maxImageMB: 30, note: 'Keep text out of the top 14 % and bottom 20 % (profile bar, reply box). Longer videos are split into cards.' },
  { id: 'ig_reels', label: 'Instagram Reels', width: 1080, height: 1920, kinds: ['video'], safe: { top: 0.14, bottom: 0.35, left: 0.06, right: 0.06 }, maxSeconds: 90, maxVideoMB: 4096, maxImageMB: null, note: 'Bottom 35 % holds the caption and buttons. 90 s or less is recommended for ads.' },
  { id: 'fb_reels', label: 'Facebook Reels', width: 1080, height: 1920, kinds: ['video'], safe: { top: 0.14, bottom: 0.35, left: 0.06, right: 0.06 }, maxSeconds: 90, maxVideoMB: 4096, maxImageMB: null, note: 'Same layout as Instagram Reels.' },
  { id: 'tiktok', label: 'TikTok', width: 1080, height: 1920, kinds: ['video'], safe: { top: 0.07, bottom: 0.2, left: 0.06, right: 0.12 }, maxSeconds: 60, maxVideoMB: 500, maxImageMB: null, note: 'Right side holds the like/share buttons. 9–15 s performs best; up to 60 s recommended.' },
  { id: 'yt_shorts', label: 'YouTube Shorts', width: 1080, height: 1920, kinds: ['video'], safe: { top: 0.08, bottom: 0.2, left: 0.06, right: 0.12 }, maxSeconds: 60, maxVideoMB: null, maxImageMB: null, note: 'Up to 60 s is recommended for Shorts ads.' },
  { id: 'web_video', label: 'Website / YouTube video (16:9)', width: 1920, height: 1080, kinds: ['image', 'video'], safe: NONE, maxSeconds: null, maxVideoMB: null, maxImageMB: null, note: 'Full HD hero video or banner.' },
  { id: 'web_hero', label: 'Website hero banner', width: 1920, height: 700, kinds: ['image'], safe: NONE, maxSeconds: null, maxVideoMB: null, maxImageMB: null, note: 'Wide strip across the top of a page. Phones usually crop the sides.' },
  { id: 'web_banner', label: 'Website banner / link ad (1.91:1)', width: 1200, height: 628, kinds: ['image'], safe: NONE, maxSeconds: null, maxVideoMB: null, maxImageMB: 30, note: 'Also the Facebook link-ad image size.' },
  { id: 'web_mrec', label: 'Website display ad 300×250', width: 300, height: 250, kinds: ['image'], safe: NONE, maxSeconds: null, maxVideoMB: null, maxImageMB: 0.15, note: 'Ad networks usually cap this size at 150 KB: export as JPG.' },
];

/** Placements that share one canvas size, so one adapted copy serves them all. */
export function groupBySize(ids: string[]) {
  const out = new Map<string, Placement[]>();
  for (const p of PLACEMENTS.filter((x) => ids.includes(x.id))) out.set(`${p.width}x${p.height}`, [...(out.get(`${p.width}x${p.height}`) ?? []), p]);
  return [...out.values()];
}
/** The strictest safe zone of several placements of the same size. */
export const unionSafe = (ps: Placement[]): Safe => ({
  top: Math.max(0, ...ps.map((p) => p.safe.top)), bottom: Math.max(0, ...ps.map((p) => p.safe.bottom)),
  left: Math.max(0, ...ps.map((p) => p.safe.left)), right: Math.max(0, ...ps.map((p) => p.safe.right)),
});

// ---------------------------------------------------------------- video
const AVG_CHAR = 0.55; // average glyph width in em, enough to decide where to wrap

/**
 * A copy of the video at a new size. Footage refits itself (boxes are relative, "cover" crops);
 * captions and logos move inside the safe zone, and lines too wide for the new frame are wrapped.
 */
export function adaptVideo(doc: VideoDoc, width: number, height: number, safe: Safe = NONE): VideoDoc {
  const d: VideoDoc = structuredClone({ ...doc, width, height });
  const px = Math.min(width, height) / 1080; // text size is in px at a 1080 px short side
  const top = safe.top + 0.02, bottom = 1 - safe.bottom - 0.02, left = safe.left + 0.02, right = 1 - safe.right - 0.02;
  for (const t of d.tracks) for (const c of t.clips) {
    if (c.type === 'text') {
      const maxChars = Math.max(8, Math.floor(((right - left) * width) / (c.size * px * AVG_CHAR)));
      c.text = c.text.split('\n').map((l) => wrap(l, maxChars)).join('\n');
      const lines = c.text.split('\n').length, half = (lines * c.size * px * 1.25) / 2 / height + 0.01;
      c.y = Math.min(Math.max(c.y, top + half), bottom - half);
      c.x = c.align === 'center' ? Math.min(Math.max(c.x, left + 0.1), right - 0.1) : c.align === 'left' ? Math.max(c.x, left) : Math.min(c.x, right);
    } else if ((c.type === 'video' || c.type === 'image') && !(c.box.w >= 0.95 && c.box.h >= 0.95)) {
      // Overlays (logo, picture-in-picture) keep their size and move inside the safe zone.
      const b = c.box;
      b.x = Math.min(Math.max(b.x, safe.left), Math.max(safe.left, 1 - safe.right - b.w));
      b.y = Math.min(Math.max(b.y, safe.top), Math.max(safe.top, 1 - safe.bottom - b.h));
    }
  }
  return d;
}
function wrap(line: string, max: number) {
  if (line.length <= max) return line;
  const out: string[] = [];
  for (const w of line.split(' ')) { const l = out.length - 1; if (l >= 0 && (out[l] + ' ' + w).length <= max) out[l] += ' ' + w; else out.push(w); }
  return out.join('\n');
}

/** Problems of a rendered video for a placement (empty when it fits). */
export function videoIssues(v: { width: number; height: number; duration: number; sizeBytes: number | null }, p: Placement) {
  const issues: string[] = [];
  if (!p.kinds.includes('video')) issues.push('images only');
  if (Math.abs(v.width / v.height - p.width / p.height) > 0.02) issues.push(`needs ${p.width}×${p.height}`);
  else if (v.width < p.width * 0.99) issues.push(`low resolution (${v.width}×${v.height})`);
  if (p.maxSeconds && v.duration > p.maxSeconds + 0.5) issues.push(`longer than ${p.maxSeconds >= 120 ? `${Math.round(p.maxSeconds / 60)} min` : `${p.maxSeconds} s`}`);
  if (p.maxVideoMB && v.sizeBytes && v.sizeBytes > p.maxVideoMB * 1024 ** 2) issues.push(`over ${p.maxVideoMB} MB`);
  return issues;
}

// ---------------------------------------------------------------- design
/** The geometry a design layer needs to be adapted (see web/src/design/types.ts). */
export type BoxLayer = { id: string; type: string; x: number; y: number; width: number; height: number; rotation?: number;
  fontSize?: number; letterSpacing?: number; strokeWidth?: number; cornerRadius?: number; shadowBlur?: number; shadowOffsetX?: number; shadowOffsetY?: number };

/**
 * A design's layers on a new canvas. Full-bleed layers (backgrounds, photos covering the canvas) stretch to it;
 * the others keep their relative position and scale by the geometric mean of the two size ratios (so text stays
 * readable across very different shapes), stepping down towards a plain uniform fit only while text would
 * collide. Everything but full-bleed layers is kept inside the safe zone.
 */
export function adaptLayers<L extends BoxLayer>(layers: L[], from: { width: number; height: number }, to: { width: number; height: number }, safe: Safe = NONE): L[] {
  const rx = to.width / from.width, ry = to.height / from.height, floor = Math.min(rx, ry);
  let out = place(layers, from, to, safe, Math.sqrt(rx * ry));
  for (let k = Math.sqrt(rx * ry) * 0.93; k > floor && newOverlaps(layers, out) > 0; k *= 0.93) out = place(layers, from, to, safe, k);
  return newOverlaps(layers, out) > 0 ? place(layers, from, to, safe, floor) : out;
}
function place<L extends BoxLayer>(layers: L[], from: { width: number; height: number }, to: { width: number; height: number }, safe: Safe, k: number): L[] {
  const rx = to.width / from.width, ry = to.height / from.height;
  const L = safe.left * to.width, R = (1 - safe.right) * to.width, T = safe.top * to.height, B = (1 - safe.bottom) * to.height;
  return layers.map((l0) => {
    const l = { ...l0 };
    if (l.width >= from.width * 0.9 && l.height >= from.height * 0.9 && !l.rotation)
      return { ...l, x: l.x * rx, y: l.y * ry, width: l.width * rx, height: l.height * ry };
    const s = Math.min(k, ((R - L) * 0.96) / l.width, ((B - T) * 0.96) / l.height);
    const cx = (l.x + l.width / 2) * rx, cy = (l.y + l.height / 2) * ry;
    l.width *= s; l.height *= s;
    l.x = Math.min(Math.max(cx - l.width / 2, L), R - l.width);
    l.y = Math.min(Math.max(cy - l.height / 2, T), B - l.height);
    for (const key of ['fontSize', 'letterSpacing', 'strokeWidth', 'cornerRadius', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY'] as const) if (typeof l[key] === 'number') (l as BoxLayer)[key] = l[key]! * s;
    return l;
  });
}

/** Pairs of text-bearing layers that overlap now but did not before adaptation: worth a look. */
export function newOverlaps(before: BoxLayer[], after: BoxLayer[]) {
  const textual = (l: BoxLayer) => l.type === 'text' || l.type === 'badge';
  const hit = (a: BoxLayer, b: BoxLayer) => {
    const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x), h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return w > 0 && h > 0 && w * h > 0.1 * Math.min(a.width * a.height, b.width * b.height);
  };
  let n = 0;
  for (let i = 0; i < after.length; i++) for (let j = i + 1; j < after.length; j++)
    if (textual(after[i]) && textual(after[j]) && hit(after[i], after[j]) && !hit(before[i], before[j])) n++;
  return n;
}
