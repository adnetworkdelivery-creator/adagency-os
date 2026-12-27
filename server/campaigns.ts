import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { audit, withTenant, type Db, type Tx } from './db.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { enqueue, ffmpeg } from './media.ts';
import { fileExists, storagePath } from './storage.ts';
import { PLACEMENTS } from '../shared/platforms.ts';
import { META_CTAS, OBJECTIVES } from './strategist.ts';
import { maybeSent, POST_SCOPE, publishPost, type PostPayload } from './posts.ts';
import { budget, liveToken, markExpired, metaCaller, metaFailure, MetaError, toMinor, type MetaConfig, type MetaGraph } from './meta.ts';

// Stage 12: campaigns prepared from the platform's creatives, and the approval gate in front of every change sent to Meta.
// A request stores the exact Graph API calls (payload) and their hash. Only an admin approving that same hash releases it,
// and the worker sends exactly that payload once. Live changes also check Meta still shows the state the approver saw.

/** Our objectives → Meta ODAX objective and the ad set's optimisation. App promotion needs an app set-up we do not have. */
const META_OBJ: Record<string, { objective: string; goal: string; event?: string; website?: boolean }> = {
  awareness: { objective: 'OUTCOME_AWARENESS', goal: 'REACH' },
  traffic: { objective: 'OUTCOME_TRAFFIC', goal: 'LINK_CLICKS', website: true },
  engagement: { objective: 'OUTCOME_ENGAGEMENT', goal: 'POST_ENGAGEMENT' },
  leads: { objective: 'OUTCOME_LEADS', goal: 'OFFSITE_CONVERSIONS', event: 'LEAD', website: true },
  sales: { objective: 'OUTCOME_SALES', goal: 'OFFSITE_CONVERSIONS', event: 'PURCHASE', website: true },
};
/** Placement ids from shared/ → Meta manual placements. Messenger Stories is gone in v26 and is never offered. */
export const META_PLACEMENTS: Record<string, { platform: string; field: string; position: string; videoOnly?: boolean; vertical?: boolean }> = {
  fb_feed: { platform: 'facebook', field: 'facebook_positions', position: 'feed' },
  fb_reels: { platform: 'facebook', field: 'facebook_positions', position: 'facebook_reels', videoOnly: true, vertical: true },
  ig_feed: { platform: 'instagram', field: 'instagram_positions', position: 'stream' },
  ig_stories: { platform: 'instagram', field: 'instagram_positions', position: 'story', vertical: true },
  ig_reels: { platform: 'instagram', field: 'instagram_positions', position: 'reels', videoOnly: true, vertical: true },
};
const LINK_CTAS = META_CTAS.filter((c) => !['CALL_NOW', 'SEND_MESSAGE', 'WHATSAPP_MESSAGE'].includes(c)); // those need a phone or chat set-up
const SPECIAL = ['NONE', 'HOUSING', 'EMPLOYMENT', 'FINANCIAL_PRODUCTS_SERVICES', 'ISSUES_ELECTIONS_POLITICS'] as const;

const uuid = { type: 'string', format: 'uuid' } as const;
const nullable = (s: object) => ({ anyOf: [{ type: 'null' }, s] });
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;
const str = (maxLength: number) => ({ type: 'string', maxLength }) as const;
export const specSchema = {
  type: 'object', additionalProperties: false,
  required: ['accountId', 'pageId', 'instagramId', 'objective', 'pixelId', 'specialCategory', 'dailyBudget', 'startTime', 'endTime', 'countries', 'ageMin', 'ageMax', 'gender', 'interests', 'placements', 'link', 'activate', 'ads'],
  properties: {
    accountId: nullable(uuid), pageId: nullable(uuid), instagramId: nullable(uuid),
    objective: { type: 'string', enum: OBJECTIVES }, pixelId: { type: 'string', pattern: '^[0-9]{0,20}$' }, specialCategory: { type: 'string', enum: SPECIAL },
    dailyBudget: nullable({ type: 'number', minimum: 0, maximum: 10_000_000 }),
    startTime: nullable({ type: 'string', format: 'date-time' }), endTime: nullable({ type: 'string', format: 'date-time' }),
    countries: { type: 'array', maxItems: 25, uniqueItems: true, items: { type: 'string', pattern: '^[A-Z]{2}$' } },
    ageMin: { type: 'integer', minimum: 18, maximum: 65 }, ageMax: { type: 'integer', minimum: 18, maximum: 65 }, gender: { type: 'string', enum: ['all', 'female', 'male'] },
    interests: { type: 'array', maxItems: 25, items: { type: 'object', additionalProperties: false, required: ['id', 'name'], properties: { id: { type: 'string', pattern: '^[0-9]{1,30}$' }, name: str(120) } } },
    placements: { type: 'array', uniqueItems: true, items: { type: 'string', enum: Object.keys(META_PLACEMENTS) } },
    link: str(1000), activate: { type: 'boolean' },
    ads: { type: 'array', maxItems: 6, items: { type: 'object', additionalProperties: false, required: ['creative', 'primaryText', 'headline', 'description', 'cta'], properties: {
      creative: nullable({ type: 'object', additionalProperties: false, required: ['type', 'id'], properties: { type: { type: 'string', enum: ['design', 'video'] }, id: uuid } }),
      primaryText: str(2200), headline: str(255), description: str(255), cta: { type: 'string', enum: META_CTAS },
    } } },
  },
} as const;
export type Spec = {
  accountId: string | null; pageId: string | null; instagramId: string | null; objective: string; pixelId: string; specialCategory: string;
  dailyBudget: number | null; startTime: string | null; endTime: string | null; countries: string[]; ageMin: number; ageMax: number; gender: 'all' | 'female' | 'male';
  interests: { id: string; name: string }[]; placements: string[]; link: string; activate: boolean;
  ads: { creative: { type: 'design' | 'video'; id: string } | null; primaryText: string; headline: string; description: string; cta: string }[];
};

/** Sorted-key JSON: jsonb reorders keys, so the hash is taken over this form on both sides. */
export const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as any)[k])}`).join(',')}}` : JSON.stringify(v);
export const payloadHash = (p: unknown) => createHash('sha256').update(canon(p)).digest('hex');
const money = (v: number, c: string) => `${c} ${v.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const genders = (g: string) => (g === 'male' ? [1] : g === 'female' ? [2] : undefined);
const ageText = (min: number, max: number) => `${min}–${max === 65 ? '65+' : max}`;

// ---------------------------------------------------------------- checking a draft
type File = { key: string; kind: 'image' | 'video'; mime: string; name: string; width: number; height: number };
/** Errors block the approval request; warnings and recommendations are shown with it. */
export async function inspect(tx: Tx, businessId: string, spec: Spec) {
  const errors: string[] = [], warnings: string[] = [], tips: string[] = [];
  const assets = (await tx.query('SELECT id, type, meta_id, name, details FROM meta_assets WHERE business_id = $1 AND linked AND available', [businessId])).rows;
  const conn = (await tx.query('SELECT status, scopes FROM meta_connections WHERE business_id = $1', [businessId])).rows[0];
  const biz = (await tx.query('SELECT name, currency, ad_preferences FROM businesses WHERE id = $1', [businessId])).rows[0];
  if (!conn || conn.status !== 'active') errors.push('Connect this business to Meta first (Meta Ads Manager).');
  else if (!conn.scopes.includes('ads_management')) errors.push('The Meta connection was made without ads_management. Reconnect and allow managing ads to publish.');
  const acc = assets.find((a) => a.id === spec.accountId && a.type === 'ad_account');
  const page = assets.find((a) => a.id === spec.pageId && a.type === 'page');
  const ig = spec.instagramId ? assets.find((a) => a.id === spec.instagramId && a.type === 'instagram') : null;
  if (!acc) errors.push('Choose an ad account linked to this business.');
  else if (acc.details.status != null && acc.details.status !== 1) errors.push(`Ad account ${acc.name} is not active at Meta (status ${acc.details.status}).`);
  if (!page) errors.push('Choose a Facebook Page linked to this business: ads run in its name.');
  if (spec.instagramId && !ig) errors.push('The chosen Instagram account is no longer linked.');
  const currency: string = acc?.details.currency ?? biz.currency;

  const o = META_OBJ[spec.objective];
  if (!o) errors.push('App promotion needs a registered app and SDK events, which this platform does not set up. Choose another objective.');
  else if (o.event && !spec.pixelId) errors.push(`${spec.objective === 'sales' ? 'Sales' : 'Leads'} campaigns optimise for website ${o.event.toLowerCase()} events: enter the Meta pixel (dataset) ID.`);
  if (spec.dailyBudget == null || spec.dailyBudget <= 0) errors.push('Set a daily budget.');
  else {
    if (spec.dailyBudget < 5) warnings.push(`A daily budget of ${money(spec.dailyBudget, currency)} may be below Meta's minimum for this currency or too small to leave the learning phase.`);
    const monthly = Number(biz.ad_preferences?.monthlyBudget);
    if (monthly > 0 && spec.dailyBudget * 30.4 > monthly) warnings.push(`About ${money(spec.dailyBudget * 30.4, currency)} a month, above the business's monthly budget of ${money(monthly, currency)}.`);
  }
  const start = spec.startTime ? new Date(spec.startTime) : null, end = spec.endTime ? new Date(spec.endTime) : null;
  if (end && end <= (start ?? new Date())) errors.push('The end date must be after the start.');
  if (!end) warnings.push('No end date: it keeps spending every day until paused.');
  if (!spec.countries.length) errors.push('Choose at least one country.');
  if (spec.ageMin > spec.ageMax) errors.push('Minimum age is above maximum age.');
  if (spec.specialCategory !== 'NONE' && (spec.ageMin !== 18 || spec.ageMax !== 65 || spec.gender !== 'all'))
    errors.push('Special ad categories (housing, employment, financial, political) cannot target by age or gender: use 18–65+ and all genders.');
  if (spec.specialCategory === 'ISSUES_ELECTIONS_POLITICS') warnings.push('Political and social-issue ads need Meta ad authorisation and a "Paid for by" disclaimer set up in Meta first.');
  let link: URL | null = null;
  try { link = new URL(spec.link); } catch { /* reported below */ }
  if (link?.protocol !== 'https:') errors.push('Enter the landing page as a full https:// address.');

  if (!spec.ads.length) errors.push('Add at least one ad.');
  const files: File[] = [];
  for (const [i, ad] of spec.ads.entries()) {
    const n = `Ad ${i + 1}`;
    if (!ad.creative) { errors.push(`${n}: choose a design or video.`); continue; }
    let f: File | null = null;
    if (ad.creative.type === 'design') {
      const d = (await tx.query('SELECT name, width, height, ad_image_key, ad_image_at, updated_at FROM designs WHERE id = $1 AND business_id = $2', [ad.creative.id, businessId])).rows[0];
      if (!d) errors.push(`${n}: the design no longer exists.`);
      else if (!d.ad_image_key) errors.push(`${n}: "${d.name}" has no ad image yet. Open it in the Design Studio and click "Save for ads".`);
      else {
        if (d.updated_at > d.ad_image_at) warnings.push(`${n}: "${d.name}" was edited after its ad image was saved; the saved image is what will run.`);
        f = { key: d.ad_image_key, kind: 'image', mime: d.ad_image_key.endsWith('.png') ? 'image/png' : 'image/jpeg', name: d.name, width: d.width, height: d.height };
      }
    } else {
      const r = (await tx.query(`SELECT v.name, v.updated_at, r.storage_key, r.width, r.height, r.duration_s::float8 AS duration, r.created_at FROM videos v
        LEFT JOIN LATERAL (SELECT * FROM video_renders WHERE video_id = v.id AND status = 'ready' ORDER BY created_at DESC LIMIT 1) r ON true
        WHERE v.id = $1 AND v.business_id = $2`, [ad.creative.id, businessId])).rows[0];
      if (!r) errors.push(`${n}: the video no longer exists.`);
      else if (!r.storage_key) errors.push(`${n}: "${r.name}" has no finished render. Render it in the Video Studio first.`);
      else {
        if (r.updated_at > r.created_at) warnings.push(`${n}: "${r.name}" was edited after its last render; the rendered file is what will run.`);
        if (r.duration > 60 && spec.placements.some((p) => META_PLACEMENTS[p].vertical)) warnings.push(`${n}: ${Math.round(r.duration)} s is long for Stories and Reels (60–90 s or less is recommended).`);
        f = { key: r.storage_key, kind: 'video', mime: 'video/mp4', name: r.name, width: r.width, height: r.height };
      }
    }
    if (f && !(await fileExists(f.key))) { errors.push(`${n}: the file of "${f.name}" is missing on the server.`); f = null; }
    if (f) {
      files.push(f);
      const ratio = f.width / f.height;
      if (f.kind === 'image' && spec.placements.length && spec.placements.every((p) => META_PLACEMENTS[p].videoOnly)) errors.push(`${n}: an image cannot run on Reels-only placements.`);
      if (ratio < 0.7 && spec.placements.some((p) => !META_PLACEMENTS[p].vertical)) warnings.push(`${n}: a 9:16 creative is cropped to 4:5 in feeds.`);
      if (ratio >= 0.7 && spec.placements.some((p) => META_PLACEMENTS[p].vertical)) warnings.push(`${n}: Stories and Reels are 9:16; this creative is shown with bars or cropped. Adapt it to 1080×1920 for those placements.`);
    }
    if (!ad.primaryText.trim()) errors.push(`${n}: write the primary text.`);
    else if (ad.primaryText.length > 125) warnings.push(`${n}: primary text over 125 characters is cut off with "See more".`);
    if (!ad.headline.trim()) errors.push(`${n}: write a headline.`);
    else if (ad.headline.length > 40) warnings.push(`${n}: headlines over 40 characters may be truncated.`);
    if (ad.description.length > 30) warnings.push(`${n}: descriptions over 30 characters may be truncated or hidden.`);
    if (!LINK_CTAS.includes(ad.cta as any)) errors.push(`${n}: the ${ad.cta} button needs a phone or chat set-up that this platform does not configure. Choose a website button.`);
  }
  if (spec.ads.length === 1) tips.push('Add a second creative or copy variation so Meta can test which performs better.');
  if (!spec.placements.length) tips.push('Advantage+ placements (all placements) usually lower cost per result; choose manual placements only when a creative suits just some.');
  if (spec.interests.length > 10) tips.push('Many interests narrow the audience; broader targeting gives Meta\'s delivery more room.');
  if (!spec.activate) tips.push('It will be created paused. Starting delivery later needs another approval.');
  return { errors, warnings, tips, ctx: { acc, page, ig, files, currency, biz } };
}

/** The exact Graph API parameters to send. Built once, at request time, and frozen in the approval. */
function publishPayload(draftId: string, name: string, spec: Spec, c: Awaited<ReturnType<typeof inspect>>['ctx']) {
  const o = META_OBJ[spec.objective];
  const manual = spec.placements.map((p) => META_PLACEMENTS[p]);
  const targeting: Record<string, unknown> = {
    geo_locations: { countries: spec.countries }, age_min: spec.ageMin, age_max: spec.ageMax,
    ...(genders(spec.gender) ? { genders: genders(spec.gender) } : {}),
    ...(spec.interests.length ? { flexible_spec: [{ interests: spec.interests }] } : {}),
    targeting_automation: { advantage_audience: 0 }, // exactly the audience that was approved
    ...(manual.length ? { publisher_platforms: [...new Set(manual.map((m) => m.platform))] } : {}),
    ...Object.fromEntries(['facebook_positions', 'instagram_positions'].map((f) => [f, manual.filter((m) => m.field === f).map((m) => m.position)]).filter(([, v]) => v.length)),
  };
  return {
    kind: 'publish', draftId,
    account: { metaId: c.acc.meta_id, name: c.acc.name, currency: c.currency },
    campaign: { name, objective: o.objective, status: 'PAUSED', buying_type: 'AUCTION', special_ad_categories: spec.specialCategory === 'NONE' ? [] : [spec.specialCategory],
      daily_budget: String(toMinor(spec.dailyBudget!, c.currency)), bid_strategy: 'LOWEST_COST_WITHOUT_CAP' },
    adset: { name: `${name} · ad set`, billing_event: 'IMPRESSIONS', optimization_goal: o.goal, status: 'ACTIVE', targeting,
      ...(o.website ? { destination_type: 'WEBSITE' } : {}), ...(o.event ? { promoted_object: { pixel_id: spec.pixelId, custom_event_type: o.event } } : {}),
      ...(spec.startTime ? { start_time: new Date(spec.startTime).toISOString() } : {}), ...(spec.endTime ? { end_time: new Date(spec.endTime).toISOString() } : {}) },
    ads: spec.ads.map((ad, i) => ({ name: `${name} · ad ${i + 1}`, file: c.files[i], text: { message: ad.primaryText, headline: ad.headline, description: ad.description, cta: ad.cta, link: spec.link } })),
    identity: { pageId: c.page.meta_id, instagramId: c.ig?.meta_id ?? null },
    activate: spec.activate,
  };
}

function publishSummary(name: string, spec: Spec, c: Awaited<ReturnType<typeof inspect>>['ctx'], warnings: string[]) {
  const days = spec.endTime ? Math.max(1, Math.ceil((new Date(spec.endTime).getTime() - new Date(spec.startTime ?? Date.now()).getTime()) / 86400e3)) : null;
  const daily = spec.dailyBudget!;
  return {
    business: c.biz.name, account: `${c.acc.name} (${c.acc.meta_id})`, campaign: name,
    action: spec.activate ? 'Publish a new campaign and start delivery' : 'Publish a new campaign, created paused',
    changes: [
      { label: 'Objective', to: `${spec.objective} (${META_OBJ[spec.objective].objective})` },
      { label: 'Daily budget', to: money(daily, c.currency) },
      { label: 'Schedule', to: `${spec.startTime ? new Date(spec.startTime).toUTCString() : 'Starts when activated'} → ${spec.endTime ? new Date(spec.endTime).toUTCString() : 'no end date'}` },
      { label: 'Audience', to: `${spec.countries.join(', ')} · ages ${ageText(spec.ageMin, spec.ageMax)} · ${spec.gender}${spec.interests.length ? ` · interests: ${spec.interests.map((x) => x.name).join(', ')}` : ''}` },
      { label: 'Placements', to: spec.placements.length ? spec.placements.map((p) => PLACEMENTS.find((x) => x.id === p)?.label ?? p).join(', ') : 'Advantage+ (all placements)' },
      { label: 'Identity', to: `${c.page.name}${c.ig ? ` + ${c.ig.name}` : ''}` },
      { label: 'Ads', to: spec.ads.map((a, i) => `${c.files[i].kind} "${c.files[i].name}" · ${a.headline} · ${a.cta}`).join(' | ') },
      { label: 'Landing page', to: spec.link },
    ],
    budgetImpact: spec.activate
      ? `Spends up to ${money(daily, c.currency)} a day from activation${days ? `, at most about ${money(daily * days, c.currency)} over ${days} day(s)` : ` (about ${money(daily * 30.4, c.currency)} a month, no end date)`}. Meta may spend up to 75 % more on some days, averaging the daily budget over the week.`
      : `Nothing is spent while paused. Once activated: up to ${money(daily, c.currency)} a day.`,
    risks: [
      'Meta reviews every ad before delivery; ads can be rejected or restricted.',
      ...(spec.activate ? ['Delivery starts as soon as Meta approves the ads.'] : []),
      ...warnings,
    ],
  };
}

// ---------------------------------------------------------------- executing an approved change
type MetaDeps = { cfg: MetaConfig; graph: MetaGraph; pollMs?: number };

/** Runs one approved change exactly once. Never throws: the outcome is written to the approval (no retry = no double spend). */
export async function executeApproval(db: Db, orgId: string, approvalId: string, meta: MetaDeps | null) {
  const t = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, orgId, fn);
  const a = await t(async (tx) => (await tx.query(`UPDATE approvals SET status = 'executing' WHERE id = $1 AND status = 'approved' RETURNING *`, [approvalId])).rows[0]);
  if (!a) {
    // Only a job re-queued after the server died mid-post finds it still 'executing'. It is never sent again.
    await t((tx) => tx.query(`UPDATE approvals SET status = 'failed', executed_at = now(), error = 'The server stopped while sending this post, so it may have gone out. Check the account before trying again.' WHERE id = $1 AND kind = 'post' AND status = 'executing'`, [approvalId]));
    return; // already run, rejected or cancelled
  }
  const result: Record<string, unknown> = {};
  let connId: string | null = null;
  try {
    if (payloadHash(a.payload) !== a.payload_hash) throw new Error('The stored action does not match what was approved. Nothing was sent.');
    if (!meta) throw new Error('Meta is not configured on this server');
    const { token, conn } = await t((tx) => liveToken(tx, a.business_id, meta.cfg));
    connId = conn.id;
    const scope = a.payload.kind === 'post' ? POST_SCOPE[(a.payload as PostPayload).channel] : 'ads_management';
    if (!conn.scopes.includes(scope)) throw new Error(`The Meta connection lacks ${scope}. Reconnect and allow ${a.payload.kind === 'post' ? 'posting' : 'managing ads'}.`);
    const g = (method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, unknown> = {}, file?: Parameters<MetaGraph>[4]) =>
      meta.graph(method, path, Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])), token, file);
    const p = a.payload;
    if (p.kind === 'publish') await publish(g, p, result, meta.pollMs ?? 5000);
    else if (p.kind === 'post') await publishPost(t, a.business_id, p, token, result, meta);
    else {
      const o = await g('GET', p.objectId, { fields: 'account_id,status,daily_budget,targeting' });
      if (`act_${o.account_id}` !== p.account.metaId) throw new Error('The object no longer belongs to the approved ad account. Nothing was sent.');
      const changed = Object.entries(p.expect).find(([k, v]) => (k === 'targetingHash' ? payloadHash(o.targeting ?? null) : String(o[k] ?? '')) !== v);
      if (changed) throw new Error(`Its ${changed[0] === 'targetingHash' ? 'targeting' : changed[0].replace('_', ' ')} changed on Meta after this was requested. Nothing was sent; request the change again.`);
      result.response = p.kind === 'delete' ? await g('DELETE', p.objectId) : await g('POST', p.objectId, p.set);
    }
    await t(async (tx) => {
      await tx.query(`UPDATE approvals SET status = 'done', result = $2, executed_at = now() WHERE id = $1`, [a.id, result]);
      if (p.kind === 'publish' && p.draftId) await tx.query(`UPDATE campaign_drafts SET status = 'published', meta_campaign_id = $2 WHERE id = $1`, [p.draftId, result.campaignId]);
      await audit(tx, orgId, a.decided_by, p.kind === 'post' ? 'post.published' : 'campaign.executed', a.summary.campaign, { approvalId: a.id, kind: a.kind, result }, null);
    });
  } catch (e) {
    const msg = e instanceof MetaError ? metaFailure(e).message : String((e as Error).message ?? e);
    const partial = result.campaignId ? ` Created so far: campaign ${result.campaignId} (left paused, so nothing is spent). Delete it in Meta or request its deletion here.`
      : maybeSent(result, e) ? ' Meta gave no clear answer, so the post may have gone out. Check the account before trying again.' : '';
    await t(async (tx) => {
      if (e instanceof MetaError && e.code === 190 && connId) await markExpired(tx, connId, e.message);
      await tx.query(`UPDATE approvals SET status = 'failed', error = $2, result = $3, executed_at = now() WHERE id = $1`, [a.id, (msg + partial).slice(0, 1000), result]);
      await audit(tx, orgId, a.decided_by, a.kind === 'post' ? 'post.failed' : 'campaign.execution_failed', a.summary.campaign, { approvalId: a.id, kind: a.kind, error: msg.slice(0, 300), result }, null);
    });
  }
}

type G = (method: 'GET' | 'POST' | 'DELETE', path: string, params?: Record<string, unknown>, file?: Parameters<MetaGraph>[4]) => Promise<any>;

/** Campaign (paused) → ad set → creatives → ads; the campaign is switched on last, so a half-made campaign never spends. */
async function publish(g: G, p: any, result: Record<string, any>, pollMs: number) {
  const act = p.account.metaId;
  const media: { hash?: string; videoId?: string; thumbHash?: string }[] = [];
  const uploadImage = async (path: string, name: string, mime: string) => {
    const r = await g('POST', `${act}/adimages`, {}, { field: 'filename', path, name, mime });
    const hash = (Object.values(r.images ?? {})[0] as any)?.hash;
    if (!hash) throw new Error('Meta did not return an image hash');
    return hash as string;
  };
  for (const ad of p.ads) {
    const f = ad.file;
    if (!(await fileExists(f.key))) throw new Error(`The file of "${f.name}" is missing on the server`);
    if (f.kind === 'image') { media.push({ hash: await uploadImage(storagePath(f.key), `${f.name}.${f.key.split('.').pop()}`, f.mime) }); continue; }
    const thumb = join(tmpdir(), `thumb-${createHash('sha1').update(f.key).digest('hex')}.jpg`);
    try {
      await ffmpeg(['-ss', '0.5', '-i', storagePath(f.key), '-frames:v', '1', '-q:v', '3', thumb], 60_000);
      const thumbHash = await uploadImage(thumb, `${f.name}-thumbnail.jpg`, 'image/jpeg');
      const v = await g('POST', `${act}/advideos`, { name: f.name }, { field: 'source', path: storagePath(f.key), name: `${f.name}.mp4`, mime: 'video/mp4' });
      media.push({ videoId: String(v.id), thumbHash });
    } finally { await unlink(thumb).catch(() => {}); }
  }
  for (const m of media.filter((x) => x.videoId)) { // Meta must finish processing a video before an ad can use it
    for (let i = 0; ; i++) {
      const s = (await g('GET', m.videoId!, { fields: 'status' })).status?.video_status;
      if (s === 'ready') break;
      if (s === 'error') throw new Error('Meta could not process an uploaded video');
      if (i >= 120) throw new Error('Meta is still processing a video after 10 minutes');
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  result.campaignId = String((await g('POST', `${act}/campaigns`, p.campaign)).id);
  result.adsetId = String((await g('POST', `${act}/adsets`, { ...p.adset, campaign_id: result.campaignId })).id);
  result.ads = [];
  for (const [i, ad] of p.ads.entries()) {
    const m = media[i], t = ad.text, cta = { type: t.cta, value: { link: t.link } };
    const story = { page_id: p.identity.pageId, ...(p.identity.instagramId ? { instagram_user_id: p.identity.instagramId } : {}),
      ...(m.hash ? { link_data: { image_hash: m.hash, link: t.link, message: t.message, name: t.headline, description: t.description, call_to_action: cta } }
        : { video_data: { video_id: m.videoId, image_hash: m.thumbHash, message: t.message, title: t.headline, link_description: t.description, call_to_action: cta } }) };
    const creative = String((await g('POST', `${act}/adcreatives`, { name: `${ad.name} · creative`, object_story_spec: story })).id);
    const adId = String((await g('POST', `${act}/ads`, { name: ad.name, adset_id: result.adsetId, creative: { creative_id: creative }, status: 'ACTIVE' })).id);
    result.ads.push({ creativeId: creative, adId });
  }
  if (p.activate) { await g('POST', result.campaignId, { status: 'ACTIVE' }); result.activated = true; }
}

export const markApprovalFailed = async (db: Db, orgId: string, id: string, error: string) => {
  await withTenant(db, orgId, (tx) => tx.query(`UPDATE approvals SET status = 'failed', error = $2, executed_at = now() WHERE id = $1 AND status IN ('approved','executing')`, [id, error.slice(0, 1000)]));
};

// ---------------------------------------------------------------- routes
const DRAFT_COLS = `d.id, d.business_id AS "businessId", d.strategy_id AS "strategyId", d.name, d.spec, d.status, d.meta_campaign_id AS "metaCampaignId",
  d.created_at AS "createdAt", d.updated_at AS "updatedAt"`;
const APPROVAL_COLS = `a.id, a.business_id AS "businessId", a.draft_id AS "draftId", a.kind, a.status, a.summary, a.payload_hash AS "payloadHash",
  a.requested_at AS "requestedAt", ru.name AS "requestedBy", a.decided_at AS "decidedAt", du.name AS "decidedBy", a.note, a.result, a.error, a.executed_at AS "executedAt", a.run_at AS "runAt"`;
const APPROVAL_FROM = 'approvals a LEFT JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by';

export async function insertApproval(tx: Tx, req: any, businessId: string, kind: string, summary: any, payload: any, draftId: string | null, runAt: Date | null = null) {
  const r = (await tx.query(`INSERT INTO approvals (org_id, business_id, draft_id, kind, summary, payload, payload_hash, requested_by, run_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [req.auth.orgId, businessId, draftId, kind, summary, payload, payloadHash(payload), req.auth.userId, runAt])).rows[0];
  await audit(tx, req.auth.orgId, req.auth.userId, 'approval.requested', summary.campaign, { approvalId: r.id, kind, action: summary.action }, req.ip);
  return r;
}

export async function campaignRoutes(app: FastifyInstance, { requirePerm, tenant, cfg, graph }: Ctx & { cfg: MetaConfig | null; graph: MetaGraph | null }) {
  const getDraft = async (tx: Tx, id: string) => {
    const d = (await tx.query(`SELECT ${DRAFT_COLS} FROM campaign_drafts d WHERE d.id = $1`, [id])).rows[0];
    if (!d) throw new HttpError(404, 'Campaign not found');
    return d;
  };
  const withMeta = metaCaller(tenant, cfg, graph);

  // ---------- drafts ----------
  app.get('/api/businesses/:id/campaigns', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) =>
    (await tx.query(`SELECT ${DRAFT_COLS}, (SELECT status FROM approvals WHERE draft_id = d.id ORDER BY requested_at DESC LIMIT 1) AS "approvalStatus"
      FROM campaign_drafts d WHERE d.business_id = $1 ORDER BY d.updated_at DESC`, [(req.params as { id: string }).id])).rows));

  /** A new draft, prefilled from a strategy (audience, copy, placements, its posters and videos) and the linked Meta assets. */
  app.post('/api/businesses/:id/campaigns', {
    preHandler: requirePerm('business:write'),
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, properties: { strategyId: nullable(uuid), name: str(120) } } },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { strategyId?: string | null; name?: string };
    const d = await tenant(req, async (tx) => {
      const b = (await tx.query('SELECT name, website FROM businesses WHERE id = $1 AND archived_at IS NULL', [id])).rows[0];
      if (!b) throw new HttpError(404, 'Business not found');
      const st = body.strategyId ? (await tx.query('SELECT plan, outputs FROM strategies WHERE id = $1 AND business_id = $2', [body.strategyId, id])).rows[0] : null;
      if (body.strategyId && !st) throw new HttpError(404, 'Strategy not found');
      const linked = (await tx.query('SELECT id, type FROM meta_assets WHERE business_id = $1 AND linked AND available', [id])).rows;
      const only = (type: string) => { const l = linked.filter((a) => a.type === type); return l.length === 1 ? l[0].id : null; };
      const plan = st?.plan, aud = plan?.audiences?.[0];
      const videoIds = st?.outputs?.productionIds?.length ? (await tx.query(`SELECT jsonb_array_elements(versions)->>'videoId' AS id FROM video_productions WHERE id = ANY($1)`, [st.outputs.productionIds])).rows.map((r) => r.id) : [];
      const creatives = [...(st?.outputs?.designIds ?? []).map((x: string) => ({ type: 'design', id: x })), ...videoIds.map((x: string) => ({ type: 'video', id: x }))].slice(0, 6);
      const copy = plan?.copy, pick = (l: string[] | undefined, i: number) => (l?.length ? l[i % l.length] : '');
      const spec: Spec = {
        accountId: only('ad_account'), pageId: only('page'), instagramId: only('instagram'),
        objective: plan?.objective ?? 'traffic', pixelId: '', specialCategory: 'NONE', dailyBudget: null, startTime: null, endTime: null,
        countries: [], ageMin: aud?.ageMin ?? 18, ageMax: aud?.ageMax ?? 65, gender: aud?.gender ?? 'all', interests: [],
        placements: (plan?.placements ?? []).filter((p: string) => p in META_PLACEMENTS), link: /^https:\/\//.test(b.website) ? b.website : '', activate: false,
        ads: (creatives.length ? creatives : [null]).map((c: any, i: number) => ({ creative: c, primaryText: pick(copy?.primaryTexts, i), headline: pick(copy?.headlines, i), description: pick(copy?.descriptions, i), cta: copy?.ctas?.[0] ?? 'LEARN_MORE' })),
      };
      const name = (body.name?.trim() || `${b.name} · ${spec.objective}`).slice(0, 120);
      const r = (await tx.query(`INSERT INTO campaign_drafts (org_id, business_id, strategy_id, name, spec, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.auth.orgId, id, body.strategyId ?? null, name, spec, req.auth.userId])).rows[0];
      await audit(tx, req.auth.orgId!, req.auth.userId, 'campaign.draft_created', name, { businessId: id, strategyId: body.strategyId ?? null }, req.ip);
      return getDraft(tx, r.id);
    });
    return reply.status(201).send(d);
  });

  app.get('/api/campaigns/:id', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const d = await getDraft(tx, (req.params as { id: string }).id);
    const { errors, warnings, tips, ctx } = await inspect(tx, d.businessId, d.spec);
    const st = d.strategyId ? (await tx.query(`SELECT plan->'audiences' AS audiences, plan->>'budgetNote' AS "budgetNote", plan->'placements' AS placements FROM strategies WHERE id = $1`, [d.strategyId])).rows[0] : null;
    return { ...d, check: { errors, warnings, tips }, currency: ctx.currency, strategy: st };
  }));

  app.put('/api/campaigns/:id', {
    preHandler: requirePerm('business:write'),
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['name', 'spec'], properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, spec: specSchema } } },
  }, async (req) => tenant(req, async (tx) => {
    const { id } = req.params as { id: string };
    const { name, spec } = req.body as { name: string; spec: Spec };
    const d = await getDraft(tx, id);
    if (d.status === 'published') throw new HttpError(409, 'This campaign is already on Meta. Change it from Meta Ads Manager (with approval).');
    await tx.query('UPDATE campaign_drafts SET name = $2, spec = $3, updated_at = now() WHERE id = $1', [id, name.trim(), spec]);
    // An edit means the pending request no longer shows what would be sent.
    await tx.query(`UPDATE approvals SET status = 'cancelled', note = 'The draft was edited after this request' WHERE draft_id = $1 AND status = 'pending'`, [id]);
    return { ok: true };
  }));

  app.delete('/api/campaigns/:id', { preHandler: requirePerm('business:write'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const { id } = req.params as { id: string };
    await tx.query(`UPDATE approvals SET status = 'cancelled', note = 'The draft was deleted' WHERE draft_id = $1 AND status = 'pending'`, [id]);
    const r = (await tx.query('DELETE FROM campaign_drafts WHERE id = $1 RETURNING name', [id])).rows[0];
    if (!r) throw new HttpError(404, 'Campaign not found');
    await audit(tx, req.auth.orgId!, req.auth.userId, 'campaign.draft_deleted', r.name, {}, req.ip);
    return { ok: true };
  }));

  /** Creatives a campaign can use: designs (with their saved ad image) and videos (with a finished render). */
  app.get('/api/businesses/:id/campaign-creatives', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const { id } = req.params as { id: string };
    const designs = (await tx.query(`SELECT id, name, width, height, thumbnail, ad_image_at IS NOT NULL AS ready, coalesce(updated_at > ad_image_at, false) AS stale
      FROM designs WHERE business_id = $1 ORDER BY updated_at DESC LIMIT 100`, [id])).rows;
    const videos = (await tx.query(`SELECT v.id, v.name, r.id AS "renderId", r.width, r.height, r.duration_s::float8 AS duration, r.id IS NOT NULL AS ready FROM videos v
      LEFT JOIN LATERAL (SELECT id, width, height, duration_s FROM video_renders WHERE video_id = v.id AND status = 'ready' ORDER BY created_at DESC LIMIT 1) r ON true
      WHERE v.business_id = $1 ORDER BY v.updated_at DESC LIMIT 100`, [id])).rows;
    return { designs, videos };
  }));

  /** Meta's own interest list, so targeting uses real interest IDs instead of the strategist's free-text suggestions. */
  app.get('/api/businesses/:id/meta/interests', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...idParams, querystring: { type: 'object', additionalProperties: false, required: ['q'], properties: { q: { type: 'string', minLength: 2, maxLength: 80 } } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const r = await withMeta(req, id, (token) => graph!('GET', 'search', { type: 'adinterest', q: (req.query as { q: string }).q, limit: '10' }, token));
    return (r.data ?? []).map((x: any) => ({ id: String(x.id), name: String(x.name), path: x.path ?? [], audienceLower: x.audience_size_lower_bound ?? null, audienceUpper: x.audience_size_upper_bound ?? null }));
  });

  // ---------- approval requests ----------
  app.post('/api/campaigns/:id/request-publish', { preHandler: requirePerm('business:write'), schema: idParams }, async (req, reply) => {
    const r = await tenant(req, async (tx) => {
      const d = await getDraft(tx, (req.params as { id: string }).id);
      if (d.status === 'published') throw new HttpError(409, 'This campaign is already on Meta');
      const { errors, warnings, ctx } = await inspect(tx, d.businessId, d.spec);
      if (errors.length) throw new HttpError(400, `Fix these first: ${errors.join(' ')}`);
      await tx.query(`UPDATE approvals SET status = 'cancelled', note = 'Replaced by a newer request' WHERE draft_id = $1 AND status = 'pending'`, [d.id]);
      return insertApproval(tx, req, d.businessId, 'publish', publishSummary(d.name, d.spec, ctx, warnings), publishPayload(d.id, d.name, d.spec, ctx), d.id);
    });
    return reply.status(201).send(r);
  });

  /** Changes to live campaigns and ad sets: the current settings are read from Meta, so the approver sees current vs proposed. */
  app.post('/api/businesses/:id/approvals', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['kind', 'account', 'objectId'], properties: {
      kind: { type: 'string', enum: ['status', 'budget', 'targeting', 'delete'] }, account: uuid, objectId: { type: 'string', pattern: '^[0-9]{1,30}$' },
      status: { type: 'string', enum: ['ACTIVE', 'PAUSED'] }, dailyBudget: { type: 'number', exclusiveMinimum: 0, maximum: 10_000_000 },
      budgetChangePercent: { type: 'number', minimum: -90, maximum: 300 }, // from analytics recommendations: applied to the current budget read from Meta
      targeting: { type: 'object', additionalProperties: false, required: ['countries', 'ageMin', 'ageMax', 'gender'], properties: {
        countries: { type: 'array', minItems: 1, maxItems: 25, uniqueItems: true, items: { type: 'string', pattern: '^[A-Z]{2}$' } },
        ageMin: { type: 'integer', minimum: 18, maximum: 65 }, ageMax: { type: 'integer', minimum: 18, maximum: 65 }, gender: { type: 'string', enum: ['all', 'female', 'male'] } } },
    } } },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = req.body as { kind: 'status' | 'budget' | 'targeting' | 'delete'; account: string; objectId: string; status?: string; dailyBudget?: number; budgetChangePercent?: number; targeting?: { countries: string[]; ageMin: number; ageMax: number; gender: string } };
    const { acc, biz } = await tenant(req, async (tx) => ({
      acc: (await tx.query(`SELECT meta_id, name, details FROM meta_assets WHERE id = $1 AND business_id = $2 AND type = 'ad_account' AND linked AND available`, [b.account, id])).rows[0],
      biz: (await tx.query('SELECT name FROM businesses WHERE id = $1', [id])).rows[0],
    }));
    if (!acc) throw new HttpError(404, 'Ad account is not linked to this business');
    const o = await withMeta(req, id, (token) => graph!('GET', b.objectId, { fields: 'id,name,account_id,status,effective_status,daily_budget,lifetime_budget,targeting,campaign_id,adset_id' }, token));
    if (`act_${o.account_id}` !== acc.meta_id) throw new HttpError(404, 'This campaign or ad set is not in the linked ad account');
    const level = o.adset_id ? 'ad' : o.campaign_id ? 'ad set' : 'campaign', cur: string = acc.details.currency ?? '';
    if (level === 'ad' && b.kind !== 'status' && b.kind !== 'delete') throw new HttpError(400, 'Budgets and targeting are set on the campaign or ad set, not on an ad');
    const base = { kind: b.kind, objectId: b.objectId, account: { metaId: acc.meta_id } };
    const head = { business: biz.name, account: `${acc.name} (${acc.meta_id})`, campaign: `${o.name} (${level} ${o.id})` };
    const daily = budget(o.daily_budget, cur);
    if (b.kind === 'budget' && b.dailyBudget == null && b.budgetChangePercent != null && daily != null) b.dailyBudget = Math.round(daily * (1 + b.budgetChangePercent / 100) * 100) / 100;
    let summary: any, payload: any;
    if (b.kind === 'status') {
      if (!b.status) throw new HttpError(400, 'Choose ACTIVE or PAUSED');
      if (o.status === b.status) throw new HttpError(400, `It is already ${b.status}`);
      payload = { ...base, expect: { status: o.status }, set: { status: b.status } };
      summary = { ...head, action: b.status === 'PAUSED' ? `Pause this ${level}` : `Start delivery of this ${level}`, changes: [{ label: 'Status', from: o.status, to: b.status }],
        budgetImpact: b.status === 'PAUSED' ? `Stops spending${daily ? ` (currently up to ${money(daily, cur)} a day at this level)` : ''}.` : `Starts spending${daily ? ` up to ${money(daily, cur)} a day` : ' its budget'} once Meta approves the ads.`,
        risks: b.status === 'PAUSED' ? ['Delivery and results stop; a long pause can make Meta re-learn when it restarts.'] : ['Money is spent as soon as delivery starts.'] };
    } else if (b.kind === 'budget') {
      if (b.dailyBudget == null) throw new HttpError(400, 'Enter the new daily budget');
      if (daily == null) throw new HttpError(400, o.lifetime_budget ? 'This uses a lifetime budget; change it in Meta Ads Manager.' : `This ${level} has no daily budget of its own (it is set on the ${level === 'campaign' ? 'ad sets' : 'campaign'}).`);
      const minor = toMinor(b.dailyBudget, cur), change = (b.dailyBudget - daily) / daily;
      payload = { ...base, expect: { daily_budget: String(o.daily_budget) }, set: { daily_budget: String(minor) } };
      summary = { ...head, action: `Change the daily budget of this ${level}`, changes: [{ label: 'Daily budget', from: money(daily, cur), to: money(b.dailyBudget, cur) }],
        budgetImpact: `${change >= 0 ? '+' : '−'}${money(Math.abs(b.dailyBudget - daily), cur)} a day (about ${change >= 0 ? '+' : '−'}${money(Math.abs(b.dailyBudget - daily) * 30.4, cur)} a month), ${Math.round(change * 100)} %.`,
        risks: [...(Math.abs(change) > 0.2 ? ['Changes over about 20 % at once can send the ad set back into Meta\'s learning phase (Meta guidance; an estimate, not a certainty).'] : []),
          ...(change > 0 ? ['Meta may spend up to 75 % above the daily budget on some days, averaging it over the week.'] : [])] };
    } else if (b.kind === 'targeting') {
      if (level !== 'ad set' || !o.targeting) throw new HttpError(400, 'Targeting is changed on an ad set');
      if (!b.targeting || b.targeting.ageMin > b.targeting.ageMax) throw new HttpError(400, 'Enter countries and a valid age range');
      const t = b.targeting, old = o.targeting;
      const next = { ...old, geo_locations: { countries: t.countries }, age_min: t.ageMin, age_max: t.ageMax, ...(genders(t.gender) ? { genders: genders(t.gender) } : {}) };
      if (!genders(t.gender)) delete next.genders;
      payload = { ...base, expect: { targetingHash: payloadHash(old) }, set: { targeting: next } };
      const where = (x: any) => [...(x.geo_locations?.countries ?? []), ...(x.geo_locations?.regions ?? []).map((r: any) => r.name), ...(x.geo_locations?.cities ?? []).map((c: any) => c.name)].join(', ') || '—';
      const g = (x: any) => (x.genders?.[0] === 1 ? 'male' : x.genders?.[0] === 2 ? 'female' : 'all');
      summary = { ...head, action: 'Change the targeting of this ad set', changes: [
        { label: 'Locations', from: where(old), to: t.countries.join(', ') }, { label: 'Ages', from: ageText(old.age_min ?? 18, old.age_max ?? 65), to: ageText(t.ageMin, t.ageMax) },
        { label: 'Gender', from: g(old), to: t.gender }], budgetImpact: 'No budget change; cost per result may change with the audience.',
        risks: ['A targeting change sends the ad set back into Meta\'s learning phase.', ...(old.geo_locations?.regions || old.geo_locations?.cities ? ['Its regions and cities are replaced by whole countries.'] : [])] };
    } else {
      payload = { ...base, expect: { status: o.status } };
      summary = { ...head, action: `Delete this ${level}`, changes: [{ label: 'Status', from: o.status, to: 'DELETED' }],
        budgetImpact: `Stops all spending${daily ? ` (currently up to ${money(daily, cur)} a day)` : ''}.`,
        risks: ['Deleting cannot be undone. Its past results stay in Meta reporting.', ...(level === 'campaign' ? ['All its ad sets and ads are deleted too.'] : [])] };
    }
    const r = await tenant(req, (tx) => insertApproval(tx, req, id, b.kind, summary, payload, null));
    return reply.status(201).send(r);
  });

  // ---------- reviewing and deciding ----------
  app.get('/api/businesses/:id/approvals', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) =>
    (await tx.query(`SELECT ${APPROVAL_COLS} FROM ${APPROVAL_FROM} WHERE a.business_id = $1 ORDER BY a.requested_at DESC LIMIT 100`, [(req.params as { id: string }).id])).rows));

  app.get('/api/approvals/:id', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const r = (await tx.query(`SELECT ${APPROVAL_COLS}, a.payload FROM ${APPROVAL_FROM} WHERE a.id = $1`, [(req.params as { id: string }).id])).rows[0];
    if (!r) throw new HttpError(404, 'Approval not found');
    return r;
  }));

  /** The only door to Meta writes. The approver must send the hash of the payload they were shown. */
  app.post('/api/approvals/:id/decide', {
    preHandler: requirePerm('campaigns:approve'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['decision', 'payloadHash'], properties: {
      decision: { type: 'string', enum: ['approve', 'reject'] }, payloadHash: { type: 'string', pattern: '^[0-9a-f]{64}$' }, note: str(500) } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { decision: 'approve' | 'reject'; payloadHash: string; note?: string };
    if (b.decision === 'approve' && (!cfg || !graph)) throw new HttpError(503, 'Meta is not configured on this server');
    return tenant(req, async (tx) => {
      const a = (await tx.query('SELECT id, status, kind, summary, payload, payload_hash, run_at FROM approvals WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!a) throw new HttpError(404, 'Approval not found');
      if (a.status !== 'pending') throw new HttpError(409, `This request is already ${a.status}`);
      if (b.payloadHash !== a.payload_hash || payloadHash(a.payload) !== a.payload_hash) throw new HttpError(409, 'This request changed since you opened it. Review it again.');
      if (b.decision === 'approve' && a.run_at && a.run_at < new Date()) throw new HttpError(409, 'The scheduled time has passed. Reject this and request the post again with a new time.');
      const status = b.decision === 'approve' ? 'approved' : 'rejected';
      await tx.query('UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), note = $4 WHERE id = $1', [id, status, req.auth.userId, b.note?.trim() || null]);
      if (status === 'approved') await enqueue(tx, req.auth.orgId!, 'approval.execute', { approvalId: id }, a.run_at);
      await audit(tx, req.auth.orgId!, req.auth.userId, `approval.${status}`, a.summary.campaign, { approvalId: id, kind: a.kind, action: a.summary.action, payloadHash: a.payload_hash }, req.ip);
      return { status };
    });
  });

  app.post('/api/approvals/:id/cancel', { preHandler: requirePerm('business:write'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const r = (await tx.query(`UPDATE approvals SET status = 'cancelled', note = 'Withdrawn' WHERE id = $1 AND (status = 'pending' OR (kind = 'post' AND status = 'approved')) RETURNING summary`, [(req.params as { id: string }).id])).rows[0];
    if (!r) throw new HttpError(409, 'This can no longer be withdrawn');
    await audit(tx, req.auth.orgId!, req.auth.userId, 'approval.cancelled', r.summary.campaign, {}, req.ip);
    return { ok: true };
  }));
}
