import { clipEnd, docDuration, holdAfter, placement, textAnim, transitionProgress, type Clip, type TextClip, type VideoDoc, type VisualClip } from '../../../shared/timeline.ts';

type El = HTMLVideoElement | HTMLAudioElement | HTMLImageElement;
const mediaUrl = (id: string, variant = 'original') => `/api/media/${id}/file?variant=${variant}`;

/**
 * Browser preview of a video document: one media element per clip (the 720p proxies), kept in sync with
 * a timeline clock and composited onto a canvas with the same geometry and timing the server render uses.
 */
export class Preview {
  time = 0;
  playing = false;
  private els = new Map<string, { src: string; el: El }>();
  private raf = 0;
  private startedAt = 0;
  private startTime = 0;
  onTime: (t: number, playing: boolean) => void = () => {};

  private canvas: HTMLCanvasElement;
  private getDoc: () => VideoDoc;
  constructor(canvas: HTMLCanvasElement, getDoc: () => VideoDoc) {
    this.canvas = canvas; this.getDoc = getDoc;
    document.fonts.addEventListener('loadingdone', this.redraw);
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    document.fonts.removeEventListener('loadingdone', this.redraw);
    for (const { el } of this.els.values()) if (!(el instanceof HTMLImageElement)) { el.pause(); el.removeAttribute('src'); el.load(); }
    this.els.clear();
  }

  private element(c: Clip): El | null {
    if (c.type === 'text') return null;
    const src = c.type === 'image' ? `/api/assets/${c.assetId}/file` : c.type === 'video' ? mediaUrl(c.mediaId!, 'proxy') : mediaUrl(c.mediaId!);
    const cur = this.els.get(c.id);
    if (cur?.src === src) return cur.el;
    const el = c.type === 'image' ? new Image() : c.type === 'video' ? document.createElement('video') : new Audio();
    if (!(el instanceof HTMLImageElement)) { el.preload = 'auto'; (el as HTMLVideoElement).playsInline = true; el.addEventListener('seeked', this.redraw); }
    el.addEventListener(el instanceof HTMLImageElement ? 'load' : 'loadeddata', this.redraw);
    el.src = src;
    this.els.set(c.id, { src, el });
    return el;
  }

  play() {
    const d = this.getDoc();
    if (this.time >= docDuration(d) - 0.05) this.time = 0;
    this.playing = true; this.startedAt = performance.now(); this.startTime = this.time;
    const tick = () => {
      if (!this.playing) return;
      this.time = this.startTime + (performance.now() - this.startedAt) / 1000;
      if (this.time >= docDuration(this.getDoc())) { this.time = docDuration(this.getDoc()); this.pause(); return; }
      this.sync(); this.draw(); this.onTime(this.time, true);
      this.raf = requestAnimationFrame(tick);
    };
    this.sync();
    this.raf = requestAnimationFrame(tick);
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.sync(); this.draw(); this.onTime(this.time, false);
  }

  seek(t: number) {
    this.time = Math.max(0, t);
    if (this.playing) { this.startedAt = performance.now(); this.startTime = this.time; }
    this.sync(); this.draw(); this.onTime(this.time, this.playing);
  }

  redraw = () => { if (!this.playing) this.draw(); };

  /** Starts, stops and re-aligns media elements so each shows the source frame for the timeline time. */
  sync() {
    const d = this.getDoc(), t = this.time;
    const live = new Set<string>();
    for (const track of d.tracks) for (const c of track.clips) {
      if (c.type === 'text') continue;
      const el = this.element(c);
      if (!el) continue;
      live.add(c.id);
      if (el instanceof HTMLImageElement) continue;
      const speed = c.type === 'video' ? c.speed : 1;
      const end = clipEnd(c) + holdAfter(track, c);
      const active = t >= c.start && t < end;
      const want = Math.min(c.out - 0.03, c.in + (t - c.start) * speed);
      el.muted = track.muted;
      el.volume = Math.min(1, c.type === 'audio' ? c.volume * fade(c, t) : c.volume);
      if (active && this.playing && t < clipEnd(c)) {
        el.playbackRate = speed;
        if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
        else if (Math.abs(el.currentTime - want) > 0.25) el.currentTime = want;
      } else {
        if (!el.paused) el.pause();
        if (active && Math.abs(el.currentTime - want) > 0.02) el.currentTime = want;
      }
    }
    for (const [id, { el }] of this.els) if (!live.has(id)) { if (!(el instanceof HTMLImageElement)) el.pause(); this.els.delete(id); }
  }

  draw() {
    const d = this.getDoc(), t = this.time;
    const ctx = this.canvas.getContext('2d')!;
    const s = this.canvas.width / d.width;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.fillStyle = d.background;
    ctx.fillRect(0, 0, d.width, d.height);
    for (const track of d.tracks) {
      if (track.hidden) continue;
      for (const c of track.clips) {
        if (c.type === 'text') { if (t >= c.start && t < clipEnd(c)) drawText(ctx, c, t, d); continue; }
        if (c.type === 'audio' || t < c.start || t >= clipEnd(c) + holdAfter(track, c)) continue;
        const el = this.els.get(c.id)?.el;
        if (!el) continue;
        const [w, h] = el instanceof HTMLImageElement ? [el.naturalWidth, el.naturalHeight] : [(el as HTMLVideoElement).videoWidth, (el as HTMLVideoElement).videoHeight];
        if (!w || !h) continue;
        drawVisual(ctx, c, el as CanvasImageSource, w, h, t, d);
      }
    }
  }
}

function fade(c: { start: number; fadeIn: number; fadeOut: number } & Clip, t: number) {
  const into = t - c.start, left = clipEnd(c) - t;
  return Math.min(1, c.fadeIn > 0 ? into / c.fadeIn : 1, c.fadeOut > 0 ? left / c.fadeOut : 1);
}

function drawVisual(ctx: CanvasRenderingContext2D, c: VisualClip, el: CanvasImageSource, sw: number, sh: number, t: number, d: VideoDoc) {
  const p = placement(c, sw, sh, d.width, d.height);
  const k = transitionProgress(c, t);
  ctx.save();
  ctx.beginPath(); ctx.rect(p.bx, p.by, p.bw, p.bh); ctx.clip();
  if (c.transition.type === 'fade') ctx.globalAlpha = k;
  const dx = c.transition.type === 'slide' ? d.width * (1 - k) : 0;
  ctx.filter = c.brightness || c.contrast !== 1 || c.saturation !== 1 ? `brightness(${1 + c.brightness}) contrast(${c.contrast}) saturate(${c.saturation})` : 'none';
  ctx.drawImage(el, p.x + dx, p.y, p.w, p.h);
  ctx.filter = 'none';
  if (c.transition.type === 'dip' && k < 1) { ctx.globalAlpha = 1 - k; ctx.fillStyle = '#000'; ctx.fillRect(p.bx, p.by, p.bw, p.bh); }
  ctx.restore();
}

function drawText(ctx: CanvasRenderingContext2D, c: TextClip, t: number, d: VideoDoc) {
  const a = textAnim(c, t);
  const size = (c.size * Math.min(d.width, d.height) / 1080) * a.scale;
  const lines = c.text.split('\n');
  const lineH = size * 1.15;
  ctx.save();
  ctx.globalAlpha = Math.max(0, a.alpha);
  ctx.font = `${c.bold ? 700 : 400} ${size}px "${c.font}", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = c.align;
  const widths = lines.map((l) => ctx.measureText(l).width), maxW = Math.max(...widths);
  const cx = c.x * d.width, cy = c.y * d.height + a.dy * d.height;
  const top = cy - (lines.length * lineH) / 2;
  if (c.background) {
    const pad = size * 0.3, left = c.align === 'center' ? cx - maxW / 2 : c.align === 'right' ? cx - maxW : cx;
    ctx.fillStyle = c.background;
    ctx.fillRect(left - pad, top - pad, maxW + pad * 2, lines.length * lineH + pad * 2);
  } else { ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowOffsetX = 2; ctx.shadowOffsetY = 2; }
  ctx.fillStyle = c.color;
  lines.forEach((l, i) => ctx.fillText(l, cx, top + lineH * (i + 0.5)));
  ctx.restore();
}
