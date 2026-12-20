import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { type Tx, audit } from './db.ts';
import type { Permission } from './auth.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { enqueue, sendFile } from './media.ts';
import { removeFile } from './storage.ts';
import { clipLength, docDuration, MAX_DURATION, type VideoDoc } from '../shared/timeline.ts';

const num = (minimum: number, maximum: number) => ({ type: 'number', minimum, maximum }) as const;
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$' } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,40}$' } as const;
const time = num(0, MAX_DURATION);
const obj = (required: string[], properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, required, properties });

const visual = obj(['id', 'type', 'start', 'in', 'out', 'speed', 'volume', 'fit', 'box', 'zoom', 'panX', 'panY', 'brightness', 'contrast', 'saturation', 'transition'], {
  id, type: { type: 'string', enum: ['video', 'image'] }, mediaId: uuid, assetId: uuid, start: time, in: time, out: time,
  speed: num(0.25, 4), volume: num(0, 2), fit: { type: 'string', enum: ['cover', 'contain'] },
  box: obj(['x', 'y', 'w', 'h'], { x: num(-1, 1), y: num(-1, 1), w: num(0.01, 2), h: num(0.01, 2) }),
  zoom: num(1, 4), panX: num(-1, 1), panY: num(-1, 1), brightness: num(-1, 1), contrast: num(0, 2), saturation: num(0, 3),
  transition: obj(['type', 'duration'], { type: { type: 'string', enum: ['none', 'fade', 'slide', 'dip'] }, duration: num(0, 3) }),
});
const text = obj(['id', 'type', 'start', 'duration', 'text', 'font', 'bold', 'size', 'color', 'background', 'x', 'y', 'align', 'animation'], {
  id, type: { const: 'text' }, start: time, duration: num(0.1, MAX_DURATION), text: { type: 'string', minLength: 1, maxLength: 500 },
  font: { type: 'string', pattern: '^[A-Za-z0-9 ]{1,60}$' }, bold: { type: 'boolean' }, size: num(8, 400), color,
  background: { anyOf: [{ type: 'null' }, color] }, x: num(0, 1), y: num(0, 1), align: { type: 'string', enum: ['left', 'center', 'right'] },
  animation: { type: 'string', enum: ['none', 'fade', 'slide-up', 'pop'] },
});
const audioClip = obj(['id', 'type', 'mediaId', 'start', 'in', 'out', 'volume', 'fadeIn', 'fadeOut'], {
  id, type: { const: 'audio' }, mediaId: uuid, start: time, in: time, out: time, volume: num(0, 2), fadeIn: num(0, 10), fadeOut: num(0, 10),
});
export const videoDocSchema = obj(['width', 'height', 'fps', 'background', 'tracks'], {
  width: { type: 'integer', minimum: 64, maximum: 3840, multipleOf: 2 }, height: { type: 'integer', minimum: 64, maximum: 3840, multipleOf: 2 },
  fps: { type: 'integer', enum: [24, 25, 30, 60] }, background: color,
  tracks: { type: 'array', maxItems: 20, items: obj(['id', 'kind', 'muted', 'hidden', 'clips'], {
    id, kind: { type: 'string', enum: ['video', 'text', 'audio'] }, muted: { type: 'boolean' }, hidden: { type: 'boolean' },
    clips: { type: 'array', maxItems: 300, items: { anyOf: [visual, text, audioClip] } },
  }) },
});
const body = (required: string[]) => obj(required, { name: { type: 'string', minLength: 1, maxLength: 120 }, document: videoDocSchema, version: { type: 'integer', minimum: 1 } });
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;

const COLS = `id, business_id AS "businessId", name, version, document, created_at AS "createdAt", updated_at AS "updatedAt"`;
const RENDER_COLS = `id, video_id AS "videoId", status, progress, error, duration_s::float8 AS duration, width, height, size_bytes::float8 AS "sizeBytes", created_at AS "createdAt", finished_at AS "finishedAt"`;

/** Clips fit their track, sources belong to this business and trims stay inside the source. */
export async function validateDoc(tx: Tx, doc: VideoDoc, businessId: string) {
  const clips = doc.tracks.flatMap((t) => t.clips.map((c) => ({ t, c })));
  if (new Set(clips.map(({ c }) => c.id)).size !== clips.length) throw new HttpError(400, 'Clip ids must be unique');
  if (docDuration(doc) > MAX_DURATION) throw new HttpError(400, `Videos are limited to ${MAX_DURATION / 60} minutes`);
  const mediaIds = [...new Set(clips.flatMap(({ c }) => ('mediaId' in c && c.mediaId ? [c.mediaId] : [])))];
  const assetIds = [...new Set(clips.flatMap(({ c }) => (c.type === 'image' && c.assetId ? [c.assetId] : [])))];
  const media = new Map((await tx.query('SELECT id, kind, duration_s::float8 AS d, has_audio FROM media WHERE id = ANY($1) AND business_id = $2', [mediaIds, businessId])).rows.map((m) => [m.id, m]));
  const assets = (await tx.query('SELECT count(*)::int AS n FROM assets WHERE id = ANY($1) AND business_id = $2', [assetIds, businessId])).rows[0].n;
  if (media.size !== mediaIds.length || assets !== assetIds.length) throw new HttpError(400, 'The video uses media that does not belong to this business');
  for (const { t, c } of clips) {
    const fits = t.kind === 'video' ? c.type === 'video' || c.type === 'image' : t.kind === c.type;
    if (!fits) throw new HttpError(400, `A ${c.type} clip cannot be placed on a ${t.kind} track`);
    if (c.type === 'image' && !c.assetId) throw new HttpError(400, 'Image clips need an image');
    if (c.type === 'image' && c.in !== 0) throw new HttpError(400, 'Image clips start at 0');
    if (c.type === 'video' || c.type === 'audio') {
      const m = c.mediaId && media.get(c.mediaId);
      if (!m) throw new HttpError(400, `${c.type === 'video' ? 'Video' : 'Audio'} clips need a media file`);
      if (c.type === 'video' && m.kind !== 'video') throw new HttpError(400, 'Only video files can be placed as video clips');
      if (c.type === 'audio' && !m.has_audio) throw new HttpError(400, 'This file has no sound');
      if (c.out > m.d + 0.05) throw new HttpError(400, 'A clip is trimmed beyond the end of its source');
    }
    if (c.type !== 'text' && clipLength(c) < 0.04) throw new HttpError(400, 'Clips must be at least 0.04 s long');
  }
}

export async function videoRoutes(app: FastifyInstance, { requirePerm, tenant }: Ctx) {
  const pre = (p: Permission) => ({ preHandler: requirePerm(p) as preHandlerHookHandler });
  const log = (req: FastifyRequest, tx: Tx, action: string, target: string, meta: object = {}) => audit(tx, req.auth.orgId!, req.auth.userId, action, target, meta, req.ip);
  const get = async (tx: Tx, id: string) => {
    const r = (await tx.query(`SELECT ${COLS} FROM videos WHERE id = $1`, [id])).rows[0];
    if (!r) throw new HttpError(404, 'Video not found');
    return r;
  };
  const conflict = () => new HttpError(409, 'This video was changed by someone else. Reload to get the latest version.');

  app.get('/api/businesses/:id/videos', { ...pre('business:read'), schema: idParams }, async (req) =>
    tenant(req, async (tx) => (await tx.query(`SELECT ${COLS} FROM videos WHERE business_id = $1 ORDER BY updated_at DESC`, [(req.params as { id: string }).id])).rows));

  app.post('/api/businesses/:id/videos', { ...pre('business:write'), schema: { ...idParams, body: body(['name', 'document']) } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as { name: string; document: VideoDoc };
    const row = await tenant(req, async (tx) => {
      const biz = (await tx.query('SELECT name FROM businesses WHERE id = $1', [id])).rows[0];
      if (!biz) throw new HttpError(404, 'Business not found');
      await validateDoc(tx, b.document, id);
      const r = (await tx.query(`INSERT INTO videos (org_id, business_id, name, document, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING ${COLS}`,
        [req.auth.orgId, id, b.name, b.document, req.auth.userId])).rows[0];
      await log(req, tx, 'video.created', `${biz.name} · ${b.name}`);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.get('/api/videos/:id', { ...pre('business:read'), schema: idParams }, async (req) => tenant(req, (tx) => get(tx, (req.params as { id: string }).id)));

  // Autosave target with optimistic locking, as for designs.
  app.put('/api/videos/:id', { ...pre('business:write'), schema: { ...idParams, body: body(['version']) } }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { name?: string; document?: VideoDoc; version: number };
    return tenant(req, async (tx) => {
      const cur = await get(tx, id);
      if (cur.version !== b.version) throw conflict();
      if (b.document) await validateDoc(tx, b.document, cur.businessId);
      const r = (await tx.query(`UPDATE videos SET name = coalesce($2, name), document = coalesce($3, document), version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $4 RETURNING ${COLS}`, [id, b.name ?? null, b.document ?? null, b.version])).rows[0];
      if (!r) throw conflict();
      if (b.name && b.name !== cur.name) await log(req, tx, 'video.renamed', `${cur.name} → ${b.name}`);
      return r;
    });
  });

  app.post('/api/videos/:id/duplicate', { ...pre('business:write'), schema: idParams }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await tenant(req, async (tx) => {
      const cur = await get(tx, id);
      const r = (await tx.query(`INSERT INTO videos (org_id, business_id, name, document, created_by)
        SELECT org_id, business_id, left(name || ' (copy)', 120), document, $2 FROM videos WHERE id = $1 RETURNING ${COLS}`, [id, req.auth.userId])).rows[0];
      await log(req, tx, 'video.duplicated', cur.name);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.delete('/api/videos/:id', { ...pre('business:write'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    const keys = await tenant(req, async (tx) => {
      const cur = await get(tx, id);
      const k = (await tx.query('SELECT storage_key FROM video_renders WHERE video_id = $1 AND storage_key IS NOT NULL', [id])).rows.map((r) => r.storage_key);
      await tx.query('DELETE FROM videos WHERE id = $1', [id]);
      await log(req, tx, 'video.deleted', cur.name);
      return k;
    });
    await Promise.all(keys.map(removeFile));
    return { ok: true };
  });

  // ---------- renders: the saved document is snapshotted, so later edits never change a render in progress
  app.post('/api/videos/:id/render', { ...pre('business:write'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: idParams }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await tenant(req, async (tx) => {
      const v = await get(tx, id);
      const doc: VideoDoc = v.document;
      await validateDoc(tx, doc, v.businessId); // sources may have been deleted since the last save
      const D = docDuration(doc);
      if (D <= 0) throw new HttpError(400, 'Add at least one clip before rendering');
      const busy = (await tx.query(`SELECT 1 FROM video_renders WHERE video_id = $1 AND status IN ('queued','rendering')`, [id])).rows[0];
      if (busy) throw new HttpError(409, 'This video is already being rendered');
      const r = (await tx.query(`INSERT INTO video_renders (org_id, business_id, video_id, document, duration_s, width, height, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${RENDER_COLS}`, [req.auth.orgId, v.businessId, id, doc, D, doc.width, doc.height, req.auth.userId])).rows[0];
      await enqueue(tx, req.auth.orgId!, 'video.render', { renderId: r.id });
      await log(req, tx, 'video.render_requested', v.name, { duration: D, width: doc.width, height: doc.height });
      return r;
    });
    return reply.status(201).send(row);
  });

  app.get('/api/videos/:id/renders', { ...pre('business:read'), schema: idParams }, async (req) =>
    tenant(req, async (tx) => (await tx.query(`SELECT ${RENDER_COLS} FROM video_renders WHERE video_id = $1 ORDER BY created_at DESC`, [(req.params as { id: string }).id])).rows));

  app.get('/api/renders/:id/file', { ...pre('business:read'), schema: idParams }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = await tenant(req, async (tx) => (await tx.query(`SELECT r.storage_key, v.name FROM video_renders r JOIN videos v ON v.id = r.video_id WHERE r.id = $1`, [id])).rows[0]);
    if (!r?.storage_key) throw new HttpError(404, 'Render not found');
    reply.header('content-disposition', `inline; filename="${r.name.replace(/[^\w.\- ]/g, '_')}.mp4"`);
    return sendFile(req, reply, r.storage_key, 'video/mp4');
  });

  app.delete('/api/renders/:id', { ...pre('business:write'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    const key = await tenant(req, async (tx) => {
      const r = (await tx.query(`DELETE FROM video_renders WHERE id = $1 AND status IN ('ready','failed') RETURNING storage_key`, [id])).rows[0];
      if (!r) throw new HttpError(404, 'Render not found or still running');
      await log(req, tx, 'video.render_deleted', id);
      return r.storage_key as string | null;
    });
    if (key) await removeFile(key);
    return { ok: true };
  });
}
