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

// ---------------------------------------------------------------- Stage 8: audio
/** Local Kokoro voices (Apache-2.0). `sid` is the speaker index in the model, `lang` the espeak-ng language. */
export const VOICES = [
  { id: 'af_heart', sid: 3, lang: 'en-us', label: 'English (US) · Heart — warm female' },
  { id: 'af_bella', sid: 2, lang: 'en-us', label: 'English (US) · Bella — bright female' },
  { id: 'am_michael', sid: 16, lang: 'en-us', label: 'English (US) · Michael — steady male' },
  { id: 'am_adam', sid: 11, lang: 'en-us', label: 'English (US) · Adam — deep male' },
  { id: 'bf_emma', sid: 21, lang: 'en', label: 'English (UK) · Emma — female' },
  { id: 'bm_george', sid: 26, lang: 'en', label: 'English (UK) · George — male' },
  { id: 'ef_dora', sid: 28, lang: 'es', label: 'Spanish · Dora — female' },
  { id: 'em_alex', sid: 29, lang: 'es', label: 'Spanish · Alex — male' },
  { id: 'ff_siwis', sid: 30, lang: 'fr', label: 'French · Siwis — female' },
  { id: 'if_sara', sid: 35, lang: 'it', label: 'Italian · Sara — female' },
  { id: 'im_nicola', sid: 36, lang: 'it', label: 'Italian · Nicola — male' },
  { id: 'pf_dora', sid: 42, lang: 'pt-br', label: 'Portuguese (BR) · Dora — female' },
  { id: 'pm_alex', sid: 43, lang: 'pt-br', label: 'Portuguese (BR) · Alex — male' },
  { id: 'hf_alpha', sid: 31, lang: 'hi', label: 'Hindi · Alpha — female' },
  { id: 'hm_omega', sid: 33, lang: 'hi', label: 'Hindi · Omega — male' },
] as const;
export type VoiceId = (typeof VOICES)[number]['id'];

/** Languages for automatic subtitles (Whisper codes). '' detects the language. */
export const SUBTITLE_LANGUAGES = { '': 'Detect automatically', en: 'English', af: 'Afrikaans', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian',
  pt: 'Portuguese', nl: 'Dutch', hi: 'Hindi', ar: 'Arabic', zh: 'Chinese', ja: 'Japanese' } as const;

export type Segment = { start: number; end: number; text: string };

/**
 * Subtitle text clips for every audible video/audio clip whose source has a transcript.
 * Source times map onto the timeline through the clip's trim and speed; long sentences split into
 * short lines (≤ maxChars, ≤ 3 s), timed in proportion to their length.
 */
export function subtitleClips(doc: VideoDoc, transcripts: Record<string, Segment[]>, style: Omit<TextClip, 'id' | 'start' | 'duration' | 'text' | 'type'>, maxChars = 32): TextClip[] {
  const lines: { start: number; end: number; text: string }[] = [];
  for (const t of doc.tracks) {
    if (t.muted || t.kind === 'text') continue;
    for (const c of t.clips) {
      if (c.type === 'text' || c.type === 'image' || !c.mediaId || c.volume <= 0 || !transcripts[c.mediaId]) continue;
      const speed = c.type === 'video' ? c.speed : 1;
      for (const s of transcripts[c.mediaId]) {
        const a = Math.max(s.start, c.in), b = Math.min(s.end, c.out);
        if (b - a < 0.2 || !s.text.trim()) continue;
        // Keep only the share of words inside the trim (proportional), so a cut sentence is not shown whole.
        const words = s.text.trim().split(/\s+/), n = words.length, span = s.end - s.start || 1;
        const kept = words.slice(Math.floor(((a - s.start) / span) * n), Math.ceil(((b - s.start) / span) * n));
        if (kept.length) lines.push(...chunk(kept, c.start + (a - c.in) / speed, c.start + (b - c.in) / speed, maxChars));
      }
    }
  }
  lines.sort((x, y) => x.start - y.start);
  for (let i = 0; i < lines.length - 1; i++) lines[i].end = Math.min(lines[i].end, lines[i + 1].start); // never two subtitles at once
  return lines.filter((l) => l.end - l.start >= 0.3).map((l, i) => ({ id: `sub${i}`, type: 'text', start: r3(l.start), duration: r3(l.end - l.start), text: l.text, ...style }));
}
const r3 = (n: number) => Math.round(n * 1000) / 1000;
function chunk(words: string[], start: number, end: number, maxChars: number) {
  const pieces: string[] = [];
  for (const w of words) {
    const last = pieces.length - 1;
    // A line ends at a sentence end, or at a comma once it holds a few words.
    if (last >= 0 && (pieces[last] + ' ' + w).length <= maxChars && !/[.!?]$/.test(pieces[last]) && !(/[,;:]$/.test(pieces[last]) && pieces[last].length > 12)) pieces[last] += ' ' + w; else pieces.push(w);
  }
  const total = pieces.reduce((s, p) => s + p.length, 0);
  let t = start;
  return pieces.map((p) => { const d = ((end - start) * p.length) / total; const l = { start: t, end: Math.min(t + d, t + 3), text: p }; t += d; return l; });
}

/** Tempo (BPM) that suits each automatic style; half- or double-time also fits. */
export const STYLE_TEMPO: Record<keyof typeof AUTO_STYLES, [number, number]> = {
  fast: [118, 140], premium: [80, 105], cinematic: [65, 100], promo: [110, 130], demo: [90, 115], social: [110, 130],
};

/** Ranks music for a style and length: tempo fit (60 %) and whether the track covers the video (40 %). */
export function rankMusic<T extends { id: string; duration: number; bpm: number | null }>(tracks: T[], style: keyof typeof AUTO_STYLES, seconds: number) {
  const [lo, hi] = STYLE_TEMPO[style];
  const fit = (b: number) => (b >= lo && b <= hi ? 1 : Math.max(0, 1 - Math.min(Math.abs(b - lo), Math.abs(b - hi)) / 30));
  return tracks.map((t) => {
    const tempo = t.bpm ? Math.max(fit(t.bpm), 0.8 * fit(t.bpm * 2), 0.8 * fit(t.bpm / 2)) : 0.4;
    const length = Math.min(1, t.duration / seconds);
    const why = [t.bpm ? `${Math.round(t.bpm)} BPM${tempo >= 0.8 ? ' fits' : tempo >= 0.4 ? ' is close to' : ' is far from'} ${lo}–${hi}` : 'tempo unknown',
      length >= 1 ? 'long enough' : `only ${Math.round(t.duration)} s of ${seconds} s`];
    return { ...t, score: Math.round((0.6 * tempo + 0.4 * length) * 100), why: why.join(' · ') };
  }).sort((a, b) => b.score - a.score);
}

/**
 * Sound-effect suggestions from the library by title: swooshes on transitions and cuts,
 * pops/hits when animated text appears. Returns audio clips for a new track.
 */
export function suggestSfx(doc: VideoDoc, sfx: { id: string; title: string; duration: number }[]): AudioClip[] {
  const whoosh = sfx.filter((s) => /whoosh|swoosh|swish|swipe|transition|riser/i.test(s.title));
  const pop = sfx.filter((s) => /pop|click|ding|hit|impact|boom|bling|tap|chime/i.test(s.title));
  const marks: { t: number; pool: typeof sfx; lead: number }[] = [];
  doc.tracks.forEach((t, i) => {
    if (t.hidden) return;
    for (const c of t.clips) {
      if ((c.type === 'video' || c.type === 'image') && c.start > 0.1 && (i === 0 || c.transition.type !== 'none')) marks.push({ t: c.start, pool: whoosh, lead: 0.15 });
      if (c.type === 'text' && c.animation !== 'none') marks.push({ t: c.start, pool: pop, lead: 0 });
    }
  });
  marks.sort((a, b) => a.t - b.t);
  const out: AudioClip[] = [];
  let last = -1;
  for (const m of marks) {
    if (!m.pool.length || m.t - last < 0.6 || out.length >= 30) continue;
    const s = m.pool[out.filter((o) => m.pool.some((p) => p.id === o.mediaId)).length % m.pool.length];
    out.push({ id: `sfx${out.length}`, type: 'audio', mediaId: s.id, start: r3(Math.max(0, m.t - m.lead)), in: 0, out: r3(Math.min(s.duration, 1.5)), volume: 0.7, fadeIn: 0, fadeOut: 0.1 });
    last = m.t;
  }
  return out;
}
