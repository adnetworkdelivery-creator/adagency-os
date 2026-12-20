import { spawn } from 'node:child_process';
import { ffmpeg } from './media.ts';

// Local footage analysis (FFmpeg, free). Feeds the automatic editor: which shots are usable and lively,
// where the dead time is, where people stop talking, and where the music's beats fall.

export type Shot = { start: number; end: number; motion: number; brightness: number; saturation: number };
export type VideoAnalysis = { v: 1; shots: Shot[]; silences: [number, number][]; deadSeconds: number };
export type AudioAnalysis = { v: 1; bpm: number | null; offset: number; confidence: number };

const MAX_SHOT = 6; // long takes are split so the editor can choose their best part
const r2 = (n: number) => Math.round(n * 100) / 100;

/** One FFmpeg pass over the preview file: per-frame brightness, saturation and motion, plus audio silences. */
export async function analyzeVideo(path: string, duration: number, cuts: number[], hasAudio: boolean, timeoutMs: number): Promise<VideoAnalysis> {
  const { stdout, stderr } = await ffmpeg(['-i', path, '-vf', 'fps=5,scale=160:-2,signalstats,metadata=mode=print:file=-',
    ...(hasAudio ? ['-af', 'silencedetect=noise=-35dB:d=0.4'] : ['-an']), '-f', 'null', '-'], timeoutMs);
  const frames: { t: number; y: number; d: number; s: number }[] = [];
  for (const line of stdout.split('\n')) {
    const pts = /pts_time:([\d.]+)/.exec(line);
    if (pts) { frames.push({ t: Number(pts[1]), y: 0, d: 0, s: 0 }); continue; }
    const m = /signalstats\.(YAVG|YDIF|SATAVG)=([\d.]+)/.exec(line);
    const f = frames.at(-1);
    if (m && f) f[m[1] === 'YAVG' ? 'y' : m[1] === 'YDIF' ? 'd' : 's'] = Number(m[2]);
  }
  if (frames.length > 1) frames[0].d = frames[1].d; // the first frame has no predecessor
  // Black or frozen frames are dead time; a static product shot still moves a little (noise, light).
  const dead = (f: (typeof frames)[number]) => f.y < 20 || f.d < 0.15;

  const silences: [number, number][] = [];
  for (const m of stderr.matchAll(/silence_start: ([\d.]+)[\s\S]*?silence_end: ([\d.]+)/g)) silences.push([r2(Number(m[1])), r2(Number(m[2]))]);

  const bounds = [0, ...cuts.filter((c) => c > 0.3 && c < duration - 0.3), duration];
  const shots: Shot[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const pieces = Math.ceil((bounds[i + 1] - bounds[i]) / MAX_SHOT);
    const len = (bounds[i + 1] - bounds[i]) / pieces;
    for (let k = 0; k < pieces; k++) {
      // Stay clear of the cut itself (blended or partial frames), then trim dead frames at both ends.
      let a = bounds[i] + k * len + (k === 0 && i > 0 ? 0.15 : 0), b = bounds[i] + (k + 1) * len - (k === pieces - 1 && i < bounds.length - 2 ? 0.15 : 0);
      const inside = frames.filter((f) => f.t >= a && f.t < b);
      const live = inside.filter((f) => !dead(f));
      if (!inside.length || live.length < inside.length / 2) continue;
      a = Math.max(a, live[0].t); b = Math.min(b, live.at(-1)!.t + 0.2);
      if (b - a < 0.6) continue;
      const avg = (key: 'y' | 'd' | 's') => r2(live.reduce((s, f) => s + f[key], 0) / live.length);
      shots.push({ start: r2(a), end: r2(b), motion: avg('d'), brightness: avg('y'), saturation: avg('s') });
    }
  }
  return { v: 1, shots, silences, deadSeconds: r2(frames.filter(dead).length / 5) };
}

async function pcm(path: string, rate: number, timeoutMs: number) {
  const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const chunks: Buffer[] = [];
  for await (const c of child.stdout) chunks.push(c);
  clearTimeout(timer);
  const buf = Buffer.concat(chunks);
  return new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
}

/**
 * Tempo and beat phase from an onset-strength envelope: autocorrelation picks the period, a comb over the
 * whole track refines it to sub-frame precision (so cuts stay on the beat for minutes) and finds the phase.
 */
export async function analyzeAudio(path: string, timeoutMs: number): Promise<AudioAnalysis> {
  const SR = 11025, HOP = 256, WIN = 512;
  const x = await pcm(path, SR, timeoutMs);
  const n = Math.floor((x.length - WIN) / HOP);
  if (n < 200) return { v: 1, bpm: null, offset: 0, confidence: 0 };
  const e = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < WIN; j++) { const v = x[i * HOP + j] / 32768; s += v * v; } e[i] = Math.log(1 + 100 * s); }
  const raw = new Float64Array(n);
  for (let i = 1; i < n; i++) raw[i] = Math.max(0, e[i] - e[i - 1]);
  // Spread each onset over neighbouring frames so beat periods that fall between frames still line up.
  const on = new Float64Array(n);
  for (let i = 2; i < n - 2; i++) on[i] = raw[i] + 0.6 * (raw[i - 1] + raw[i + 1]) + 0.2 * (raw[i - 2] + raw[i + 2]);
  const mean = on.reduce((a, b) => a + b, 0) / n;
  if (mean < 1e-6) return { v: 1, bpm: null, offset: 0, confidence: 0 };

  const fps = SR / HOP;
  let best = 0, bestScore = -Infinity;
  const m = Math.min(n, Math.round(fps * 60));
  for (let lag = Math.floor((fps * 60) / 180); lag <= Math.ceil((fps * 60) / 60); lag++) {
    let s = 0;
    for (let i = lag; i < m; i++) s += (on[i] - mean) * (on[i - lag] - mean);
    const bpm = (60 * fps) / lag;
    const score = (s / (m - lag)) * Math.exp(-0.5 * Math.log2(bpm / 120) ** 2); // prefer common dance/pop tempos
    if (score > bestScore) { bestScore = score; best = lag; }
  }
  const comb = (p: number, o: number) => { let s = 0, k = 0; for (let t = o; t < n; t += p, k++) s += on[Math.round(t)] ?? 0; return s / Math.max(1, k); };
  let period = best, offset = 0, score = 0;
  for (let p = best - 1; p <= best + 1; p += 0.02)
    for (let o = 0; o < p; o += 0.5) { const s = comb(p, o); if (s > score) { score = s; period = p; offset = o; } }
  // How much the beat phase stands out from the other phases of the same period: ~1 for steady sound or noise.
  let phases = 0, k = 0;
  for (let o = 0; o < period; o += 0.5, k++) phases += comb(period, o);
  const confidence = r2(score / (phases / k));
  return { v: 1, bpm: confidence >= 1.5 && score - phases / k > 0.05 /* real accents, not codec noise */ ? r2((60 * fps) / period) : null, // A frame's onset shows once the click enters the end of its window.
    offset: Math.round(((offset / fps + (WIN - HOP / 2) / SR) % (period / fps)) * 1000) / 1000, confidence };
}

/** Small JPEG of one frame, for showing shots to the AI. */
export async function frameJpeg(path: string, t: number, timeoutMs = 30_000) {
  const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-ss', String(t), '-i', path, '-frames:v', '1', '-vf', 'scale=320:-2', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const chunks: Buffer[] = [];
  for await (const c of child.stdout) chunks.push(c);
  clearTimeout(timer);
  return Buffer.concat(chunks);
}
