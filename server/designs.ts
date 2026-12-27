import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { type Tx, audit } from './db.ts';
import type { Permission } from './auth.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { MAX_UPLOAD_BYTES, sniffImage, storeFile } from './storage.ts';
import { sendFile } from './media.ts';

// The layer document is stored as JSON and rendered by the editor. Validated strictly here because
// every member of the business (and later the renderer/AI) reads it.
const num = (minimum: number, maximum: number) => ({ type: 'number', minimum, maximum }) as const;
const color = { type: 'string', pattern: '^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|transparent)$' } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const str = (maxLength: number) => ({ type: 'string', maxLength }) as const;
export const ICONS = ['star', 'check', 'arrow', 'heart', 'phone', 'pin', 'truck', 'cart', 'tag', 'clock', 'zap', 'percent', 'shield', 'sun', 'wifi', 'battery', 'rotate', 'gift', 'award', 'smile', 'chat', 'thumbsup'] as const;

const layer = {
  type: 'object', additionalProperties: false, required: ['id', 'type', 'x', 'y', 'width', 'height'],
  properties: {
    // common
    id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,40}$' }, type: { type: 'string', enum: ['text', 'image', 'shape', 'icon', 'badge'] },
    name: str(80), x: num(-20000, 20000), y: num(-20000, 20000), width: num(1, 20000), height: num(1, 20000),
    rotation: num(-360, 360), opacity: num(0, 1), visible: { type: 'boolean' }, locked: { type: 'boolean' },
    shadowColor: color, shadowBlur: num(0, 200), shadowOffsetX: num(-500, 500), shadowOffsetY: num(-500, 500), shadowOpacity: num(0, 1),
    fill: color, strokeColor: color, strokeWidth: num(0, 100), cornerRadius: num(0, 5000), fontFamily: str(60),
    // text
    text: str(2000), fontSize: num(1, 2000), fontWeight: { type: 'string', enum: ['normal', 'bold'] }, italic: { type: 'boolean' },
    align: { type: 'string', enum: ['left', 'center', 'right'] }, lineHeight: num(0.5, 3), letterSpacing: num(-50, 200), uppercase: { type: 'boolean' },
    // image
    assetId: uuid, fit: { type: 'string', enum: ['cover', 'contain'] }, cropZoom: num(1, 5), cropX: num(0, 1), cropY: num(0, 1),
    brightness: num(-1, 1), contrast: num(-100, 100), saturation: num(-2, 10), flipX: { type: 'boolean' },
    // shape / badge
    shape: { type: 'string', enum: ['rect', 'ellipse', 'triangle', 'star', 'line', 'circle', 'burst', 'rounded', 'ribbon'] },
    fill2: color, gradientAngle: num(0, 360), points: { type: 'integer', minimum: 3, maximum: 60 }, innerRatio: num(0.01, 1),
    // icon
    icon: { type: 'string', enum: ICONS }, filled: { type: 'boolean' },
    // badge (price tag / promo label)
    textColor: color, top: str(60), main: str(60), bottom: str(60), strikeBottom: { type: 'boolean' },
  },
} as const;

export const documentSchema = {
  type: 'object', additionalProperties: false, required: ['background', 'layers'],
  properties: {
    background: {
      type: 'object', additionalProperties: false, required: ['type', 'color'],
      properties: { type: { type: 'string', enum: ['solid', 'linear', 'radial'] }, color, color2: color, angle: num(0, 360), assetId: { anyOf: [{ type: 'null' }, uuid] }, overlay: num(0, 1),
        productBox: { type: 'object', additionalProperties: false, required: ['left', 'top', 'width', 'height'], properties: { left: num(0, 1), top: num(0, 1), width: num(0, 1), height: num(0, 1) } } },
    },
    layers: { type: 'array', maxItems: 300, items: layer },
  },
} as const;

const designBody = (required: string[]) => ({
  type: 'object', additionalProperties: false, required,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120 }, width: { type: 'integer', minimum: 100, maximum: 8000 }, height: { type: 'integer', minimum: 100, maximum: 8000 },
    document: documentSchema, productId: { anyOf: [{ type: 'null' }, uuid] }, version: { type: 'integer', minimum: 1 },
    thumbnail: { type: 'string', maxLength: 400_000, pattern: '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$' },
  },
});
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;
const BIG = 3_000_000; // layer documents with many elements plus a thumbnail

const COLS = `id, business_id AS "businessId", product_id AS "productId", name, width, height, version, ad_image_at AS "adImageAt", created_at AS "createdAt", updated_at AS "updatedAt"`;

/** Every image referenced by a design must be an asset of the same business (no cross-business leaks). */
async function assertAssets(tx: Tx, doc: { background: { assetId?: string | null }; layers: { assetId?: string }[] }, businessId: string) {
  const ids = [...new Set([doc.background.assetId, ...doc.layers.map((l) => l.assetId)].filter(Boolean))];
  if (!ids.length) return;
  const { rows } = await tx.query('SELECT count(*)::int AS n FROM assets WHERE id = ANY($1) AND business_id = $2', [ids, businessId]);
  if (rows[0].n !== ids.length) throw new HttpError(400, 'Design uses an image that does not belong to this business');
}
async function assertProduct(tx: Tx, productId: unknown, businessId: string) {
  if (!productId) return;
  const { rows } = await tx.query('SELECT 1 FROM products WHERE id = $1 AND business_id = $2', [productId, businessId]);
  if (!rows[0]) throw new HttpError(400, 'Product does not belong to this business');
}

export async function designRoutes(app: FastifyInstance, { requirePerm, tenant }: Ctx) {
  const pre = (p: Permission) => ({ preHandler: requirePerm(p) as preHandlerHookHandler });
  const log = (req: FastifyRequest, tx: Tx, action: string, target: string, meta: object = {}) => audit(tx, req.auth.orgId!, req.auth.userId, action, target, meta, req.ip);
  const getDesign = async (tx: Tx, id: string, full = false) => {
    const { rows } = await tx.query(`SELECT ${COLS}${full ? ', document' : ''} FROM designs WHERE id = $1`, [id]);
    if (!rows[0]) throw new HttpError(404, 'Design not found');
    return rows[0];
  };

  app.get('/api/businesses/:id/designs', { ...pre('business:read'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => (await tx.query(`SELECT ${COLS}, thumbnail, CASE WHEN thumbnail IS NULL THEN document END AS document FROM designs WHERE business_id = $1 ORDER BY updated_at DESC`, [id])).rows);
  });

  app.post('/api/businesses/:id/designs', { ...pre('business:write'), bodyLimit: BIG, schema: { ...idParams, body: designBody(['name', 'width', 'height', 'document']) } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as { name: string; width: number; height: number; document: any; productId?: string | null; thumbnail?: string };
    const row = await tenant(req, async (tx) => {
      const biz = (await tx.query('SELECT name FROM businesses WHERE id = $1', [id])).rows[0];
      if (!biz) throw new HttpError(404, 'Business not found');
      await assertAssets(tx, b.document, id);
      await assertProduct(tx, b.productId, id);
      const r = (await tx.query(`INSERT INTO designs (org_id, business_id, product_id, name, width, height, document, thumbnail, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${COLS}`, [req.auth.orgId, id, b.productId ?? null, b.name, b.width, b.height, b.document, b.thumbnail ?? null, req.auth.userId])).rows[0];
      await log(req, tx, 'design.created', `${biz.name} · ${b.name}`);
      return r;
    });
    return reply.status(201).send(row);
  });

  // ---------- generation history: what the studio made, saved as a design or not ----------
  // Staff only (business:write): clients should see chosen designs, not every attempt.
  app.get('/api/businesses/:id/generations', { ...pre('business:write'), schema: { ...idParams, querystring: { type: 'object', additionalProperties: false, properties: { before: { type: 'string', format: 'date-time' } } } } }, async (req) => {
    const { id } = req.params as { id: string };
    const { before } = req.query as { before?: string };
    return tenant(req, async (tx) => (await tx.query(`SELECT g.id, g.product_id AS "productId", p.name AS "productName", g.brief, g.width, g.height, g.items, u.name AS "createdBy", g.created_at AS "createdAt"
      FROM generations g LEFT JOIN products p ON p.id = g.product_id LEFT JOIN users u ON u.id = g.created_by
      WHERE g.business_id = $1 AND ($2::timestamptz IS NULL OR g.created_at < $2) ORDER BY g.created_at DESC LIMIT 10`, [id, before ?? null])).rows);
  });

  app.post('/api/businesses/:id/generations', { ...pre('business:write'), bodyLimit: BIG, schema: { ...idParams, body: {
    type: 'object', additionalProperties: false, required: ['width', 'height', 'items'],
    properties: {
      productId: { anyOf: [{ type: 'null' }, uuid] }, brief: str(600), width: { type: 'integer', minimum: 100, maximum: 8000 }, height: { type: 'integer', minimum: 100, maximum: 8000 },
      items: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'object', additionalProperties: false, required: ['name', 'document'], properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, document: documentSchema } } },
    },
  } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as { productId?: string | null; brief?: string; width: number; height: number; items: { name: string; document: any }[] };
    const row = await tenant(req, async (tx) => {
      if (!(await tx.query('SELECT 1 FROM businesses WHERE id = $1', [id])).rows[0]) throw new HttpError(404, 'Business not found');
      for (const it of b.items) await assertAssets(tx, it.document, id);
      await assertProduct(tx, b.productId, id);
      return (await tx.query(`INSERT INTO generations (org_id, business_id, product_id, brief, width, height, items, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [req.auth.orgId, id, b.productId ?? null, b.brief ?? '', b.width, b.height, JSON.stringify(b.items), req.auth.userId])).rows[0];
    });
    return reply.status(201).send(row);
  });

  app.get('/api/designs/:id', { ...pre('business:read'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, (tx) => getDesign(tx, id, true));
  });

  // Autosave target. `version` must match, so two people editing at once never silently overwrite each other.
  app.put('/api/designs/:id', { ...pre('business:write'), bodyLimit: BIG, schema: { ...idParams, body: designBody(['version']) } }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { name?: string; width?: number; height?: number; document?: any; productId?: string | null; thumbnail?: string; version: number };
    return tenant(req, async (tx) => {
      const cur = await getDesign(tx, id);
      if (cur.version !== b.version) throw new HttpError(409, 'This design was changed by someone else. Reload to get the latest version.');
      if (b.document) await assertAssets(tx, b.document, cur.businessId);
      if ('productId' in b) await assertProduct(tx, b.productId, cur.businessId);
      const r = (await tx.query(`UPDATE designs SET
          name = coalesce($2, name), width = coalesce($3, width), height = coalesce($4, height), document = coalesce($5, document),
          thumbnail = coalesce($6, thumbnail), product_id = CASE WHEN $7 THEN $8::uuid ELSE product_id END,
          version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $9 RETURNING ${COLS}`,
        [id, b.name ?? null, b.width ?? null, b.height ?? null, b.document ?? null, b.thumbnail ?? null, 'productId' in b, b.productId ?? null, b.version])).rows[0];
      if (!r) throw new HttpError(409, 'This design was changed by someone else. Reload to get the latest version.');
      if (b.name && b.name !== cur.name) await log(req, tx, 'design.renamed', `${cur.name} → ${b.name}`);
      return r;
    });
  });

  app.post('/api/designs/:id/duplicate', { ...pre('business:write'), schema: idParams }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await tenant(req, async (tx) => {
      const cur = await getDesign(tx, id);
      const r = (await tx.query(`INSERT INTO designs (org_id, business_id, product_id, name, width, height, document, thumbnail, created_by)
        SELECT org_id, business_id, product_id, left(name || ' (copy)', 120), width, height, document, thumbnail, $2 FROM designs WHERE id = $1 RETURNING ${COLS}`, [id, req.auth.userId])).rows[0];
      await log(req, tx, 'design.duplicated', cur.name);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.delete('/api/designs/:id', { ...pre('business:write'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => {
      const r = (await tx.query('DELETE FROM designs WHERE id = $1 RETURNING name', [id])).rows[0];
      if (!r) throw new HttpError(404, 'Design not found');
      await log(req, tx, 'design.deleted', r.name);
      return { ok: true };
    });
  });

  // Full-size image of the design as the editor renders it, used by Meta campaigns (the server cannot render Konva).
  app.put('/api/designs/:id/ad-image', {
    ...pre('business:write'), bodyLimit: Math.ceil(MAX_UPLOAD_BYTES * 1.4),
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['image'], properties: { image: { type: 'string', pattern: '^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$' } } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const buf = Buffer.from((req.body as { image: string }).image.split(',')[1], 'base64');
    const t = sniffImage(buf);
    if (!t || t.ext === 'webp') throw new HttpError(400, 'Send a PNG or JPEG image');
    if (buf.length > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Image is larger than 10 MB; export as JPG');
    return tenant(req, async (tx) => {
      const d = (await tx.query('SELECT org_id, name FROM designs WHERE id = $1', [id])).rows[0];
      if (!d) throw new HttpError(404, 'Design not found');
      const { key } = await storeFile(d.org_id, buf, t.ext);
      const r = (await tx.query('UPDATE designs SET ad_image_key = $2, ad_image_at = now() WHERE id = $1 RETURNING ad_image_at AS "adImageAt"', [id, key])).rows[0];
      await log(req, tx, 'design.ad_image_saved', d.name);
      return r;
    });
  });
  app.get('/api/designs/:id/ad-image', { ...pre('business:read'), schema: idParams }, async (req, reply) => {
    const key = await tenant(req, async (tx) => (await tx.query('SELECT ad_image_key FROM designs WHERE id = $1', [(req.params as { id: string }).id])).rows[0]?.ad_image_key);
    if (!key) throw new HttpError(404, 'No ad image saved for this design');
    return sendFile(req, reply, key, key.endsWith('.png') ? 'image/png' : 'image/jpeg');
  });
}
