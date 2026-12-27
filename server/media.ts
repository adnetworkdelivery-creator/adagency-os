import { execFile, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { audit, withTenant, type Db, type Tx } from './db.ts';
import type { Permission } from './auth.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { analyzeAudio } from './analyze.ts';
import { commitTemp, fileExists, removeFile, storagePath, streamToTemp } from './storage.ts';

const run = promisify(execFile);
const env = (k: string, d: number) => Number(process.env[k] ?? d);
export const maxMediaBytes = () => env('MAX_MEDIA_BYTES', 2 * 1024 ** 3);
const maxMediaSeconds = () => env('MAX_MEDIA_SECONDS', 1800);
const THREADS = String(env('FFMPEG_THREADS', 2)); // leave CPU for the API

// ---------------------------------------------------------------- probing
// The browser's file type is never trusted: ffprobe reads the real container and streams.
const CONTAINERS: Record<string, { video?: [string, string]; audio?: [string, string] }> = {
  'mov,mp4,m4a,3gp,3g2,mj2': { video: ['mp4', 'video/mp4'], audio: ['m4a', 'audio/mp4'] },
  'matroska,webm': { video: ['webm', 'video/webm'], audio: ['webm', 'audio/webm'] },
  avi: { video: ['avi', 'video/x-msvideo'] },
  mp3: { audio: ['mp3', 'audio/mpeg'] },
  wav: { audio: ['wav', 'audio/wav'] },
  ogg: { audio: ['ogg', 'audio/ogg'] },
  flac: { audio: ['flac', 'audio/flac'] },
  aac: { audio: ['aac', 'audio/aac'] },
};
const STILL_CODECS = new Set(['mjpeg', 'png', 'bmp', 'gif', 'webp', 'tiff']);

export type Probe = { kind: 'video' | 'audio'; ext: string; mime: string; duration: number; width: number | null; height: number | null; fps: number | null; hasAudio: boolean; summary: Record<string, unknown> };

export async function probe(path: string): Promise<Probe | null> {
  let data: any;
  try { data = JSON.parse((await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], { timeout: 30_000, maxBuffer: 4 << 20 })).stdout); }
  catch { return null; }
  const fmt = CONTAINERS[data.format?.format_name];
  if (!fmt) return null;
  const streams: any[] = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic && !STILL_CODECS.has(s.codec_name));
  const a = streams.find((s) => s.codec_type === 'audio');
  const kind = v ? 'video' : a ? 'audio' : null;
  if (!kind || !fmt[kind]) return null;
  const duration = Number(data.format.duration ?? v?.duration ?? a?.duration);
  if (!(duration > 0)) return null;
  const [n, d] = String(v?.avg_frame_rate ?? '0/1').split('/').map(Number);
  const [ext, mime] = fmt[kind]!;
  return {
    kind, ext, mime, duration, hasAudio: !!a,
    width: v?.width ?? null, height: v?.height ?? null, fps: d ? Math.round((n / d) * 1000) / 1000 : null,
    summary: { container: data.format.format_name, videoCodec: v?.codec_name ?? null, audioCodec: a?.codec_name ?? null, bitRate: Number(data.format.bit_rate) || null, rotation: v?.side_data_list?.find((s: any) => 'rotation' in s)?.rotation ?? null },
  };
}

// ---------------------------------------------------------------- processing (run by the worker)
export const ffmpeg = (args: string[], timeoutMs: number) => run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-threads', THREADS, ...args], { timeout: timeoutMs, maxBuffer: 64 << 20 });

/** Cut times (seconds) where the picture changes sharply; the base for AI scene selection in Stage 7. */
async function detectScenes(path: string, timeoutMs: number) {
  const { stderr } = await ffmpeg(['-i', path, '-an', '-vf', "select='gt(scene,0.3)',showinfo", '-f', 'null', '-'], timeoutMs);
  return [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Math.round(Number(m[1]) * 100) / 100).slice(0, 500);
}

/** Loudness envelope for drawing waveforms: `buckets` values in 0..1 (peak per bucket). */
async function audioPeaks(path: string, buckets = 1000, timeoutMs = 120_000): Promise<number[]> {
  const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const chunks: Buffer[] = [];
  for await (const c of child.stdout) chunks.push(c);
  clearTimeout(timer);
  const pcm = Buffer.concat(chunks);
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return [];
  const per = Math.max(1, Math.ceil(samples / buckets));
  const out: number[] = [];
  for (let i = 0; i < samples; i += per) {
    let max = 0;
    for (let j = i; j < Math.min(i + per, samples); j++) max = Math.max(max, Math.abs(pcm.readInt16LE(j * 2)));
    out.push(Math.round((max / 32768) * 1000) / 1000);
  }
  return out;
}

export async function processMedia(db: Db, orgId: string, mediaId: string) {
  const m = await withTenant(db, orgId, async (tx) => (await tx.query('SELECT id, kind, purpose, sha256, storage_key, duration_s, has_audio, analysis FROM media WHERE id = $1', [mediaId])).rows[0]);
  if (!m) return; // deleted before processing
  const src = storagePath(m.storage_key);
  const duration = Number(m.duration_s);
  const budget = 120_000 + duration * 20_000; // generous for slow CPUs; a stuck FFmpeg is killed
  const base = `${orgId}/${m.sha256}`;
  const result: Record<string, unknown> = { peaks: m.has_audio ? await audioPeaks(src, 1000, budget) : null };
  if (m.kind === 'video') {
    const poster = `${base}.poster.jpg`, proxy = `${base}.proxy.mp4`;
    if (!(await fileExists(poster)))
      await ffmpeg(['-ss', String(Math.min(1, duration * 0.1)), '-i', src, '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', storagePath(poster)], 60_000);
    if (!(await fileExists(proxy))) {
      // Browser-friendly preview: H.264/AAC, short side at most 720 px, fast start. Plays any input (e.g. iPhone HEVC).
      const tmp = `${storagePath(proxy)}.part.mp4`;
      await ffmpeg(['-i', src, '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', "scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)'",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', tmp], budget);
      await rename(tmp, storagePath(proxy));
    }
    Object.assign(result, { poster_key: poster, proxy_key: proxy, scenes: await detectScenes(storagePath(proxy), budget) });
  } else if (m.purpose === 'music' && m.has_audio && m.analysis?.v !== 1) {
    result.analysis = await analyzeAudio(src, budget); // tempo for music recommendations and beat-synced edits
  }
  await withTenant(db, orgId, (tx) => tx.query(
    `UPDATE media SET status = 'ready', error = NULL, peaks = $2, scenes = $3, poster_key = coalesce($4, poster_key), proxy_key = coalesce($5, proxy_key), analysis = coalesce($6, analysis) WHERE id = $1`,
    [mediaId, JSON.stringify(result.peaks), result.scenes === undefined ? null : JSON.stringify(result.scenes), result.poster_key ?? null, result.proxy_key ?? null, result.analysis ?? null]));
}

export async function markMediaFailed(db: Db, orgId: string, mediaId: string, error: string) {
  await withTenant(db, orgId, (tx) => tx.query(`UPDATE media SET status = 'failed', error = $2 WHERE id = $1`, [mediaId, error.slice(0, 500)]));
}

export const enqueue = (tx: Tx, orgId: string, kind: string, payload: object, runAfter: Date | null = null) =>
  tx.query('INSERT INTO jobs (org_id, kind, payload, run_after) VALUES ($1, $2, $3, coalesce($4, now()))', [orgId, kind, payload, runAfter]);

// ---------------------------------------------------------------- HTTP
const VIDEO_PURPOSES = ['clip', 'product_demo', 'testimonial', 'other'];
const AUDIO_PURPOSES = ['music', 'voiceover', 'sound_effect', 'other'];
const NEEDS_LICENCE = ['music', 'sound_effect'];
const purpose = { type: 'string', enum: ['clip', 'product_demo', 'testimonial', 'music', 'voiceover', 'sound_effect', 'other'] } as const;
const licence = { type: 'string', enum: ['own', 'licensed', 'royalty_free'] } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { params: { type: 'object', properties: { id: uuid } } };

const COLS = `id, business_id AS "businessId", kind, purpose, title, filename, mime, size_bytes::float8 AS "sizeBytes", status, error,
  duration_s::float8 AS "duration", width, height, fps::float8 AS fps, has_audio AS "hasAudio", probe, scenes,
  poster_key IS NOT NULL AS "hasPoster", proxy_key IS NOT NULL AS "hasProxy", licence, licence_note AS "licenceNote", created_at AS "createdAt",
  (analysis->>'bpm')::float8 AS bpm`;

function checkPurpose(kind: string, p: string, lic: unknown) {
  if (!(kind === 'video' ? VIDEO_PURPOSES : AUDIO_PURPOSES).includes(p))
    throw new HttpError(400, `This file is ${kind === 'video' ? 'a video' : 'audio'}; choose one of: ${(kind === 'video' ? VIDEO_PURPOSES : AUDIO_PURPOSES).join(', ')}`);
  if (NEEDS_LICENCE.includes(p) && !lic) throw new HttpError(400, 'Music and sound effects must be your own, licensed or royalty-free: choose the licence');
}

/** Serves a stored file with HTTP Range support so video can be seeked without downloading it all. */
export async function sendFile(req: FastifyRequest, reply: FastifyReply, key: string, mime: string) {
  const path = storagePath(key);
  const { size } = await stat(path).catch(() => { throw new HttpError(404, 'File not found'); });
  reply.type(mime).header('accept-ranges', 'bytes').header('cache-control', 'private, max-age=86400');
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return reply.header('content-length', size).send(createReadStream(path));
  let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
  const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  start = Math.max(0, start);
  if (start > end) return reply.status(416).header('content-range', `bytes */${size}`).send();
  return reply.status(206).header('content-range', `bytes ${start}-${end}/${size}`).header('content-length', end - start + 1).send(createReadStream(path, { start, end }));
}

export async function mediaRoutes(app: FastifyInstance, { requirePerm, tenant }: Ctx) {
  const pre = (p: Permission) => ({ preHandler: requirePerm(p) as preHandlerHookHandler });
  const log = (req: FastifyRequest, tx: Tx, action: string, target: string, meta: object = {}) => audit(tx, req.auth.orgId!, req.auth.userId, action, target, meta, req.ip);
  const get = async (tx: Tx, id: string) => {
    const r = (await tx.query(`SELECT ${COLS}, peaks, storage_key, poster_key, proxy_key, sha256 FROM media WHERE id = $1`, [id])).rows[0];
    if (!r) throw new HttpError(404, 'Media not found');
    return r;
  };
  const pub = ({ storage_key, poster_key, proxy_key, sha256, ...r }: any) => r;

  app.post('/api/businesses/:id/media', {
    ...pre('business:write'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...idParams, querystring: { type: 'object', additionalProperties: false, required: ['purpose'], properties: { purpose, licence, licenceNote: { type: 'string', maxLength: 300 }, title: { type: 'string', maxLength: 120 } } } },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { purpose: string; licence?: string; licenceNote?: string; title?: string };
    if (NEEDS_LICENCE.includes(q.purpose) && !q.licence) checkPurpose('audio', q.purpose, null);
    const biz = await tenant(req, async (tx) => (await tx.query('SELECT name FROM businesses WHERE id = $1', [id])).rows[0]);
    if (!biz) throw new HttpError(404, 'Business not found');
    if (!req.isMultipart()) throw new HttpError(415, 'Send the file as multipart/form-data');
    const file = await req.file({ limits: { fileSize: maxMediaBytes() } });
    if (!file) throw new HttpError(400, 'No file received');
    const tmp = await streamToTemp(file.file);
    try {
      if (file.file.truncated) throw new HttpError(413, `File is larger than ${Math.round(maxMediaBytes() / 1024 ** 2)} MB`);
      const p = await probe(tmp.path);
      if (!p) throw new HttpError(400, 'Not a supported video or audio file (MP4, MOV, WebM, MKV, AVI, MP3, WAV, M4A, AAC, OGG, FLAC)');
      if (p.duration > maxMediaSeconds()) throw new HttpError(400, `Media longer than ${Math.round(maxMediaSeconds() / 60)} minutes is not accepted`);
      if ((p.width ?? 0) > 8192 || (p.height ?? 0) > 8192) throw new HttpError(400, 'Video resolution above 8K is not accepted');
      checkPurpose(p.kind, q.purpose, q.licence);
      const key = await commitTemp(tmp.path, req.auth.orgId!, tmp.sha256, p.ext);
      const filename = file.filename.replace(/[^\w.\- ]/g, '_').slice(0, 120) || `upload.${p.ext}`;
      const title = (q.title?.trim() || filename.replace(/\.[^.]+$/, '')).slice(0, 120);
      const row = await tenant(req, async (tx) => {
        const r = (await tx.query(`INSERT INTO media (org_id, business_id, kind, purpose, title, filename, mime, size_bytes, sha256, storage_key,
            duration_s, width, height, fps, has_audio, probe, licence, licence_note, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING ${COLS}`,
          [req.auth.orgId, id, p.kind, q.purpose, title, filename, p.mime, tmp.bytes, tmp.sha256, key, p.duration, p.width, p.height, p.fps, p.hasAudio,
            p.summary, q.licence ?? null, q.licenceNote?.trim() || null, req.auth.userId])).rows[0];
        await enqueue(tx, req.auth.orgId!, 'media.process', { mediaId: r.id });
        await log(req, tx, 'media.uploaded', `${biz.name} · ${filename}`, { kind: p.kind, purpose: q.purpose, bytes: tmp.bytes, licence: q.licence ?? null });
        return r;
      });
      return reply.status(201).send(row);
    } finally {
      await unlink(tmp.path).catch(() => {}); // already moved on success
    }
  });

  app.get('/api/businesses/:id/media', { ...pre('business:read'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => (await tx.query(`SELECT ${COLS} FROM media WHERE business_id = $1 ORDER BY created_at DESC`, [id])).rows);
  });

  app.get('/api/media/:id', { ...pre('business:read'), schema: idParams }, async (req) =>
    tenant(req, async (tx) => pub(await get(tx, (req.params as { id: string }).id))));

  app.patch('/api/media/:id', {
    ...pre('business:write'),
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, minProperties: 1, properties: { title: { type: 'string', minLength: 1, maxLength: 120 }, purpose, licence: { anyOf: [{ type: 'null' }, licence] }, licenceNote: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 300 }] } } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { title?: string; purpose?: string; licence?: string | null; licenceNote?: string | null };
    return tenant(req, async (tx) => {
      const cur = await get(tx, id);
      const next = { title: b.title ?? cur.title, purpose: b.purpose ?? cur.purpose, licence: 'licence' in b ? b.licence : cur.licence, note: 'licenceNote' in b ? b.licenceNote : cur.licenceNote };
      checkPurpose(cur.kind, next.purpose, next.licence);
      await tx.query('UPDATE media SET title = $2, purpose = $3, licence = $4, licence_note = $5 WHERE id = $1', [id, next.title, next.purpose, next.licence, next.note]);
      await log(req, tx, 'media.updated', cur.title, b);
      return pub(await get(tx, id));
    });
  });

  app.post('/api/media/:id/retry', { ...pre('business:write'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => {
      const cur = await get(tx, id);
      if (cur.status !== 'failed') throw new HttpError(409, 'Only failed media can be processed again');
      await tx.query(`UPDATE media SET status = 'processing', error = NULL WHERE id = $1`, [id]);
      await enqueue(tx, req.auth.orgId!, 'media.process', { mediaId: id });
      await log(req, tx, 'media.retried', cur.title);
      return pub(await get(tx, id));
    });
  });

  app.delete('/api/media/:id', { ...pre('business:write'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    const freed = await tenant(req, async (tx) => {
      const cur = await get(tx, id);
      await tx.query('DELETE FROM media WHERE id = $1', [id]);
      await log(req, tx, 'media.deleted', cur.title, { bytes: cur.sizeBytes });
      // Files are content-addressed and may be shared by an identical upload elsewhere in the workspace.
      const shared = (await tx.query('SELECT 1 FROM media WHERE org_id = $1 AND storage_key = $2 LIMIT 1', [req.auth.orgId, cur.storage_key])).rows[0];
      return shared ? [] : [cur.storage_key, cur.poster_key, cur.proxy_key].filter(Boolean);
    });
    await Promise.all(freed.map(removeFile));
    return { ok: true };
  });

  app.get('/api/media/:id/file', {
    ...pre('business:read'),
    schema: { ...idParams, querystring: { type: 'object', additionalProperties: false, properties: { variant: { type: 'string', enum: ['original', 'proxy', 'poster'] } } } },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { variant = 'original' } = req.query as { variant?: string };
    const m = await tenant(req, (tx) => get(tx, id));
    if (variant === 'poster') { if (!m.poster_key) throw new HttpError(404, 'No poster yet'); return sendFile(req, reply, m.poster_key, 'image/jpeg'); }
    if (variant === 'proxy') { if (!m.proxy_key) throw new HttpError(404, 'Preview not ready yet'); return sendFile(req, reply, m.proxy_key, 'video/mp4'); }
    reply.header('content-disposition', `inline; filename="${m.filename.replace(/"/g, '')}"`);
    return sendFile(req, reply, m.storage_key, m.mime);
  });
}
