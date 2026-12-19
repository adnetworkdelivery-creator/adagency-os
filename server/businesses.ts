import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { type Db, type Tx, audit } from './db.ts';
import type { Permission } from './auth.ts';
import { sniffImage, storeFile, readFileStream } from './storage.ts';
import { HttpError } from './http.ts';

export type Ctx = {
  db: Db;
  requirePerm: (p: Permission) => (req: FastifyRequest) => Promise<void>;
  tenant: <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>) => Promise<T>;
};

const str = (maxLength: number) => ({ type: 'string', maxLength }) as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const nullableUuid = { anyOf: [{ type: 'null' }, uuid] } as const;
// null first: Fastify's Ajv coerces types, so null would otherwise become 0
const money = { anyOf: [{ type: 'null' }, { type: 'number', minimum: 0, maximum: 9_999_999_999 }] } as const;
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;

const brand = {
  type: 'object', additionalProperties: false,
  properties: {
    colors: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['name', 'hex'],
      properties: { name: str(40), hex: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } } } },
    headingFont: str(60), bodyFont: str(60), tagline: str(200),
    voice: str(2000), style: str(2000), avoid: str(2000),
  },
} as const;

// Objectives mirror Meta's outcome-based objectives so Stage 12 can map them directly.
const adPreferences = {
  type: 'object', additionalProperties: false,
  properties: {
    objective: { type: 'string', enum: ['', 'awareness', 'traffic', 'engagement', 'leads', 'app_promotion', 'sales'] },
    audience: str(2000), locations: str(500),
    ageMin: { type: 'integer', minimum: 13, maximum: 65 }, ageMax: { type: 'integer', minimum: 13, maximum: 65 },
    platforms: { type: 'array', maxItems: 10, uniqueItems: true, items: { type: 'string', enum: ['facebook', 'instagram', 'messenger', 'tiktok', 'youtube', 'website'] } },
    tone: str(500), ctas: { type: 'array', maxItems: 10, items: str(40) },
    monthlyBudget: money, notes: str(2000),
  },
} as const;

// API field -> column. Only these can be written.
const BUSINESS_FIELDS = {
  name: 'name', industry: 'industry', description: 'description', website: 'website', phone: 'phone', email: 'email',
  address: 'address', currency: 'currency', logoAssetId: 'logo_asset_id', brand: 'brand', adPreferences: 'ad_preferences',
} as const;
const businessProps = {
  name: { type: 'string', minLength: 1, maxLength: 120 }, industry: str(120), description: str(4000), website: str(500),
  phone: str(60), email: str(254), address: str(500), currency: { type: 'string', pattern: '^[A-Z]{3}$' },
  logoAssetId: nullableUuid, brand, adPreferences,
};

const PRODUCT_FIELDS = {
  kind: 'kind', name: 'name', description: 'description', category: 'category', sku: 'sku', price: 'price',
  compareAtPrice: 'compare_at_price', offer: 'offer', imageAssetId: 'image_asset_id', active: 'active',
} as const;
const productProps = {
  kind: { type: 'string', enum: ['product', 'service'] }, name: { type: 'string', minLength: 1, maxLength: 160 },
  description: str(4000), category: str(120), sku: str(80), price: money, compareAtPrice: money, offer: str(200),
  imageAssetId: nullableUuid, active: { type: 'boolean' },
};

const BUSINESS_COLS = `id, name, industry, description, website, phone, email, address, currency, logo_asset_id AS "logoAssetId",
  brand, ad_preferences AS "adPreferences", archived_at AS "archivedAt", created_at AS "createdAt", updated_at AS "updatedAt"`;
const PRODUCT_COLS = `id, business_id AS "businessId", kind, name, description, category, sku, price, compare_at_price AS "compareAtPrice",
  offer, image_asset_id AS "imageAssetId", active, created_at AS "createdAt", updated_at AS "updatedAt"`;
const ASSET_COLS = `id, business_id AS "businessId", kind, filename, mime, size_bytes AS "sizeBytes", created_at AS "createdAt"`;

function columns(body: Record<string, unknown>, map: Record<string, string>) {
  const cols: string[] = [], vals: unknown[] = [];
  for (const [k, col] of Object.entries(map)) if (k in body) { cols.push(col); vals.push(body[k]); }
  return { cols, vals };
}

async function getBusiness(tx: Tx, id: string) {
  const { rows } = await tx.query(`SELECT ${BUSINESS_COLS} FROM businesses WHERE id = $1`, [id]);
  if (!rows[0]) throw new HttpError(404, 'Business not found');
  return rows[0];
}

// An image referenced by a business or product must belong to that same business.
async function assertAsset(tx: Tx, assetId: unknown, businessId: string) {
  if (!assetId) return;
  const { rows } = await tx.query('SELECT 1 FROM assets WHERE id = $1 AND business_id = $2', [assetId, businessId]);
  if (!rows[0]) throw new HttpError(400, 'Image does not belong to this business');
}

const checkPrices = (b: Record<string, any>) => {
  if (b.price != null && b.compareAtPrice != null && b.compareAtPrice < b.price) throw new HttpError(400, 'Original price must be higher than the sale price');
};

export async function businessRoutes(app: FastifyInstance, { requirePerm, tenant }: Ctx) {
  const pre = (p: Permission) => ({ preHandler: requirePerm(p) as preHandlerHookHandler });
  const log = (req: FastifyRequest, tx: Tx, action: string, target: string, meta: object = {}) => audit(tx, req.auth.orgId!, req.auth.userId, action, target, meta, req.ip);

  // ---------- businesses ----------
  app.get('/api/businesses', { ...pre('business:read'), schema: { querystring: { type: 'object', properties: { archived: { type: 'boolean' } } } } }, async (req) => {
    const { archived } = req.query as { archived?: boolean };
    return tenant(req, async (tx) => (await tx.query(
      `SELECT ${BUSINESS_COLS}, (SELECT count(*)::int FROM products p WHERE p.business_id = b.id) AS "productCount"
       FROM businesses b WHERE (archived_at IS NOT NULL) = $1 ORDER BY name`, [!!archived])).rows);
  });

  app.post('/api/businesses', { ...pre('business:write'), schema: { body: { type: 'object', additionalProperties: false, required: ['name'], properties: businessProps } } }, async (req, reply) => {
    const b = req.body as Record<string, unknown>;
    if (b.logoAssetId) throw new HttpError(400, 'Upload the logo after creating the business');
    const { cols, vals } = columns(b, BUSINESS_FIELDS);
    const row = await tenant(req, async (tx) => {
      const r = (await tx.query(`INSERT INTO businesses (org_id, ${cols.join(',')}) VALUES ($1, ${vals.map((_, i) => `$${i + 2}`).join(',')}) RETURNING ${BUSINESS_COLS}`,
        [req.auth.orgId, ...vals])).rows[0];
      await log(req, tx, 'business.created', r.name);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.get('/api/businesses/:id', { ...pre('business:read'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, (tx) => getBusiness(tx, id));
  });

  app.patch('/api/businesses/:id', { ...pre('business:write'), schema: { ...idParams, body: { type: 'object', additionalProperties: false, minProperties: 1, properties: businessProps } } }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as Record<string, unknown>;
    return tenant(req, async (tx) => {
      const before = await getBusiness(tx, id);
      if ('logoAssetId' in b) await assertAsset(tx, b.logoAssetId, id);
      const { cols, vals } = columns(b, BUSINESS_FIELDS);
      const r = (await tx.query(`UPDATE businesses SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING ${BUSINESS_COLS}`,
        [id, ...vals])).rows[0];
      await log(req, tx, 'business.updated', before.name, { fields: Object.keys(b) });
      return r;
    });
  });

  // Archive instead of delete: campaign history and creatives must survive.
  app.post('/api/businesses/:id/archive', { ...pre('business:archive'), schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['archived'], properties: { archived: { type: 'boolean' } } } } }, async (req) => {
    const { id } = req.params as { id: string };
    const { archived } = req.body as { archived: boolean };
    return tenant(req, async (tx) => {
      const b = await getBusiness(tx, id);
      await tx.query(`UPDATE businesses SET archived_at = ${archived ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1`, [id]);
      await log(req, tx, archived ? 'business.archived' : 'business.restored', b.name);
      return { ok: true };
    });
  });

  // ---------- products & services ----------
  app.get('/api/businesses/:id/products', { ...pre('business:read'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => {
      await getBusiness(tx, id);
      return (await tx.query(`SELECT ${PRODUCT_COLS} FROM products WHERE business_id = $1 ORDER BY active DESC, name`, [id])).rows;
    });
  });

  app.post('/api/businesses/:id/products', { ...pre('business:write'), schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['name'], properties: productProps } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as Record<string, unknown>;
    checkPrices(b);
    const row = await tenant(req, async (tx) => {
      const biz = await getBusiness(tx, id);
      await assertAsset(tx, b.imageAssetId, id);
      const { cols, vals } = columns(b, PRODUCT_FIELDS);
      const r = (await tx.query(`INSERT INTO products (org_id, business_id, ${cols.join(',')}) VALUES ($1, $2, ${vals.map((_, i) => `$${i + 3}`).join(',')}) RETURNING ${PRODUCT_COLS}`,
        [req.auth.orgId, id, ...vals])).rows[0];
      await log(req, tx, 'product.created', `${biz.name} · ${r.name}`);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.patch('/api/products/:id', { ...pre('business:write'), schema: { ...idParams, body: { type: 'object', additionalProperties: false, minProperties: 1, properties: productProps } } }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as Record<string, unknown>;
    return tenant(req, async (tx) => {
      const cur = (await tx.query(`SELECT ${PRODUCT_COLS} FROM products WHERE id = $1`, [id])).rows[0];
      if (!cur) throw new HttpError(404, 'Product not found');
      checkPrices({ price: cur.price == null ? null : Number(cur.price), compareAtPrice: cur.compareAtPrice == null ? null : Number(cur.compareAtPrice), ...b });
      if ('imageAssetId' in b) await assertAsset(tx, b.imageAssetId, cur.businessId);
      const { cols, vals } = columns(b, PRODUCT_FIELDS);
      const r = (await tx.query(`UPDATE products SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING ${PRODUCT_COLS}`, [id, ...vals])).rows[0];
      await log(req, tx, 'product.updated', cur.name, { fields: Object.keys(b) });
      return r;
    });
  });

  app.delete('/api/products/:id', { ...pre('business:write'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => {
      const r = (await tx.query('DELETE FROM products WHERE id = $1 RETURNING name', [id])).rows[0];
      if (!r) throw new HttpError(404, 'Product not found');
      await log(req, tx, 'product.deleted', r.name);
      return { ok: true };
    });
  });

  // ---------- assets (images) ----------
  app.post('/api/businesses/:id/assets', {
    ...pre('business:write'),
    schema: { ...idParams, querystring: { type: 'object', required: ['kind'], properties: { kind: { type: 'string', enum: ['logo', 'product_image', 'image'] } } } },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { kind } = req.query as { kind: string };
    if (!req.isMultipart()) throw new HttpError(415, 'Send the file as multipart/form-data');
    const file = await req.file();
    if (!file) throw new HttpError(400, 'No file received');
    const buf = await file.toBuffer(); // throws 413 above MAX_UPLOAD_BYTES
    const type = sniffImage(buf);
    if (!type) throw new HttpError(400, 'Only PNG, JPEG or WebP images are accepted');
    const filename = file.filename.replace(/[^\w.\- ]/g, '_').slice(0, 120) || `upload.${type.ext}`;
    const row = await tenant(req, async (tx) => {
      const biz = await getBusiness(tx, id);
      const { sha256, key } = await storeFile(req.auth.orgId!, buf, type.ext);
      const r = (await tx.query(`INSERT INTO assets (org_id, business_id, kind, filename, mime, size_bytes, sha256, storage_key, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${ASSET_COLS}`, [req.auth.orgId, id, kind, filename, type.mime, buf.length, sha256, key, req.auth.userId])).rows[0];
      await log(req, tx, 'asset.uploaded', `${biz.name} · ${filename}`, { kind, bytes: buf.length });
      return r;
    });
    return reply.status(201).send(row);
  });

  app.get('/api/businesses/:id/assets', { ...pre('business:read'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => (await tx.query(`SELECT ${ASSET_COLS} FROM assets WHERE business_id = $1 ORDER BY created_at DESC`, [id])).rows);
  });

  app.get('/api/assets/:id/file', { ...pre('business:read'), schema: idParams }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const a = await tenant(req, async (tx) => (await tx.query('SELECT mime, storage_key FROM assets WHERE id = $1', [id])).rows[0]);
    if (!a) throw new HttpError(404, 'File not found');
    return reply.type(a.mime).header('cache-control', 'private, max-age=86400').send(readFileStream(a.storage_key));
  });

  // ---------- client access ----------
  app.get('/api/workspace/members/:id/businesses', { ...pre('members:manage'), schema: idParams }, async (req) => {
    const { id } = req.params as { id: string };
    return tenant(req, async (tx) => (await tx.query('SELECT business_id FROM member_businesses WHERE user_id = $1', [id])).rows.map((r) => r.business_id));
  });

  app.put('/api/workspace/members/:id/businesses', {
    ...pre('members:manage'),
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['businessIds'], properties: { businessIds: { type: 'array', maxItems: 500, uniqueItems: true, items: uuid } } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const { businessIds } = req.body as { businessIds: string[] };
    return tenant(req, async (tx) => {
      const m = (await tx.query('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [req.auth.orgId, id])).rows[0];
      if (!m) throw new HttpError(404, 'Member not found');
      if (m.role !== 'client') throw new HttpError(400, 'Business access only applies to client members; other roles see every business');
      const found = (await tx.query('SELECT count(*)::int AS n FROM businesses WHERE id = ANY($1)', [businessIds])).rows[0].n;
      if (found !== businessIds.length) throw new HttpError(400, 'Unknown business');
      await tx.query('DELETE FROM member_businesses WHERE user_id = $1', [id]);
      await tx.query('INSERT INTO member_businesses (org_id, user_id, business_id) SELECT $1, $2, unnest($3::uuid[])', [req.auth.orgId, id, businessIds]);
      await log(req, tx, 'member.business_access', id, { businessIds });
      return { ok: true };
    });
  });
}
