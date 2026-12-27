import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import type { Db, Tx } from './db.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { sendFile } from './media.ts';
import { fileExists, readFileBuffer, storagePath, storeFile } from './storage.ts';
import { decrypt, encrypt, MetaError, type MetaConfig, type MetaGraph } from './meta.ts';
import { insertApproval } from './campaigns.ts';

// Ordinary (unpaid) Facebook Page and Instagram posts. A post is an approval of kind 'post': its payload pins the exact
// picture (content-addressed key), caption, account and time, so what the approver saw is what goes out, once.

export type PostPayload = { kind: 'post'; channel: 'page' | 'instagram'; metaId: string; pageId: string; caption: string; image: string; designId: string; scheduledAt: string | null };
/** What Meta must have granted before each channel can be posted to. */
export const POST_SCOPE = { page: 'pages_manage_posts', instagram: 'instagram_content_publish' } as const;
const LATE_MS = 60 * 60e3; // a post the server could not send on time (e.g. it was off) is not sent hours late
const LINK_MS = 60 * 60e3;

/** Instagram downloads the picture itself, so it gets a link that is encrypted, unguessable and works for one hour. */
export const publicImageUrl = (cfg: MetaConfig, key: string) =>
  `${cfg.publicUrl}/api/public/post-image?t=${Buffer.from(encrypt(cfg.key, JSON.stringify({ image: key, exp: Date.now() + LINK_MS }))).toString('base64url')}`;
function imageKey(cfg: MetaConfig, t: string): string | null {
  try {
    const p = JSON.parse(decrypt(cfg.key, Buffer.from(t, 'base64url').toString()));
    return typeof p.image === 'string' && p.exp > Date.now() ? p.image : null;
  } catch { return null; }
}
/** Meta's servers can only reach an https address on the public internet. */
export const isPublicUrl = (url: string) => /^https:\/\//.test(url) && !/^https:\/\/(localhost|\[|127\.|10\.\d|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|[^/.]+(:|\/|$)|[^/]+\.(local|lan|internal)(:|\/|$))/i.test(url);

/** Sends one approved post. `result` is filled as it goes, so a failure still records how far it got. */
export async function publishPost(tx: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>, businessId: string, p: PostPayload, token: string, result: Record<string, any>, { cfg, graph, pollMs = 5000 }: { cfg: MetaConfig; graph: MetaGraph; pollMs?: number }) {
  if (p.scheduledAt && Date.now() - Date.parse(p.scheduledAt) > LATE_MS) throw new Error('The server was not running at the scheduled time, so this post was not sent late. Schedule it again.');
  const linked = await tx((t) => t.query(`SELECT 1 FROM meta_assets m JOIN businesses b ON b.id = m.business_id
    WHERE m.business_id = $1 AND m.type = $2 AND m.meta_id = $3 AND m.linked AND m.available AND b.archived_at IS NULL`, [businessId, p.channel, p.metaId]));
  if (!linked.rowCount) throw new Error('This account is no longer linked to the business. Nothing was sent.');
  if (!(await fileExists(p.image))) throw new Error('The picture of this post is missing on the server. Nothing was sent.');
  const page = (await graph('GET', p.pageId, { fields: 'access_token' }, token)).access_token;
  if (!page) throw new Error('Meta did not give access to this Page. The person who connected it needs permission to create content on it.');
  if (p.channel === 'page') {
    result.sending = true;
    const r = await graph('POST', `${p.metaId}/photos`, { caption: p.caption, published: 'true' }, page, { field: 'source', path: storagePath(p.image), name: 'post.jpg', mime: 'image/jpeg' });
    result.postId = String(r.post_id ?? r.id);
    result.link = `https://www.facebook.com/${result.postId}`;
  } else {
    const container = String((await graph('POST', `${p.metaId}/media`, { image_url: publicImageUrl(cfg, p.image), caption: p.caption }, page)).id);
    for (let i = 0; ; i++) {
      const s = (await graph('GET', container, { fields: 'status_code' }, page)).status_code;
      if (s === 'FINISHED') break;
      if (s === 'ERROR' || s === 'EXPIRED') throw new Error('Instagram could not process the picture. Check that this server is reachable from the internet. Nothing was posted.');
      if (i >= 60) throw new Error('Instagram was still processing the picture after 5 minutes. Nothing was posted.');
      await new Promise((r) => setTimeout(r, pollMs));
    }
    result.sending = true;
    result.postId = String((await graph('POST', `${p.metaId}/media_publish`, { creation_id: container }, page)).id);
    result.link = (await graph('GET', result.postId, { fields: 'permalink' }, page).catch(() => null))?.permalink ?? null; // it is live even if the link cannot be read
  }
  delete result.sending;
}
/** No clear answer after the final call means the post may be live: say so instead of inviting a double post. */
export const maybeSent = (result: Record<string, any>, e: unknown) => !!result.sending && (!(e instanceof MetaError) || [1, 2, 500, 502, 503, 504].includes(e.code));

const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;

export async function postRoutes(app: FastifyInstance, { requirePerm, tenant, cfg }: Ctx & { db: Db; cfg: MetaConfig | null }) {
  /** One approval request per chosen account. */
  app.post('/api/businesses/:id/posts', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['designId', 'accounts', 'caption', 'scheduledAt'], properties: {
      designId: uuid, accounts: { type: 'array', minItems: 1, maxItems: 10, uniqueItems: true, items: uuid },
      caption: { type: 'string', maxLength: 5000 }, scheduledAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
    } } },
  }, async (req, reply) => {
    if (!cfg) throw new HttpError(503, 'Meta is not configured on this server. See docs/META_SETUP.md.');
    const { id } = req.params as { id: string };
    const b = req.body as { designId: string; accounts: string[]; caption: string; scheduledAt: string | null };
    const at = b.scheduledAt ? new Date(b.scheduledAt) : null;
    if (at && at.getTime() < Date.now()) throw new HttpError(400, 'Choose a time in the future');
    const { biz, conn, design, accounts } = await tenant(req, async (tx) => ({
      biz: (await tx.query('SELECT name FROM businesses WHERE id = $1 AND archived_at IS NULL', [id])).rows[0],
      conn: (await tx.query('SELECT status, scopes, token_expires_at FROM meta_connections WHERE business_id = $1', [id])).rows[0],
      design: (await tx.query('SELECT name, ad_image_key AS key, updated_at > ad_image_at AS stale FROM designs WHERE id = $1 AND business_id = $2', [b.designId, id])).rows[0],
      accounts: (await tx.query(`SELECT type, meta_id, name, details FROM meta_assets WHERE id = ANY($1) AND business_id = $2 AND type IN ('page','instagram') AND linked AND available`, [b.accounts, id])).rows,
    }));
    if (!biz) throw new HttpError(404, 'Business not found');
    if (!design) throw new HttpError(404, 'Design not found');
    if (accounts.length !== b.accounts.length) throw new HttpError(400, 'Choose Pages and Instagram accounts linked to this business');
    if (conn?.status !== 'active') throw new HttpError(409, 'Connect this business to Meta first (Meta Ads Manager).');
    if (!design.key || design.stale) throw new HttpError(400, `${design.key ? `"${design.name}" was edited after its picture was saved` : `"${design.name}" has no saved picture yet`}. Open it and click "Save for ads".`);
    const missing = [...new Set(accounts.map((a) => POST_SCOPE[a.type as 'page' | 'instagram']))].filter((s) => !conn.scopes.includes(s));
    if (missing.length) throw new HttpError(409, `This connection was made without ${missing.join(' and ')}. Reconnect in Meta Ads Manager and allow posting.`);
    for (const a of accounts) if (a.type === 'page' && a.details.tasks?.length && !a.details.tasks.includes('CREATE_CONTENT')) throw new HttpError(409, `The person who connected Meta may not create posts on ${a.name}.`);

    // Instagram only takes JPEG; both channels get the same file. Quality and full colour detail keep small text crisp.
    const src = await readFileBuffer(design.key);
    const jpeg = await sharp(src).metadata().then(async (m) => (m.format === 'jpeg' ? src : sharp(src).flatten({ background: '#ffffff' }).jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer()))
      .catch(() => { throw new HttpError(400, 'The saved picture could not be read. Open the design and save it again.'); });
    const m = await sharp(jpeg).metadata();
    if (accounts.some((a) => a.type === 'instagram')) {
      const ratio = m.width / m.height, problems = [
        !isPublicUrl(cfg.publicUrl) && `Instagram downloads the picture from this server, so PUBLIC_URL must be a public https address (it is ${cfg.publicUrl}). Facebook Pages work without it.`,
        (ratio < 0.795 || ratio > 1.915) && `Instagram posts must be between 4:5 (tall) and 1.91:1 (wide); this design is ${m.width}×${m.height}. Use a square or 4:5 version.`,
        jpeg.length > 8e6 && 'The picture is over Instagram\'s 8 MB limit.',
        [...b.caption].length > 2200 && 'Instagram captions can have at most 2,200 characters.',
        (b.caption.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0) > 30 && 'Instagram allows at most 30 hashtags.',
        (b.caption.match(/@[\w.]+/g)?.length ?? 0) > 20 && 'Instagram allows at most 20 @ mentions.',
      ].filter(Boolean);
      if (problems.length) throw new HttpError(400, problems.join(' '));
    }
    const { key } = await storeFile(req.auth.orgId!, jpeg, 'jpg');
    const ids = await tenant(req, async (tx) => {
      const out: string[] = [];
      for (const a of accounts) {
        const where = a.type === 'page' ? 'Facebook Page' : 'Instagram';
        const payload: PostPayload = { kind: 'post', channel: a.type, metaId: a.meta_id, pageId: a.type === 'page' ? a.meta_id : a.details.pageId, caption: b.caption, image: key, designId: b.designId, scheduledAt: at?.toISOString() ?? null };
        const summary = { business: biz.name, account: `${a.name} (${where})`, campaign: design.name, action: `Post to ${where}`, changes: [{ label: 'Caption', to: b.caption || '(no caption)' }],
          budgetImpact: 'None. This is an ordinary post, not a paid ad.',
          risks: ['The post is public as soon as it goes out.', ...(at && conn.token_expires_at && at > new Date(conn.token_expires_at) ? ['Access to Meta expires before the scheduled time. Reconnect before then or the post will fail.'] : [])] };
        out.push((await insertApproval(tx, req, id, 'post', summary, payload, null, at)).id);
      }
      return out;
    });
    return reply.status(201).send({ ids });
  });

  /** Posts for the calendar, by the day they go (or went) out. */
  app.get('/api/businesses/:id/posts', {
    preHandler: requirePerm('business:read'),
    schema: { ...idParams, querystring: { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' } } } },
  }, async (req) => {
    const q = req.query as { from: string; to: string };
    return tenant(req, async (tx) => (await tx.query(`SELECT * FROM (SELECT id, status, summary->>'campaign' AS name, summary->>'account' AS account, payload->>'channel' AS channel, payload->>'caption' AS caption,
        payload->>'designId' AS "designId", run_at AS "runAt", coalesce(run_at, executed_at, requested_at) AS at, error, note, result->>'link' AS link
      FROM approvals WHERE business_id = $1 AND kind = 'post') p WHERE at >= $2 AND at < $3 ORDER BY at LIMIT 500`, [(req.params as { id: string }).id, q.from, q.to])).rows);
  });

  /** The exact picture that was requested, for the approver and the calendar. */
  app.get('/api/approvals/:id/image', { preHandler: requirePerm('business:read'), schema: idParams }, async (req, reply) => {
    const key = await tenant(req, async (tx) => (await tx.query(`SELECT payload->>'image' AS key FROM approvals WHERE id = $1 AND kind = 'post'`, [(req.params as { id: string }).id])).rows[0]?.key);
    if (!key) throw new HttpError(404, 'Not found');
    return sendFile(req, reply, key, 'image/jpeg');
  });

  // Public, no login: Instagram's servers fetch the picture here while a post is being sent.
  app.get('/api/public/post-image', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const key = cfg && imageKey(cfg, String((req.query as { t?: string }).t ?? ''));
    if (!key) throw new HttpError(404, 'Not found');
    return sendFile(req, reply, key, 'image/jpeg');
  });
}
