// Video project document, shared by the browser editor/preview and the server-side FFmpeg render.
// Times are seconds. Positions and sizes are fractions of the canvas, so a project survives aspect-ratio changes.

export type Box = { x: number; y: number; w: number; h: number };
export type Transition = { type: 'none' | 'fade' | 'slide' | 'dip'; duration: number };
export type VisualClip = {
  id: string; type: 'video' | 'image'; mediaId?: string; assetId?: string;
  start: number; in: number; out: number; speed: number; volume: number;
  fit: 'cover' | 'contain'; box: Box; zoom: number; panX: number; panY: number;
  brightness: number; contrast: number; saturation: number; // FFmpeg eq ranges: -1..1, 0..2, 0..3
  transition: Transition; // how the clip enters
};
export type TextClip = {
  id: string; type: 'text'; start: number; duration: number; text: string;
  font: string; bold: boolean; size: number; // px at a 1080 px short side
  color: string; background: string | null; x: number; y: number; align: 'left' | 'center' | 'right';
  animation: 'none' | 'fade' | 'slide-up' | 'pop';
};
export type AudioClip = { id: string; type: 'audio'; mediaId: string; start: number; in: number; out: number; volume: number; fadeIn: number; fadeOut: number };
export type Clip = VisualClip | TextClip | AudioClip;
export type Track = { id: string; kind: 'video' | 'text' | 'audio'; muted: boolean; hidden: boolean; clips: Clip[] };
/** Tracks are drawn in array order: later visual tracks sit on top. */
export type VideoDoc = { width: number; height: number; fps: number; background: string; tracks: Track[] };

export const MAX_DURATION = 600;
export const FORMATS = [
  { id: 'story', label: 'Vertical 9:16 (Reels, Stories, TikTok, Shorts)', width: 1080, height: 1920 },
  { id: 'portrait', label: 'Portrait 4:5 (Feed)', width: 1080, height: 1350 },
  { id: 'square', label: 'Square 1:1 (Feed)', width: 1080, height: 1080 },
  { id: 'landscape', label: 'Landscape 16:9 (YouTube, website)', width: 1920, height: 1080 },
] as const;

export const clipLength = (c: Clip) => (c.type === 'text' ? c.duration : (c.out - c.in) / (c.type === 'audio' ? 1 : c.speed));
export const clipEnd = (c: Clip) => c.start + clipLength(c);
export const docDuration = (d: VideoDoc) => Math.max(0, ...d.tracks.flatMap((t) => t.clips.map(clipEnd)));

/**
 * Seconds a visual clip keeps showing its last frame after it ends, so the next clip on the same track
 * can cross-fade or slide over it (the next clip starts where this one ends).
 */
export function holdAfter(track: Track, c: Clip) {
  if (c.type !== 'video' && c.type !== 'image') return 0;
  const end = clipEnd(c);
  const next = track.clips.find((n) => n !== c && (n.type === 'video' || n.type === 'image') && Math.abs(n.start - end) < 0.05 && n.transition.type !== 'none' && n.transition.type !== 'dip');
  return next && next.type !== 'text' && next.type !== 'audio' ? next.transition.duration : 0;
}

/** Entrance progress 0..1 of a clip's transition at timeline time t. */
export const transitionProgress = (c: VisualClip, t: number) =>
  c.transition.type === 'none' || c.transition.duration <= 0 ? 1 : Math.min(1, Math.max(0, (t - c.start) / c.transition.duration));

/** Text animation state at t: opacity, vertical offset (fraction of canvas height) and size factor. */
export function textAnim(c: TextClip, t: number) {
  const p = Math.min(1, Math.max(0, (t - c.start) / 0.4));
  const out = Math.min(1, Math.max(0, (clipEnd(c) - t) / 0.3));
  switch (c.animation) {
    case 'fade': return { alpha: Math.min(p, out), dy: 0, scale: 1 };
    case 'slide-up': return { alpha: Math.min(p, out), dy: 0.05 * (1 - p), scale: 1 };
    case 'pop': return { alpha: Math.min(1, p * 2), dy: 0, scale: 0.6 + 0.4 * p };
    default: return { alpha: 1, dy: 0, scale: 1 };
  }
}

/** Placement of a visual clip inside its box, in canvas pixels: the drawn size and top-left corner. */
export function placement(c: VisualClip, srcW: number, srcH: number, W: number, H: number) {
  const bw = c.box.w * W, bh = c.box.h * H;
  const k = (c.fit === 'cover' ? Math.max(bw / srcW, bh / srcH) : Math.min(bw / srcW, bh / srcH)) * c.zoom;
  const w = srcW * k, h = srcH * k;
  // Cover: pan moves the picture inside the box (-1..1). Contain: centred.
  const x = c.box.x * W + (bw - w) * (c.fit === 'cover' ? (c.panX + 1) / 2 : 0.5);
  const y = c.box.y * H + (bh - h) * (c.fit === 'cover' ? (c.panY + 1) / 2 : 0.5);
  return { w, h, x, y, bw, bh, bx: c.box.x * W, by: c.box.y * H };
}

export const blankVideo = (width: number, height: number): VideoDoc => ({
  width, height, fps: 30, background: '#000000',
  tracks: [
    { id: 'v1', kind: 'video', muted: false, hidden: false, clips: [] },
    { id: 'v2', kind: 'video', muted: false, hidden: false, clips: [] },
    { id: 't1', kind: 'text', muted: false, hidden: false, clips: [] },
    { id: 'a1', kind: 'audio', muted: false, hidden: false, clips: [] },
  ],
});

/** Styles of the automatic editor (Stage 7); their editing rules live in server/autoedit.ts. */
export const AUTO_STYLES = {
  fast: 'Fast-paced sales', premium: 'Premium product', cinematic: 'Cinematic presentation',
  promo: 'Promotion / discount', demo: 'Product demonstration', social: 'Short-form social',
} as const;
