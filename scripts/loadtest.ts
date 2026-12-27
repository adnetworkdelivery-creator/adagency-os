// Performance check: seeds one workspace with a realistic analytics history, then loads the busiest read endpoints.
// Run against a local server started with the same DATABASE_URL (never production; it creates a throwaway workspace)
// and OPEN_REGISTRATION=on, unless the database has no accounts yet:
//   node --env-file=.env scripts/loadtest.ts http://127.0.0.1:3000 [concurrency=20] [seconds=10]
import { createPool, withTenant } from '../server/db.ts';

const [base = 'http://127.0.0.1:3000', conc = '20', secs = '10'] = process.argv.slice(2);
const db = createPool(process.env.DATABASE_URL!);
const json = { 'content-type': 'application/json' };
const email = `load${Date.now()}@example.test`;
const reg = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ email, name: 'Load', password: 'load-test-password', workspaceName: 'Load test' }) });
if (!reg.ok) throw new Error(`register: ${reg.status} ${await reg.text()}`);
const cookie = reg.headers.getSetCookie()[0].split(';')[0];
const get = (path: string) => fetch(base + path, { headers: { cookie } });
const orgId = (await (await get('/api/me')).json()).activeWorkspace.id;
const biz = (await (await fetch(`${base}/api/businesses`, { method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ name: 'Load test business' }) })).json()).id;

// 100 ads in 10 ad sets over 180 days (every 7th ad stopped a month ago): ~17 600 ad rows + 180 account rows
const ADS = 100, DAYS = 180;
const acct = await withTenant(db, orgId, async (tx) => {
  const a = (await tx.query(`INSERT INTO meta_assets (org_id, business_id, type, meta_id, name, details, linked) VALUES ($1,$2,'ad_account','act_9','Load ZA','{"currency":"ZAR"}',true) RETURNING id`, [orgId, biz])).rows[0].id;
  await tx.query(`INSERT INTO insight_daily (org_id, business_id, account_id, level, object_id, object_name, campaign_id, campaign_name, adset_id, adset_name, date, spend, impressions, reach, clicks, purchases, purchase_value)
    SELECT $1, $2, 'act_9', 'ad', 'ad' || a, 'Ad ' || a, 'c' || (a % 3), 'Campaign ' || (a % 3), 's' || (a % 10), 'Set ' || (a % 10), current_date - d,
      20 + random() * 80, 1000 + (random() * 4000)::int, 800, (random() * 120)::int, (random() * 3)::int, random() * 3000
    FROM generate_series(1, $3::int) a, generate_series(0, $4::int - 1) d WHERE a % 7 <> 0 OR d > 30`, [orgId, biz, ADS, DAYS]);
  await tx.query(`INSERT INTO insight_daily (org_id, business_id, account_id, level, object_id, object_name, date, spend, impressions, reach, clicks, purchases, purchase_value)
    SELECT $1, $2, 'act_9', 'account', 'act_9', 'Load ZA', date, sum(spend), sum(impressions), 50000, sum(clicks), sum(purchases), sum(purchase_value)
    FROM insight_daily WHERE business_id = $2 AND level = 'ad' GROUP BY date`, [orgId, biz]);
  await tx.query(`INSERT INTO analytics_syncs (org_id, business_id, account_id, since, until, rows, breakdowns) VALUES ($1,$2,'act_9',current_date - 179,current_date,18180,'[]')`, [orgId, biz]);
  return a;
});

async function load(path: string) {
  const times: number[] = []; let errors = 0;
  const end = Date.now() + Number(secs) * 1000;
  await Promise.all(Array.from({ length: Number(conc) }, async () => {
    while (Date.now() < end) {
      const t = performance.now();
      const r = await get(path).catch(() => null);
      if (!r?.ok) errors++; await r?.arrayBuffer();
      times.push(performance.now() - t);
    }
  }));
  times.sort((a, b) => a - b);
  const p = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))].toFixed(0);
  console.log(`${path.replace(biz, ':biz').replace(acct, ':acct').padEnd(62)} ${(times.length / Number(secs)).toFixed(0).padStart(5)} req/s  p50 ${p(0.5).padStart(4)} ms  p95 ${p(0.95).padStart(4)} ms  errors ${errors}`);
}
console.log(`${conc} concurrent clients, ${secs} s per endpoint, ${ADS} ads × ${DAYS} days of insights`);
for (const path of ['/api/health', '/api/me', '/api/businesses', `/api/businesses/${biz}/designs`, `/api/businesses/${biz}/analytics?account=${acct}&days=30`, `/api/businesses/${biz}/analytics?account=${acct}&days=90`]) await load(path);
await db.end();
