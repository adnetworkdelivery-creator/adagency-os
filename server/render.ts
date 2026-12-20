import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, stat, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { withTenant, type Db } from './db.ts';
import { storagePath } from './storage.ts';
import { clipEnd, clipLength, docDuration, holdAfter, placement, type AudioClip, type TextClip, type VideoDoc, type VisualClip } from '../shared/timeline.ts';

const run = promisify(execFile);
const f = (n: number) => (Math.round(n * 1000) / 1000).toString();
const hex = (c: string) => `0x${c.slice(1, 7)}${c.length === 9 ? `@${f(parseInt(c.slice(7), 16) / 255)}` : ''}`;

// ---------------------------------------------------------------- fonts
const fontDir = () => process.env.FONT_DIR ?? join(import.meta.dirname, '..', 'fonts');

/** A font file for drawtext: installed font, else downloaded once from Google Fonts (free), else DejaVu Sans. */
export async function fontPath(family: string, bold: boolean): Promise<string> {
  const weight = bold ? 700 : 400;
  const cached = join(fontDir(), `${family.replace(/[^A-Za-z0-9]/g, '_')}-${weight}.ttf`);
  if (await access(cached).then(() => true, () => false)) return cached;
  const local = await run('fc-match', [`${family}:weight=${bold ? 200 : 80}`, '--format=%{family}\n%{file}']).then((r) => r.stdout.split('\n'), () => []);
  if (local[0]?.toLowerCase().split(',').includes(family.toLowerCase()) && local[1]) return local[1];
  try {
    // An old user agent makes the Google Fonts CSS API return TTF instead of WOFF2.
    const css = await (await fetch(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@${weight}`, { headers: { 'user-agent': 'Mozilla/4.0' }, signal: AbortSignal.timeout(10_000) })).text();
    const url = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.ttf)\)/.exec(css)?.[1];
    if (url) {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) { await mkdir(fontDir(), { recursive: true }); await writeFile(cached, Buffer.from(await res.arrayBuffer())); return cached; }
    }
  } catch { /* offline: fall back below */ }
  return (await run('fc-match', [`DejaVu Sans:weight=${bold ? 200 : 80}`, '--format=%{file}'])).stdout;
}

// ---------------------------------------------------------------- filtergraph
export type Source = { path: string; width: number; height: number; hasAudio: boolean };

function atempo(speed: number) {
  const out: string[] = [];
  let s = speed;
  while (s > 2) { out.push('atempo=2'); s /= 2; }
  while (s < 0.5) { out.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-3) out.push(`atempo=${f(s)}`);
  return out;
}

/**
 * FFmpeg arguments that render the document exactly as the editor previews it:
 * every visual clip is scaled/cropped into its box and overlaid at its start time, text is drawn
 * with drawtext, and all audio is delayed to its position and mixed.
 */
export function buildRender(doc: VideoDoc, sources: Map<string, Source>, fonts: Map<string, string>, textFiles: Map<string, string>, output: string) {
  const { width: W, height: H, fps } = doc;
  const D = docDuration(doc);
  const inputs: string[] = ['-f', 'lavfi', '-t', f(D), '-i', 'anullsrc=r=48000:cl=stereo'];
  let n = 1;
  const graph: string[] = [`color=c=${hex(doc.background)}:s=${W}x${H}:r=${fps}:d=${f(D)}[v0]`];
  const audio: string[] = [];
  let cur = 'v0', step = 0;

  for (const track of doc.tracks) {
    for (const c of track.clips) {
      if (c.type === 'video' || c.type === 'image') {
        const src = sources.get(c.id)!;
        const hold = holdAfter(track, c), len = clipLength(c);
        const k = n++;
        if (c.type === 'video') inputs.push('-ss', f(c.in), '-t', f(c.out - c.in), '-i', src.path);
        else inputs.push('-loop', '1', '-framerate', String(fps), '-t', f(len + hold), '-i', src.path);
        if (!track.hidden) {
          const p = placement(c, src.width, src.height, W, H);
          // Visible part of the picture inside its box.
          const x0 = Math.max(p.x, p.bx), y0 = Math.max(p.y, p.by);
          const x1 = Math.min(p.x + p.w, p.bx + p.bw), y1 = Math.min(p.y + p.h, p.by + p.bh);
          if (x1 - x0 >= 2 && y1 - y0 >= 2) {
            const chain = [
              c.type === 'video' ? `setpts=(PTS-STARTPTS)/${f(c.speed)}` : 'setpts=PTS-STARTPTS', `fps=${fps}`,
              `scale=${Math.round(p.w)}:${Math.round(p.h)}`, 'setsar=1',
              `crop=${Math.round(x1 - x0)}:${Math.round(y1 - y0)}:${Math.round(x0 - p.x)}:${Math.round(y0 - p.y)}`,
            ];
            if (c.brightness || c.contrast !== 1 || c.saturation !== 1) chain.push(`eq=brightness=${f(c.brightness)}:contrast=${f(c.contrast)}:saturation=${f(c.saturation)}`);
            if (c.type === 'video' && hold > 0) chain.push(`tpad=stop_mode=clone:stop_duration=${f(hold)}`);
            chain.push('format=yuva420p');
            const d = c.transition.duration;
            if (c.transition.type === 'fade' && d > 0) chain.push(`fade=t=in:st=0:d=${f(d)}:alpha=1`);
            if (c.transition.type === 'dip' && d > 0) chain.push(`fade=t=in:st=0:d=${f(d)}`);
            chain.push(`setpts=PTS+${f(c.start)}/TB`);
            graph.push(`[${k}:v]${chain.join(',')}[c${k}]`);
            let x = `${Math.round(x0)}`;
            if (c.transition.type === 'slide' && d > 0) x = `'${Math.round(x0)}+if(lt(t,${f(c.start + d)}),${W}*(1-(t-${f(c.start)})/${f(d)}),0)'`;
            graph.push(`[${cur}][c${k}]overlay=x=${x}:y=${Math.round(y0)}:eof_action=pass:eval=frame[v${++step}]`);
            cur = `v${step}`;
          }
        }
        if (c.type === 'video' && src.hasAudio && !track.muted && c.volume > 0) {
          graph.push(`[${k}:a]${['asetpts=PTS-STARTPTS', ...atempo(c.speed), `volume=${f(c.volume)}`, `adelay=${Math.round(c.start * 1000)}:all=1`].join(',')}[a${k}]`);
          audio.push(`[a${k}]`);
        }
      } else if (c.type === 'audio') {
        const src = sources.get(c.id)!;
        const k = n++;
        inputs.push('-ss', f(c.in), '-t', f(c.out - c.in), '-i', src.path);
        if (track.muted || c.volume <= 0) continue;
        const len = clipLength(c);
        const chain = ['asetpts=PTS-STARTPTS', `volume=${f(c.volume)}`];
        if (c.fadeIn > 0) chain.push(`afade=t=in:st=0:d=${f(c.fadeIn)}`);
        if (c.fadeOut > 0) chain.push(`afade=t=out:st=${f(Math.max(0, len - c.fadeOut))}:d=${f(c.fadeOut)}`);
        chain.push(`adelay=${Math.round(c.start * 1000)}:all=1`);
        graph.push(`[${k}:a]${chain.join(',')}[a${k}]`);
        audio.push(`[a${k}]`);
      } else if (c.type === 'text' && !track.hidden) {
        graph.push(`[${cur}]${drawText(c, W, H, fonts.get(c.id)!, textFiles.get(c.id)!)}[v${++step}]`);
        cur = `v${step}`;
      }
    }
  }
  graph.push(`[${cur}]format=yuv420p[vout]`);
  graph.push(`[0:a]${audio.join('')}amix=inputs=${audio.length + 1}:normalize=0:duration=first[aout]`);
  const args = ['-hide_banner', '-nostdin', '-y', ...inputs, '-filter_complex_script', '{SCRIPT}', '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', '-t', f(D), output];
  return { args, script: graph.join(';\n'), duration: D };
}

function drawText(c: TextClip, W: number, H: number, font: string, textFile: string) {
  const S = c.start, E = clipEnd(c);
  const size = (c.size * Math.min(W, H)) / 1080;
  const p = `min(1,max(0,(t-${f(S)})/0.4))`, out = `min(1,max(0,(${f(E)}-t)/0.3))`;
  const fontsize = c.animation === 'pop' ? `${f(size)}*(0.6+0.4*${p})` : f(size);
  const alpha = c.animation === 'fade' || c.animation === 'slide-up' ? `min(${p},${out})` : c.animation === 'pop' ? `min(1,2*${p})` : '1';
  const x = c.align === 'center' ? `${f(c.x * W)}-text_w/2` : c.align === 'right' ? `${f(c.x * W)}-text_w` : f(c.x * W);
  const y = `${f(c.y * H)}-text_h/2${c.animation === 'slide-up' ? `+${f(0.05 * H)}*(1-${p})` : ''}`;
  const opts = [
    `fontfile='${font}'`, `textfile='${textFile}'`, 'expansion=none', `fontsize='${fontsize}'`, `fontcolor=${hex(c.color)}`,
    `line_spacing=${Math.round(size * 0.15)}`, `text_align=${c.align === 'center' ? 'C' : c.align === 'right' ? 'R' : 'L'}`,
    `x='${x}'`, `y='${y}'`, `alpha='${alpha}'`, `enable='between(t,${f(S)},${f(E)})'`,
    c.background ? `box=1:boxcolor=${hex(c.background)}:boxborderw=${Math.round(size * 0.3)}` : 'shadowx=2:shadowy=2:shadowcolor=0x000000@0.5',
  ];
  return `drawtext=${opts.join(':')}`;
}

// ---------------------------------------------------------------- job
export async function renderVideo(db: Db, orgId: string, renderId: string) {
  const r = await withTenant(db, orgId, async (tx) => {
    const row = (await tx.query('SELECT id, document, duration_s FROM video_renders WHERE id = $1', [renderId])).rows[0];
    if (row) await tx.query(`UPDATE video_renders SET status = 'rendering', progress = 0, error = NULL WHERE id = $1`, [renderId]);
    return row;
  });
  if (!r) return; // deleted before it ran
  const doc: VideoDoc = r.document;
  const clips = doc.tracks.flatMap((t) => t.clips);
  const mediaIds = clips.flatMap((c) => (c.type === 'video' || c.type === 'audio' ? [c.mediaId!] : []));
  const assetIds = clips.flatMap((c) => (c.type === 'image' ? [c.assetId!] : []));
  const { media, assets } = await withTenant(db, orgId, async (tx) => ({
    media: new Map((await tx.query('SELECT id, storage_key, width, height, has_audio, probe FROM media WHERE id = ANY($1)', [mediaIds])).rows.map((m) => [m.id, m])),
    assets: new Map((await tx.query('SELECT id, storage_key FROM assets WHERE id = ANY($1)', [assetIds])).rows.map((a) => [a.id, a])),
  }));

  await mkdir(storagePath('tmp'), { recursive: true });
  const tmp = await mkdtemp(join(storagePath('tmp'), 'render-'));
  try {
    const sources = new Map<string, Source>(), fonts = new Map<string, string>(), textFiles = new Map<string, string>();
    for (const c of clips) {
      if (c.type === 'video' || c.type === 'audio') {
        const m = media.get(c.mediaId!);
        if (!m) throw new FatalRenderError('A clip in this video was deleted from the Media Library.');
        const turned = Math.abs(Number(m.probe?.rotation ?? 0)) % 180 === 90; // phones store portrait video rotated
        sources.set(c.id, { path: storagePath(m.storage_key), width: turned ? m.height : m.width, height: turned ? m.width : m.height, hasAudio: m.has_audio });
      } else if (c.type === 'image') {
        const a = assets.get(c.assetId!);
        if (!a) throw new FatalRenderError('An image in this video was deleted.');
        const path = join(tmp, `${c.id}.png`); // applies EXIF orientation, decodes WebP
        const info = await sharp(storagePath(a.storage_key)).rotate().png().toFile(path);
        sources.set(c.id, { path, width: info.width, height: info.height, hasAudio: false });
      } else if (c.type === 'text') {
        fonts.set(c.id, await fontPath(c.font, c.bold));
        const p = join(tmp, `${c.id}.txt`);
        await writeFile(p, c.text);
        textFiles.set(c.id, p);
      }
    }
    const out = join(tmp, 'out.mp4');
    const { args, script, duration } = buildRender(doc, sources, fonts, textFiles, out);
    const scriptPath = join(tmp, 'graph.txt');
    await writeFile(scriptPath, script);
    await runFfmpeg(args.map((a) => (a === '{SCRIPT}' ? scriptPath : a)), duration, (progress) =>
      withTenant(db, orgId, (tx) => tx.query('UPDATE video_renders SET progress = $2 WHERE id = $1', [renderId, progress])).then(() => {}));
    const key = `${orgId}/renders/${renderId}.mp4`;
    await mkdir(storagePath(`${orgId}/renders`), { recursive: true });
    await rename(out, storagePath(key));
    const { size } = await stat(storagePath(key));
    await withTenant(db, orgId, (tx) => tx.query(`UPDATE video_renders SET status = 'ready', progress = 1, storage_key = $2, size_bytes = $3, finished_at = now() WHERE id = $1`, [renderId, key, size]));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** A failure that will not go away by retrying (missing source); reported at once. */
export class FatalRenderError extends Error { fatal = true; }

function runFfmpeg(args: string[], duration: number, onProgress: (p: number) => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', ['-progress', 'pipe:1', '-nostats', '-threads', process.env.FFMPEG_THREADS ?? '2', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 600_000 + duration * 60_000);
    let last = 0, err = '';
    child.stdout.on('data', (b: Buffer) => {
      const us = /out_time_us=(\d+)/.exec(b.toString())?.[1];
      if (us && Date.now() - last > 2000) { last = Date.now(); onProgress(Math.min(0.99, Number(us) / 1e6 / duration)).catch(() => {}); }
    });
    child.stderr.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${err.slice(-1500)}`)); });
  });
}

export async function markRenderFailed(db: Db, orgId: string, renderId: string, error: string) {
  await withTenant(db, orgId, (tx) => tx.query(`UPDATE video_renders SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [renderId, error.slice(0, 500)]));
}
