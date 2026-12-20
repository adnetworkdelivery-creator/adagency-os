import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { audit, type Tx } from './db.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { AI_MODEL, costUsd, type AiCall } from './creative.ts';
import { mapInsights, metaCaller, type MetaConfig, type MetaGraph } from './meta.ts';

// Stage 13: actual performance. A sync copies Meta's daily insights for one linked ad account into insight_daily;
// the report and every finding are computed from those stored, actual numbers. The optional AI analyst only explains them.

const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;
export const MIN_IMP = 1000; // below this an ad's rates are noise
const AD_FIELDS = 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,reach,clicks,actions,action_values';
const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => day(new Date(Date.parse(s) + n * 864e5));

/** Follows Meta's cursor paging. shortcut: stops at `max` pages (10 000 rows a call), enough for a 90-day ad-level window of ~100 ads. */
async function allPages(graph: MetaGraph, path: string, params: Record<string, string>, token: string, max = 20) {
  const out: any[] = [];
  let after: string | undefined;
  for (let i = 0; i < max; i++) {
    const r = await graph('GET', path, { ...params, limit: '500', ...(after ? { after } : {}) }, token);
    out.push(...(r.data ?? []));
    after = r.paging?.next ? r.paging?.cursors?.after : undefined;
    if (!after) break;
  }
  return out;
}

// ---------------------------------------------------------------- metrics
export type Sums = { spend: number; impressions: number; clicks: number; purchases: number | null; leads: number | null; purchaseValue: number | null };
const n = (v: unknown) => (v == null ? null : Number(v));
/** Rates from sums. Null means "not reported" or "nothing to divide by", never zero. */
export function derive(s: Sums) {
  const conversions = s.purchases == null && s.leads == null ? null : (s.purchases ?? 0) + (s.leads ?? 0);
  return {
    ...s, conversions,
    ctr: s.impressions ? (s.clicks / s.impressions) * 100 : null, cpc: s.clicks ? s.spend / s.clicks : null,
    cpm: s.impressions ? (s.spend / s.impressions) * 1000 : null, cpa: conversions ? s.spend / conversions : null,
    roas: s.purchaseValue != null && s.spend ? s.purchaseValue / s.spend : null,
  };
}
export type Metrics = ReturnType<typeof derive>;
const SUMS = `sum(spend)::float8 AS spend, sum(impressions)::float8 AS impressions, sum(clicks)::float8 AS clicks,
  sum(purchases)::float8 AS purchases, sum(leads)::float8 AS leads, sum(purchase_value)::float8 AS "purchaseValue"`;
const toSums = (r: any): Sums => ({ spend: r?.spend ?? 0, impressions: r?.impressions ?? 0, clicks: r?.clicks ?? 0, purchases: n(r?.purchases), leads: n(r?.leads), purchaseValue: n(r?.purchaseValue) });

// ---------------------------------------------------------------- findings
export type Finding = {
  type: 'underperforming' | 'strong' | 'fatigue' | 'budget' | 'audience' | 'tracking';
  severity: 'high' | 'medium' | 'info'; title: string; detail: string; evidence: string;
  adId?: string; action?: { kind: 'status' | 'budget'; objectId: string; status?: 'PAUSED'; budgetChangePercent?: number; label: string };
};
export type AdIn = Metrics & { id: string; name: string; adsetId: string; firstDate: string; lastDate: string; recent: Sums; prior: Sums };
export type SetIn = Metrics & { id: string; name: string };
export type Segment = Sums & { age: string; gender: string };
const pct = (v: number) => `${Math.round(v * 100)} %`;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Rule-based checks on actual results. Thresholds are conservative so a finding is backed by enough delivery. */
export function analyse(i: { currency: string; total: Metrics; ads: AdIn[]; adsets: SetIn[]; segments: Segment[]; until: string }): Finding[] {
  const out: Finding[] = [], cur = i.currency, t = i.total;
  const money = (v: number) => `${cur} ${v.toFixed(2)}`;
  const f = (x: number | null, d = 2) => (x == null ? '—' : x.toFixed(d));
  if (!t.spend) return out;

  if (t.conversions == null) out.push({ type: 'tracking', severity: 'medium', title: 'No conversions are reported',
    detail: 'Meta reports spend but no purchases or leads for this account. Without the Meta Pixel or Conversions API on the website, results can only be judged by clicks.',
    evidence: `${money(t.spend)} spent, 0 conversions reported.` });

  const ads = i.ads.filter((a) => a.impressions >= MIN_IMP);
  const med = ads.length >= 2 ? median(ads.map((a) => a.ctr!)) : null;
  for (const a of ads) {
    const share = a.spend / t.spend, ev = `CTR ${f(a.ctr)} % (median ${f(med)} %), ${money(a.spend)} spent (${pct(share)}), ${a.conversions ?? 0} conversions${a.cpa != null ? `, cost per result ${money(a.cpa)}` : ''}.`;
    const pause = { kind: 'status' as const, objectId: a.id, status: 'PAUSED' as const, label: 'Request approval to pause this ad' };
    if (t.cpa != null && !a.conversions && a.spend >= 2 * t.cpa) {
      out.push({ type: 'underperforming', severity: 'high', adId: a.id, title: `“${a.name}” spent without results`, evidence: ev, action: pause,
        detail: `It spent more than twice the account's cost per result (${money(t.cpa)}) and brought no conversions.` });
    } else if (med != null && a.ctr! < 0.5 * med && share >= 0.05) {
      out.push({ type: 'underperforming', severity: 'medium', adId: a.id, title: `“${a.name}” gets few clicks`, evidence: ev, action: pause,
        detail: 'Its click-through rate is less than half the median of this account\'s ads. Pause it or replace the creative.' });
    } else if (med != null && (a.ctr! >= 1.5 * med || (a.roas != null && t.roas != null && a.roas >= 1.5 * t.roas))) {
      out.push({ type: 'strong', severity: 'info', adId: a.id, title: `“${a.name}” performs well`, evidence: ev + (a.roas != null ? ` ROAS ${f(a.roas)}.` : ''),
        detail: share < 0.2 ? 'It gets a small share of the budget. Make variations of this creative and give its ad set more budget.' : 'Reuse its message and layout in new creatives.' });
    }
    // fatigue: the last 7 days against the 7 before, for ads that have run at least 14 days
    const r = derive(a.recent), p = derive(a.prior);
    const running = (Date.parse(a.lastDate) - Date.parse(a.firstDate)) / 864e5 + 1;
    if (running >= 14 && a.lastDate >= addDays(i.until, -2) && a.recent.impressions >= MIN_IMP && a.prior.impressions >= MIN_IMP && r.ctr! <= 0.75 * p.ctr!) {
      out.push({ type: 'fatigue', severity: 'medium', adId: a.id, title: `“${a.name}” may be wearing out`,
        detail: 'Its click-through rate fell by a quarter or more in the last week. A fresh creative or new audience usually helps. Meta frequency is not part of this check.',
        evidence: `CTR ${f(p.ctr)} % → ${f(r.ctr)} %, CPM ${f(p.cpm)} → ${f(r.cpm)} (${cur}), last 7 days against the 7 before.` });
    }
  }

  // budget efficiency between ad sets: share of spend against share of results
  const byConv = (t.conversions ?? 0) >= 5, key = byConv ? 'conversions' : 'clicks';
  const sets = i.adsets.filter((s) => s.spend > 0);
  const totalKey = sets.reduce((x, s) => x + ((s as any)[key] ?? 0), 0);
  if (sets.length >= 2 && (byConv || t.clicks >= 100) && totalKey > 0) {
    for (const s of sets) {
      const spendShare = s.spend / t.spend, resShare = ((s as any)[key] ?? 0) / totalKey, unit = byConv ? 'results' : 'clicks (no conversions reported)';
      const ev = `${pct(spendShare)} of spend, ${pct(resShare)} of ${unit}.`;
      if (spendShare - resShare >= 0.25) out.push({ type: 'budget', severity: 'medium', title: `Ad set “${s.name}” uses budget inefficiently`, evidence: ev,
        detail: 'It takes much more of the budget than it returns. Lowering its daily budget moves spend to better ad sets.',
        action: { kind: 'budget', objectId: s.id, budgetChangePercent: -20, label: 'Request approval for −20 % daily budget' } });
      else if (resShare - spendShare >= 0.25) out.push({ type: 'budget', severity: 'info', title: `Ad set “${s.name}” could take more budget`, evidence: ev,
        detail: 'It returns more than its share of the budget. Raise its budget in steps of about 20 % so delivery stays stable. More budget does not guarantee the same rate.',
        action: { kind: 'budget', objectId: s.id, budgetChangePercent: 20, label: 'Request approval for +20 % daily budget' } });
    }
  }

  // audience: age and gender segments
  const segTotal = i.segments.reduce((x, s) => x + s.spend, 0);
  const all = derive(i.segments.reduce<Sums>((x, s) => ({ spend: x.spend + s.spend, impressions: x.impressions + s.impressions, clicks: x.clicks + s.clicks,
    purchases: s.purchases == null ? x.purchases : (x.purchases ?? 0) + s.purchases, leads: s.leads == null ? x.leads : (x.leads ?? 0) + s.leads, purchaseValue: null }),
  { spend: 0, impressions: 0, clicks: 0, purchases: null, leads: null, purchaseValue: null }));
  for (const sg of i.segments) {
    const m = derive(sg), share = segTotal ? sg.spend / segTotal : 0, name = `${sg.gender} ${sg.age}`;
    if (share < 0.1 || sg.impressions < MIN_IMP) continue;
    const useCpa = all.cpa != null && (all.conversions ?? 0) >= 5;
    const weak = useCpa ? (m.cpa == null || m.cpa >= 1.5 * all.cpa!) : m.ctr! < 0.6 * all.ctr!;
    const strong = useCpa ? m.cpa != null && m.cpa <= 0.67 * all.cpa! : m.ctr! >= 1.4 * all.ctr!;
    const ev = `${pct(share)} of spend, CTR ${f(m.ctr)} % (all ${f(all.ctr)} %)${useCpa ? `, cost per result ${m.cpa == null ? 'no results' : money(m.cpa)} (all ${money(all.cpa!)})` : ''}.`;
    if (weak) out.push({ type: 'audience', severity: 'medium', title: `Audience ${name} responds poorly`, evidence: ev,
      detail: 'Consider narrowing the age range or gender of the ad sets that reach this group, or test a creative made for it.' });
    else if (strong) out.push({ type: 'audience', severity: 'info', title: `Audience ${name} responds well`, evidence: ev,
      detail: 'Consider an ad set aimed at this group, with creatives written for it.' });
  }
  const rank = { high: 0, medium: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

// ---------------------------------------------------------------- report
/** Our published ads → the design or video they came from, through the approved publish result. */
async function adCreatives(tx: Tx, businessId: string) {
  const rows = (await tx.query(`SELECT r.ad->>'adId' AS "adId", c->>'type' AS type, c->>'id' AS id, coalesce(ds.name, v.name) AS name
    FROM approvals a JOIN campaign_drafts d ON d.id = a.draft_id
    CROSS JOIN LATERAL jsonb_array_elements(a.result->'ads') WITH ORDINALITY r(ad, i)
    CROSS JOIN LATERAL (SELECT d.spec->'ads'->((r.i - 1)::int)->'creative' AS c) x
    LEFT JOIN designs ds ON c->>'type' = 'design' AND ds.id::text = c->>'id'
    LEFT JOIN videos v ON c->>'type' = 'video' AND v.id::text = c->>'id'
    WHERE a.business_id = $1 AND a.kind = 'publish' AND a.status = 'done'`, [businessId])).rows;
  return Object.fromEntries(rows.filter((r) => r.adId && r.id).map((r) => [r.adId, { type: r.type, id: r.id, name: r.name }]));
}

export async function buildReport(tx: Tx, businessId: string, accountId: string, currency: string, days: number) {
  const last = (await tx.query(`SELECT id, since::text, until::text, rows, breakdowns, synced_at AS "syncedAt" FROM analytics_syncs
    WHERE business_id = $1 AND account_id = $2 ORDER BY synced_at DESC LIMIT 1`, [businessId, accountId])).rows[0] ?? null;
  const until = last?.until ?? day(new Date()), since = addDays(until, -(days - 1)), prevSince = addDays(since, -days), prevUntil = addDays(since, -1);
  const w = `business_id = $1 AND account_id = $2`;
  const q = async (sql: string, extra: unknown[] = []) => (await tx.query(sql, [businessId, accountId, ...extra])).rows;

  const [cur] = await q(`SELECT ${SUMS} FROM insight_daily WHERE ${w} AND level = 'account' AND date BETWEEN $3 AND $4`, [since, until]);
  const [prev] = await q(`SELECT ${SUMS}, count(*)::int AS days FROM insight_daily WHERE ${w} AND level = 'account' AND date BETWEEN $3 AND $4`, [prevSince, prevUntil]);
  const daily = (await q(`SELECT date::text, reach::float8 AS reach, ${SUMS} FROM insight_daily WHERE ${w} AND level = 'account' AND date BETWEEN $3 AND $4
    GROUP BY date, reach ORDER BY date`, [since, until])).map((r) => ({ date: r.date, reach: n(r.reach), ...derive(toSums(r)) }));
  const group = (cols: string, by: string) => q(`SELECT ${cols}, ${SUMS} FROM insight_daily WHERE ${w} AND level = 'ad' AND date BETWEEN $3 AND $4
    GROUP BY ${by} ORDER BY sum(spend) DESC`, [since, until]);
  // once the account reports conversions, an ad that reports none has zero, not "not reported"
  const tracked = cur?.purchases != null || cur?.leads != null;
  const fill = (x: Sums): Sums => (tracked && x.purchases == null && x.leads == null ? { ...x, purchases: 0 } : x);
  const campaigns = (await group(`campaign_id AS id, max(campaign_name) AS name`, 'campaign_id')).map((r) => ({ id: r.id, name: r.name, ...derive(fill(toSums(r))) }));
  const adsets = (await group(`adset_id AS id, max(adset_name) AS name, max(campaign_name) AS campaign`, 'adset_id')).map((r) => ({ id: r.id, name: r.name, campaign: r.campaign, ...derive(fill(toSums(r))) }));
  // fatigue: the last 7 days against the 7 before, whatever the report range. Only those 14 days are read, so
  // "running 14 days" means delivering on the first of them (the check also needs enough impressions in each week).
  const win = (a: number, b: number) => `jsonb_build_object('spend', coalesce(sum(spend) FILTER (WHERE date BETWEEN $3::date - ${a} AND $3::date - ${b}), 0),
    'impressions', coalesce(sum(impressions) FILTER (WHERE date BETWEEN $3::date - ${a} AND $3::date - ${b}), 0),
    'clicks', coalesce(sum(clicks) FILTER (WHERE date BETWEEN $3::date - ${a} AND $3::date - ${b}), 0))`;
  const hist = Object.fromEntries((await q(`SELECT object_id AS id, min(date)::text AS "firstDate", max(date)::text AS "lastDate", ${win(6, 0)} AS recent, ${win(13, 7)} AS prior
    FROM insight_daily WHERE ${w} AND level = 'ad' AND date BETWEEN $3::date - 13 AND $3 GROUP BY object_id`, [until])).map((r) => [r.id, r]));
  const creatives = await adCreatives(tx, businessId);
  const ads = (await group(`object_id AS id, max(object_name) AS name, max(adset_id) AS "adsetId", max(adset_name) AS adset, max(campaign_name) AS campaign`, 'object_id')).map((r) => ({
    id: r.id, name: r.name, adsetId: r.adsetId, adset: r.adset, campaign: r.campaign, firstDate: hist[r.id]?.firstDate ?? until, lastDate: hist[r.id]?.lastDate ?? since, // no delivery in the last 14 days
    recent: toSums(hist[r.id]?.recent), prior: toSums(hist[r.id]?.prior), creative: creatives[r.id] ?? null, ...derive(fill(toSums(r))) }));
  const segments: Segment[] = last?.breakdowns ?? [];
  const total = derive(toSums(cur));
  return {
    currency, days, since, until, lastSync: last && { at: last.syncedAt, since: last.since, until: last.until },
    total, previous: prev?.days ? { since: prevSince, until: prevUntil, ...derive(toSums(prev)) } : null,
    daily, campaigns, adsets, ads, segments,
    findings: analyse({ currency, total, ads, adsets, segments, until }),
  };
}

/** Top and bottom ads of the last 30 days, with actual metrics, for the strategist and creative briefs. Null without data. */
export async function creativeLearnings(tx: Tx, businessId: string) {
  const creatives = await adCreatives(tx, businessId);
  const rows = (await tx.query(`SELECT object_id AS id, max(object_name) AS name, ${SUMS} FROM insight_daily
    WHERE business_id = $1 AND level = 'ad' AND date >= current_date - 30 GROUP BY object_id HAVING sum(impressions) >= $2`, [businessId, MIN_IMP])).rows
    .map((r) => ({ id: r.id, name: r.name, m: derive(toSums(r)) })).sort((a, b) => b.m.ctr! - a.m.ctr!);
  if (rows.length < 2) return null;
  const pick = (r: (typeof rows)[number]) => ({ ad: r.name, creative: creatives[r.id]?.name ?? null, ctrPercent: +r.m.ctr!.toFixed(2),
    cpc: r.m.cpc && +r.m.cpc.toFixed(2), conversions: r.m.conversions, roas: r.m.roas && +r.m.roas.toFixed(2), spend: +r.m.spend.toFixed(2) });
  const k = Math.min(3, rows.length >> 1);
  return { note: 'Actual Meta results of this business, last 30 days. Lean on what worked; avoid what did not.', best: rows.slice(0, k).map(pick), worst: rows.slice(-k).map(pick) };
}

// ---------------------------------------------------------------- AI analyst (optional)
const s = { type: 'string' } as const;
const aiSchema = { type: 'object', additionalProperties: false, required: ['summary', 'priorities', 'creativeIdeas'], properties: {
  summary: s,
  priorities: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title', 'detail', 'basis'],
    properties: { title: s, detail: s, basis: { type: 'string', enum: ['actual', 'estimate'] } } } },
  creativeIdeas: { type: 'array', items: s },
} };
const SYSTEM = `You are the performance analyst of an advertising agency. You get a business's actual Meta ad results (JSON) and the rule-based findings computed from them.
Write a short summary for the client, up to 5 priorities and up to 5 ideas for new creatives grounded in what worked.
Use only the numbers given; never invent results. Mark a priority "actual" when it restates measured results and "estimate" when it predicts an outcome.
Say when data is too thin to conclude. Changes to live ads always need the client's approval in the platform.`;

export async function analyticsRoutes(app: FastifyInstance, { requirePerm, tenant, cfg, graph, ai }: Ctx & { cfg: MetaConfig | null; graph: MetaGraph | null; ai: AiCall | null }) {
  const withMeta = metaCaller(tenant, cfg, graph);
  const account = (tx: Tx, businessId: string, accId: string) => tx.query(`SELECT meta_id, name, details FROM meta_assets
    WHERE id = $1 AND business_id = $2 AND type = 'ad_account' AND linked AND available`, [accId, businessId]).then((r) => {
    if (!r.rows[0]) throw new HttpError(404, 'Ad account is not linked to this business');
    return r.rows[0] as { meta_id: string; name: string; details: { currency?: string } };
  });
  const query = { type: 'object', additionalProperties: false, required: ['account'], properties: { account: uuid, days: { type: 'integer', minimum: 7, maximum: 90, default: 30 } } } as const;

  app.post('/api/businesses/:id/analytics/sync', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { ...idParams, body: query },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { account: string; days: number };
    const acc = await tenant(req, (tx) => account(tx, id, b.account));
    const until = day(new Date()), since = addDays(until, -(b.days * 2 - 1)); // twice the range, for the previous-period comparison
    const range = { time_range: JSON.stringify({ since, until }) };
    const { ads, accts, segs } = await withMeta(req, id, async (token, g) => ({
      ads: await allPages(g, `${acc.meta_id}/insights`, { level: 'ad', time_increment: '1', fields: AD_FIELDS, ...range }, token),
      accts: await allPages(g, `${acc.meta_id}/insights`, { level: 'account', time_increment: '1', fields: 'spend,impressions,reach,clicks,actions,action_values', ...range }, token),
      segs: await allPages(g, `${acc.meta_id}/insights`, { level: 'account', breakdowns: 'age,gender', fields: 'spend,impressions,clicks,actions,action_values',
        time_range: JSON.stringify({ since: addDays(until, -(b.days - 1)), until }) }, token, 2),
    }));
    const row = (level: 'ad' | 'account', i: any) => {
      const m = mapInsights(i)!;
      return { level, object_id: level === 'ad' ? String(i.ad_id) : acc.meta_id, object_name: level === 'ad' ? i.ad_name : acc.name,
        campaign_id: i.campaign_id ?? null, campaign_name: i.campaign_name ?? null, adset_id: i.adset_id ?? null, adset_name: i.adset_name ?? null,
        date: i.date_start, spend: m.spend ?? 0, impressions: m.impressions ?? 0, reach: m.reach, clicks: m.clicks ?? 0, purchases: m.purchases, leads: m.leads, purchase_value: m.purchaseValue };
    };
    const rows = [...ads.filter((i) => i.ad_id).map((i) => row('ad', i)), ...accts.map((i) => row('account', i))];
    const breakdowns: Segment[] = segs.map((i) => { const m = mapInsights(i)!; return { age: i.age, gender: i.gender, spend: m.spend ?? 0, impressions: m.impressions ?? 0, clicks: m.clicks ?? 0, purchases: m.purchases, leads: m.leads, purchaseValue: m.purchaseValue }; });
    await tenant(req, async (tx) => {
      // replace the window, so days Meta no longer reports (deleted ads, corrected numbers) do not linger
      await tx.query('DELETE FROM insight_daily WHERE business_id = $1 AND account_id = $2 AND date BETWEEN $3 AND $4', [id, acc.meta_id, since, until]);
      await tx.query(`INSERT INTO insight_daily (org_id, business_id, account_id, level, object_id, object_name, campaign_id, campaign_name, adset_id, adset_name, date,
        spend, impressions, reach, clicks, purchases, leads, purchase_value)
        SELECT $1, $2, $3, x.level, x.object_id, x.object_name, x.campaign_id, x.campaign_name, x.adset_id, x.adset_name, x.date,
          x.spend, x.impressions, x.reach, x.clicks, x.purchases, x.leads, x.purchase_value
        FROM jsonb_to_recordset($4::jsonb) AS x(level text, object_id text, object_name text, campaign_id text, campaign_name text, adset_id text, adset_name text,
          date date, spend numeric, impressions bigint, reach bigint, clicks bigint, purchases numeric, leads numeric, purchase_value numeric)
        ON CONFLICT (business_id, level, object_id, date) DO UPDATE SET spend = excluded.spend, impressions = excluded.impressions, reach = excluded.reach,
          clicks = excluded.clicks, purchases = excluded.purchases, leads = excluded.leads, purchase_value = excluded.purchase_value, object_name = excluded.object_name,
          campaign_name = excluded.campaign_name, adset_name = excluded.adset_name, fetched_at = now()`,
      [req.auth.orgId, id, acc.meta_id, JSON.stringify(rows)]);
      await tx.query(`INSERT INTO analytics_syncs (org_id, business_id, account_id, since, until, rows, breakdowns, synced_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [req.auth.orgId, id, acc.meta_id, since, until, rows.length, JSON.stringify(breakdowns), req.auth.userId]);
      await audit(tx, req.auth.orgId!, req.auth.userId, 'analytics.synced', acc.name, { since, until, rows: rows.length }, req.ip);
    });
    return { since, until, rows: rows.length };
  });

  app.get('/api/businesses/:id/analytics', { preHandler: requirePerm('business:read'), schema: { ...idParams, querystring: query } }, async (req) => {
    const { id } = req.params as { id: string };
    const qs = req.query as { account: string; days: number };
    return tenant(req, async (tx) => {
      const acc = await account(tx, id, qs.account);
      return { account: { name: acc.name, metaId: acc.meta_id }, ...(await buildReport(tx, id, acc.meta_id, acc.details.currency ?? '', qs.days)) };
    });
  });

  app.post('/api/businesses/:id/analytics/ai', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { ...query, properties: { ...query.properties, fresh: { type: 'boolean' } } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { account: string; days: number; fresh?: boolean };
    const { biz, r } = await tenant(req, async (tx) => {
      const acc = await account(tx, id, b.account);
      const biz = (await tx.query('SELECT name, industry, ad_preferences FROM businesses WHERE id = $1', [id])).rows[0];
      return { biz, r: await buildReport(tx, id, acc.meta_id, acc.details.currency ?? '', b.days) };
    });
    if (!r.total.spend) throw new HttpError(400, 'There are no results for this period yet. Sync first.');
    if (!ai) throw new HttpError(503, 'The AI analyst needs an Anthropic API key on the server (set ANTHROPIC_API_KEY). The findings above work without it.');
    const round = (m: any) => Object.fromEntries(Object.entries(m).filter(([k]) => !['recent', 'prior', 'creative', 'adsetId', 'firstDate', 'lastDate'].includes(k))
      .map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(2) : v]));
    const data = { business: { name: biz.name, industry: biz.industry, objective: biz.ad_preferences?.objective }, currency: r.currency, period: { since: r.since, until: r.until },
      total: round(r.total), previousPeriod: r.previous && round(r.previous), campaigns: r.campaigns.slice(0, 10).map(round), adSets: r.adsets.slice(0, 10).map(round),
      ads: r.ads.slice(0, 15).map((a) => ({ ...round(a), creative: a.creative?.name ?? null })), audienceSegments: r.segments.slice(0, 20),
      findings: r.findings.map((f) => ({ title: f.title, evidence: f.evidence })) };
    const cacheKey = createHash('sha256').update(JSON.stringify({ v: 1, model: AI_MODEL, data })).digest('hex');
    if (!b.fresh) {
      const hit = await tenant(req, async (tx) => (await tx.query(`SELECT result, model FROM ai_requests WHERE cache_key = $1 AND business_id = $2
        AND created_at > now() - interval '1 day' ORDER BY created_at DESC LIMIT 1`, [cacheKey, id])).rows[0]);
      if (hit) return { ...hit.result, cached: true, costUsd: 0, model: hit.model };
    }
    let res: Awaited<ReturnType<AiCall>>;
    try { res = await ai({ system: SYSTEM, content: [{ type: 'text', text: `Results (JSON):\n${JSON.stringify(data)}\n\nAnalyse them.` }], schema: aiSchema }); } catch (e) {
      req.log.error(e);
      throw new HttpError(502, 'The AI service did not respond. Try again shortly.');
    }
    const cost = costUsd(res.model, res.inputTokens, res.outputTokens);
    let out: { summary: string; priorities: unknown[]; creativeIdeas: string[] } | null = null;
    if (!res.refused) { try { const j = JSON.parse(res.text); out = { summary: String(j.summary), priorities: (j.priorities ?? []).slice(0, 5), creativeIdeas: (j.creativeIdeas ?? []).slice(0, 5) }; } catch { /* below */ } }
    await tenant(req, async (tx) => {
      await tx.query(`INSERT INTO ai_requests (org_id, business_id, kind, cache_key, model, input_tokens, output_tokens, cost_usd, result, created_by)
        VALUES ($1,$2,'analytics',$3,$4,$5,$6,$7,$8,$9)`, [req.auth.orgId, id, out ? cacheKey : `failed:${cacheKey}`, res.model, res.inputTokens, res.outputTokens, cost.toFixed(4), out ?? {}, req.auth.userId]);
      await audit(tx, req.auth.orgId!, req.auth.userId, 'ai.analytics', biz.name, { model: res.model, costUsd: Number(cost.toFixed(4)) }, req.ip);
    });
    if (!out) throw new HttpError(502, res.refused ? 'The AI declined this request.' : 'The AI returned no usable analysis. Try again.');
    return { ...out, cached: false, costUsd: Number(cost.toFixed(4)), model: res.model };
  });
}
