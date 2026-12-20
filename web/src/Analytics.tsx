import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type Business, type Me } from './api.ts';
import { Page, useActiveBusiness, useLoad } from './ui.tsx';

// Stage 13: actual Meta results stored by the sync (server/analytics.ts). Findings are rule-based on those numbers;
// the optional AI analyst only explains them. Every change to a live ad still goes through Approvals.

type M = { spend: number; impressions: number; clicks: number; purchases: number | null; leads: number | null; purchaseValue: number | null;
  conversions: number | null; ctr: number | null; cpc: number | null; cpm: number | null; cpa: number | null; roas: number | null };
type Finding = { type: string; severity: 'high' | 'medium' | 'info'; title: string; detail: string; evidence: string; adId?: string;
  action?: { kind: 'status' | 'budget'; objectId: string; status?: string; budgetChangePercent?: number; label: string } };
type Ad = M & { id: string; name: string; adset: string; campaign: string; creative: { type: 'design' | 'video'; id: string; name: string } | null };
type Report = {
  account: { name: string; metaId: string }; currency: string; days: number; since: string; until: string; lastSync: { at: string; since: string; until: string } | null;
  total: M; previous: (M & { since: string; until: string }) | null; daily: (M & { date: string; reach: number | null })[];
  campaigns: (M & { id: string; name: string })[]; adsets: (M & { id: string; name: string; campaign: string })[]; ads: Ad[];
  segments: { age: string; gender: string; spend: number; impressions: number; clicks: number; purchases: number | null; leads: number | null }[]; findings: Finding[];
};
type Ai = { summary: string; priorities: { title: string; detail: string; basis: 'actual' | 'estimate' }[]; creativeIdeas: string[]; cached: boolean; costUsd: number };
type Asset = { id: string; type: string; name: string; linked: boolean };

const STALE_MS = 6 * 3600e3;
const num = (v: number | null, d = 0) => (v == null ? '—' : v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const CHART: Record<string, [string, (d: Report['daily'][number]) => number | null]> = {
  spend: ['Spend', (d) => d.spend], impressions: ['Impressions', (d) => d.impressions], reach: ['Reach', (d) => d.reach],
  clicks: ['Clicks', (d) => d.clicks], conversions: ['Conversions', (d) => d.conversions], ctr: ['CTR %', (d) => d.ctr],
};

export function AnalyticsPage({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const meta = useLoad<{ assets: Asset[] }>(bizId ? `/businesses/${bizId}/meta` : null);
  const accounts = meta.data?.assets.filter((a) => a.type === 'ad_account' && a.linked) ?? [];
  const [account, setAccount] = useState('');
  const [days, setDays] = useState(30);
  const acc = account || accounts[0]?.id || '';
  const rep = useLoad<Report>(bizId && acc ? `/businesses/${bizId}/analytics?account=${acc}&days=${days}` : null);
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const [busy, setBusy] = useState(false);
  const [ai, setAi] = useState<Ai | null>(null);
  const canWrite = me.permissions.includes('business:write');
  const autoSynced = useRef<string | null>(null);

  const sync = async (auto = false) => {
    setBusy(true); setMsg({});
    try {
      const r = await api<{ rows: number; since: string; until: string }>('POST', `/businesses/${bizId}/analytics/sync`, { account: acc, days });
      if (!auto) setMsg({ ok: `Synced ${r.rows} daily rows from Meta (${r.since} to ${r.until}).` });
      await rep.reload();
    } catch (e) { setMsg({ err: (e as Error).message }); }
    setBusy(false);
  };
  // refresh once per visit when the stored results are older than 6 hours
  useEffect(() => {
    const r = rep.data;
    if (!r || !canWrite || autoSynced.current === acc) return;
    autoSynced.current = acc;
    if (!r.lastSync || Date.now() - Date.parse(r.lastSync.at) > STALE_MS) void sync(true);
  }, [rep.data, acc]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!bizId || business.error) return <Page title="Analytics"><div className="card empty">Choose a business in the top bar, or <Link to="/businesses">open one from the list</Link>.</div></Page>;
  if (!business.data || !meta.data) return <div className="muted">Loading…</div>;
  if (!accounts.length) return <Page title="Analytics"><div className="card empty">No ad account is linked to {business.data.name}. Connect Meta and link an ad account on <Link to="/meta">Meta Ads Manager</Link>.</div></Page>;
  const r = rep.data, cur = r?.currency ?? '';
  const money = (v: number | null) => (v == null ? '—' : `${cur} ${num(v, 2)}`);

  const askAi = async (fresh = false) => {
    setBusy(true); setMsg({});
    try { setAi(await api<Ai>('POST', `/businesses/${bizId}/analytics/ai`, { account: acc, days, ...(fresh ? { fresh } : {}) })); } catch (e) { setMsg({ err: (e as Error).message }); }
    setBusy(false);
  };
  const request = async (f: Finding) => {
    const a = f.action!;
    try {
      await api('POST', `/businesses/${bizId}/approvals`, { kind: a.kind, account: acc, objectId: a.objectId, ...(a.status ? { status: a.status } : {}), ...(a.budgetChangePercent != null ? { budgetChangePercent: a.budgetChangePercent } : {}) });
      setMsg({ ok: 'Request created. An admin reviews it on Approvals; nothing changes on Meta before that.' });
    } catch (e) { setMsg({ err: (e as Error).message }); }
  };
  const csv = () => {
    const cols = ['campaign', 'adset', 'name', 'spend', 'impressions', 'clicks', 'ctr', 'cpc', 'cpm', 'conversions', 'cpa', 'purchaseValue', 'roas'] as const;
    const esc = (v: unknown) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const text = [cols.join(','), ...r!.ads.map((a) => cols.map((c) => esc(a[c])).join(','))].join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    Object.assign(document.createElement('a'), { href: url, download: `${business.data!.name}-ads-${r!.since}-${r!.until}.csv` }).click();
    URL.revokeObjectURL(url);
  };

  return (
    <Page title="Analytics" subtitle={`${business.data.name} · actual results reported by Meta. Findings are computed from these numbers; anything predicted is marked as an estimate.`}
      actions={<div className="row no-print">
        <select className="inline-select" aria-label="Ad account" value={acc} onChange={(e) => setAccount(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
        <select className="inline-select" aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 14, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}</select>
        {canWrite && <button className="btn" disabled={busy} onClick={() => sync()}>{busy ? 'Working…' : 'Sync from Meta'}</button>}
        {r && <button className="btn ghost" onClick={() => window.print()}>Client report</button>}
      </div>}>
      {(msg.ok || msg.err) && <div className={msg.err ? 'error' : 'notice'} role="status">{msg.err ?? msg.ok}</div>}
      {rep.error && <div className="error">{rep.error}</div>}
      {!r ? <div className="muted">Loading…</div> : <>
        <div className="print-only"><h2>{business.data.name} — advertising report</h2><p>Actual results reported by Meta. Findings are computed from these numbers; anything predicted is marked as an estimate.</p></div>
        <p className="muted small">{r.account.name} · {r.since} to {r.until} · {r.lastSync ? `last synced ${new Date(r.lastSync.at).toLocaleString()}` : 'not synced yet'}
          {r.previous && ` · compared with ${r.previous.since} to ${r.previous.until}`}</p>
        {!r.total.spend ? <div className="card empty">No spend in this period{r.lastSync ? '' : canWrite ? '. Press “Sync from Meta” to load results.' : '. Results appear once your agency syncs them.'}</div> : <>
          <Kpis r={r} money={money} />
          <DailyChart r={r} money={money} />
          <Findings r={r} canWrite={canWrite} onRequest={request} />
          <div className="card">
            <div className="row wrap"><h3>AI analyst</h3><span className="pill">optional · about US$0.03 a run</span>
              {canWrite && <button className="btn push no-print" disabled={busy} onClick={() => askAi(!!ai)}>{ai ? 'Run again' : 'Explain these results'}</button>}</div>
            {!ai ? <p className="muted small">Summarises the results and findings above for the client and suggests creative ideas. Uses Claude; the rule-based findings work without it.</p> : <>
              <p>{ai.summary}</p>
              <ol>{ai.priorities.map((p, i) => <li key={i}><b>{p.title}</b> <span className={`pill ${p.basis === 'actual' ? 'pill-ok' : 'pill-warn'}`}>{p.basis === 'actual' ? 'actual' : 'estimate'}</span><br /><span className="small">{p.detail}</span></li>)}</ol>
              {ai.creativeIdeas.length > 0 && <><b>Creative ideas</b><ul>{ai.creativeIdeas.map((c, i) => <li key={i}>{c}</li>)}</ul>
                <Link className="no-print" to="/studio/design">Open the Design Studio</Link></>}
              <p className="muted small">{ai.cached ? 'From cache, no cost.' : `Cost US$${ai.costUsd.toFixed(4)}.`}</p></>}
          </div>
          <Table title="Campaigns" rows={r.campaigns} money={money} />
          <Table title="Ad sets" rows={r.adsets.map((a) => ({ ...a, sub: a.campaign }))} money={money} />
          <Table title="Ads and creatives" rows={r.ads.map((a) => ({ ...a, sub: `${a.campaign} › ${a.adset}`, creative: a.creative }))} money={money}
            extra={<button className="btn ghost tiny no-print" onClick={csv}>Export CSV</button>} />
          {r.segments.length > 0 && <Table title={`Audience by age and gender (${r.lastSync?.until ? `last ${r.days} days to ${r.lastSync.until}` : ''})`} money={money}
            rows={r.segments.map((s) => ({ id: `${s.gender}${s.age}`, name: `${s.gender} ${s.age}`, ...derive(s) }))} />}
        </>}
      </>}
    </Page>
  );
}

function derive(s: { spend: number; impressions: number; clicks: number; purchases: number | null; leads: number | null }): M {
  const conversions = s.purchases == null && s.leads == null ? null : (s.purchases ?? 0) + (s.leads ?? 0);
  return { ...s, purchaseValue: null, conversions, ctr: s.impressions ? (s.clicks / s.impressions) * 100 : null, cpc: s.clicks ? s.spend / s.clicks : null,
    cpm: s.impressions ? (s.spend / s.impressions) * 1000 : null, cpa: conversions ? s.spend / conversions : null, roas: null };
}

function Kpis({ r, money }: { r: Report; money: (v: number | null) => string }) {
  const t = r.total, p = r.previous;
  const reach = r.daily.filter((d) => d.reach != null);
  const avgReach = reach.length ? reach.reduce((x, d) => x + d.reach!, 0) / reach.length : null;
  // lowerIsBetter flips the colour of the change, not its sign
  const tiles: [string, string, number | null, number | null, boolean?][] = [
    ['Spend', money(t.spend), t.spend, p?.spend ?? null], ['Impressions', num(t.impressions), t.impressions, p?.impressions ?? null],
    ['Reach (daily average)', num(avgReach), null, null], ['Clicks', num(t.clicks), t.clicks, p?.clicks ?? null],
    ['CTR', t.ctr == null ? '—' : `${num(t.ctr, 2)} %`, t.ctr, p?.ctr ?? null], ['CPC', money(t.cpc), t.cpc, p?.cpc ?? null, true],
    ['CPM', money(t.cpm), t.cpm, p?.cpm ?? null, true], ['Conversions', t.conversions == null ? 'not tracked' : num(t.conversions), t.conversions, p?.conversions ?? null],
    ['Cost per result', money(t.cpa), t.cpa, p?.cpa ?? null, true], ['ROAS', t.roas == null ? '—' : `${num(t.roas, 2)}×`, t.roas, p?.roas ?? null],
  ];
  return (
    <div className="kpis">
      {tiles.map(([label, value, now, before, lower]) => {
        const ch = now != null && before ? (now - before) / before : null;
        return <div className="card stat" key={label}><div className="muted small">{label}</div><div className="stat-value">{value}</div>
          {ch != null && (Math.abs(ch) < 0.005 ? <div className="small muted">same as previous period</div>
            : <div className={`small ${(ch > 0) !== !!lower ? 'ok-text' : 'warn-text'}`}>{ch > 0 ? '▲' : '▼'} {Math.abs(Math.round(ch * 100))} % vs previous period</div>)}</div>;
      })}
    </div>
  );
}

function DailyChart({ r, money }: { r: Report; money: (v: number | null) => string }) {
  const [metric, setMetric] = useState('spend');
  const [table, setTable] = useState(false);
  const [label, get] = CHART[metric];
  const vals = r.daily.map(get), max = Math.max(1, ...vals.map((v) => v ?? 0));
  const W = 960, H = 200, T = 18, bw = W / Math.max(1, r.daily.length);
  const fmt = (v: number | null) => (metric === 'spend' ? money(v) : metric === 'ctr' ? (v == null ? '—' : `${num(v, 2)} %`) : num(v));
  return (
    <div className="card">
      <div className="row wrap"><h3>Daily results</h3>
        <select className="inline-select no-print" aria-label="Metric" value={metric} onChange={(e) => setMetric(e.target.value)}>{Object.entries(CHART).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
        <button className="btn ghost tiny push no-print" onClick={() => setTable(!table)}>{table ? 'Show chart' : 'Show table'}</button></div>
      {table ? <div className="table-wrap"><table className="table"><thead><tr><th>Date</th>{Object.values(CHART).map(([l]) => <th key={l}>{l}</th>)}</tr></thead>
        <tbody>{r.daily.map((d) => <tr key={d.date}><td>{d.date}</td><td>{money(d.spend)}</td><td>{num(d.impressions)}</td><td>{num(d.reach)}</td><td>{num(d.clicks)}</td><td>{num(d.conversions)}</td><td>{num(d.ctr, 2)}</td></tr>)}</tbody></table></div>
        : <svg className="chart" viewBox={`0 0 ${W} ${H + 18}`} role="img" aria-label={`${label} per day, ${r.since} to ${r.until}`}>
          <line x1="0" x2={W} y1={H} y2={H} className="chart-axis" />
          {r.daily.map((d, i) => {
            const v = vals[i] ?? 0, h = (v / max) * (H - T);
            return <g key={d.date}><title>{`${d.date}: ${fmt(vals[i])}`}</title>
              <rect x={i * bw} y="0" width={bw} height={H} fill="transparent" />{/* hover target bigger than the bar */}
              {h > 0 && <rect className="chart-bar" x={i * bw + 1} y={H - h} width={Math.max(1, bw - 2)} height={h} rx={Math.min(4, bw / 4)} />}</g>;
          })}
          <text x="0" y={H + 14} className="chart-label">{r.daily[0]?.date}</text>
          <text x={W} y={H + 14} textAnchor="end" className="chart-label">{r.daily.at(-1)?.date}</text>
          <text x="0" y="11" className="chart-label">max {fmt(max)} a day</text>
        </svg>}
    </div>
  );
}

function Findings({ r, canWrite, onRequest }: { r: Report; canWrite: boolean; onRequest: (f: Finding) => void }) {
  const ad = (id?: string) => r.ads.find((a) => a.id === id);
  return (
    <div className="card">
      <h3>Findings</h3>
      <p className="muted small">Checks on actual results: weak and strong ads, creative fatigue, budget efficiency between ad sets, audience segments and conversion tracking. Ads with under 1 000 impressions are left out.</p>
      {!r.findings.length ? <p className="muted">Nothing stands out yet. More delivery gives clearer signals.</p> : <ul className="findings">
        {r.findings.map((f, i) => {
          const c = ad(f.adId)?.creative;
          return <li key={i} className={`finding finding-${f.severity}`}>
            <div><b>{f.title}</b> <span className="pill">{f.type}</span></div>
            <div className="small">{f.detail}</div><div className="small muted">Actual: {f.evidence}</div>
            <div className="row no-print">
              {c && <Link className="btn ghost tiny" to={`/studio/${c.type}/${c.id}`}>Open creative “{c.name}”</Link>}
              {f.action && canWrite && <button className="btn tiny" onClick={() => onRequest(f)}>{f.action.label}</button>}
            </div>
          </li>;
        })}
      </ul>}
    </div>
  );
}

type TRow = M & { id: string; name: string; sub?: string; creative?: Ad['creative'] };
function Table({ title, rows, money, extra }: { title: string; rows: TRow[]; money: (v: number | null) => string; extra?: React.ReactNode }) {
  if (!rows.length) return null;
  return (
    <div className="card">
      <div className="row wrap"><h3>{title}</h3><div className="push">{extra}</div></div>
      <div className="table-wrap"><table className="table">
        <thead><tr><th>Name</th><th>Spend</th><th>Impr.</th><th>Clicks</th><th>CTR</th><th>CPC</th><th>CPM</th><th>Conv.</th><th>Cost / result</th><th>ROAS</th></tr></thead>
        <tbody>{rows.map((x) => <tr key={x.id}>
          <td>{x.name}{x.sub && <div className="muted small">{x.sub}</div>}
            {x.creative && <div className="small"><Link to={`/studio/${x.creative.type}/${x.creative.id}`}>{x.creative.type === 'design' ? 'Design' : 'Video'}: {x.creative.name}</Link></div>}</td>
          <td>{money(x.spend)}</td><td>{num(x.impressions)}</td><td>{num(x.clicks)}</td><td>{x.ctr == null ? '—' : `${num(x.ctr, 2)} %`}</td>
          <td>{money(x.cpc)}</td><td>{money(x.cpm)}</td><td>{num(x.conversions)}</td><td>{money(x.cpa)}</td><td>{x.roas == null ? '—' : `${num(x.roas, 2)}×`}</td>
        </tr>)}</tbody>
      </table></div>
    </div>
  );
}
