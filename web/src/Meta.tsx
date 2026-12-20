import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, type Business, type Me } from './api.ts';
import { Page, useActiveBusiness, useLoad } from './ui.tsx';

// Stage 11: Meta connection per business and the actual campaign data it can read. Everything comes from Meta; nothing is estimated.
// Stage 12: changes to live campaigns are requested here and run only after approval (server/campaigns.ts).

type Asset = { id: string; type: 'ad_account' | 'page' | 'instagram'; metaId: string; name: string; details: Record<string, any>; linked: boolean; available: boolean };
type Status = {
  configured: boolean; graphVersion: string; scopes: string[]; assets: Asset[];
  connection: null | { metaUserName: string; scopes: string[]; missingScopes: string[]; canManage: boolean; status: 'active' | 'expired' | 'revoked' | 'error'; lastError: string | null;
    lastCheckedAt: string; expiresAt: string | null; connectedVia: 'staff' | 'client'; connectedAt: string };
};
type Metrics = { spend: number | null; reach: number | null; impressions: number | null; clicks: number | null; ctr: number | null; cpc: number | null; cpm: number | null;
  purchases: number | null; leads: number | null; purchaseValue: number | null; roas: number | null } | null;
type Row = { id: string; name: string; status: string; objective: string | null; dailyBudget: number | null; lifetimeBudget: number | null; metrics: Metrics };
type Objects = { account: { name: string; currency: string }; range: string; fetchedAt: string; rows: Row[] };

const RANGES: Record<string, string> = { today: 'Today', yesterday: 'Yesterday', last_7d: 'Last 7 days', last_30d: 'Last 30 days', this_month: 'This month', last_month: 'Last month', maximum: 'Lifetime' };
const TYPES: Record<Asset['type'], string> = { ad_account: 'Ad accounts', page: 'Facebook Pages', instagram: 'Instagram accounts' };
const STATUS: Record<string, [string, string]> = { active: ['Connected · verified by Meta', 'pill-ok'], expired: ['Expired — reconnect', 'pill-warn'], revoked: ['Access removed on Facebook', 'pill-warn'], error: ['Error', 'pill-warn'] };

export function MetaPage({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const st = useLoad<Status>(bizId ? `/businesses/${bizId}/meta` : null);
  const [params, setParams] = useSearchParams();
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const [invite, setInvite] = useState<{ url: string; expiresAt: string } | null>(null);
  const [linked, setLinked] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const canManage = me.permissions.includes('meta:manage');

  if (!bizId || business.error) return <Page title="Meta Ads Manager"><div className="card empty">Choose a business in the top bar, or <Link to="/businesses">open one from the list</Link>.</div></Page>;
  const b = business.data, s = st.data;
  if (!b || !s) return <div className="muted">Loading…</div>;
  const c = s.connection;
  const sel = linked ?? s.assets.filter((a) => a.linked).map((a) => a.id);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true); setMsg({});
    try { await fn(); if (ok) setMsg({ ok }); await st.reload(); } catch (e) { setMsg({ err: (e as Error).message }); }
    setBusy(false);
  };
  const connect = () => run(async () => { location.href = (await api<{ url: string }>('POST', `/businesses/${b.id}/meta/authorize`, { via: 'staff' })).url; });
  const flash = params.get('connected') ? { ok: 'Meta confirmed the connection. Choose which accounts this business uses below.' } : params.get('error') ? { err: params.get('error')! } : null;

  return (
    <Page title="Meta Ads Manager" subtitle={`${b.name} · official Meta Marketing API (${s.graphVersion}). This business's own connection; no other business can use it.`}>
      {(flash || msg.ok || msg.err) && <div className={msg.err || flash?.err ? 'error' : 'notice'} role="status">{msg.err ?? msg.ok ?? flash?.err ?? flash?.ok}
        {flash && <button className="btn ghost tiny" onClick={() => setParams({})}>Dismiss</button>}</div>}

      {!s.configured && <div className="card"><b>Meta is not set up on this server yet.</b>
        <p className="muted small">An administrator needs a Meta developer app and four server settings (META_APP_ID, META_APP_SECRET, PUBLIC_URL, TOKEN_ENCRYPTION_KEY). The steps — creating the app, Facebook Login for Business, the redirect and callback URLs, App Review, business verification and the Marketing API access levels — are in <code>docs/META_SETUP.md</code>. The Meta app itself is free.</p></div>}

      {s.configured && <div className="card meta-conn">
        <div className="row wrap">
          <div><b>Connection</b>{' '}{c ? <span className={`pill ${STATUS[c.status][1]}`}>{STATUS[c.status][0]}</span> : <span className="pill">Not connected</span>}</div>
          {canManage && <div className="row push">
            <button className="btn primary" disabled={busy} onClick={connect}>{c ? 'Reconnect with Facebook' : 'Connect with Facebook'}</button>
            <button className="btn" disabled={busy} onClick={() => run(async () => setInvite(await api('POST', `/businesses/${b.id}/meta/authorize`, { via: 'client' })))}>Invite the client to authorise</button>
            {c?.status === 'active' && <button className="btn" disabled={busy} onClick={() => run(() => api('POST', `/businesses/${b.id}/meta/check`), 'Meta confirmed the connection and the list of accounts was refreshed.')}>Check now</button>}
            {c && <button className="btn ghost danger" disabled={busy} onClick={() => confirm(`Disconnect ${b.name} from Meta? The access token is deleted and access is removed at Meta.`) && run(() => api('DELETE', `/businesses/${b.id}/meta`), 'Disconnected.')}>Disconnect</button>}
          </div>}
        </div>
        {c ? <p className="small">Authorised by <b>{c.metaUserName}</b> ({c.connectedVia === 'client' ? 'the client, through an invite link' : 'a workspace admin'}) on {new Date(c.connectedAt).toLocaleDateString()} · last verified {new Date(c.lastCheckedAt).toLocaleString()}
          {c.expiresAt && <> · access expires {new Date(c.expiresAt).toLocaleDateString()}</>}<br />
          <span className="muted">Permissions granted: {c.scopes.join(', ') || 'none'}{c.missingScopes.length > 0 && <b> · missing {c.missingScopes.join(', ')}</b>}</span>
          {c.lastError && <><br /><span className="error-text">{c.lastError}</span></>}
          {!c.canManage && <><br /><span className="warn-text">Read-only: this connection was made without ads_management, so campaigns cannot be published or changed. Reconnect and allow managing ads.</span></>}</p>
          : <p className="muted small">The owner of the ad accounts signs in with Facebook and chooses what to share. Permissions asked: {s.scopes.join(', ')}. Nothing is published or changed without an approval in this platform.
            If the client owns the ad account, send them an invite link instead of using your own Facebook login.</p>}
        {invite && <div className="invite"><label>Send this link to the client (valid until {new Date(invite.expiresAt).toLocaleString()}, single use)
          <input readOnly value={invite.url} onFocus={(e) => e.currentTarget.select()} /></label>
          <button className="btn tiny" onClick={() => navigator.clipboard.writeText(invite.url).then(() => setMsg({ ok: 'Link copied.' }))}>Copy</button></div>}
      </div>}

      {s.assets.length > 0 && <div className="card">
        <b>Accounts shared with this connection</b>
        <p className="muted small">Only the accounts you tick are used for {b.name}.</p>
        <div className="cols3">{(Object.keys(TYPES) as Asset['type'][]).map((t) => (
          <fieldset key={t} className="plain" disabled={!canManage || busy}><legend>{TYPES[t]}</legend>
            {s.assets.filter((a) => a.type === t).map((a) => (
              <label key={a.id} className="check"><input type="checkbox" checked={sel.includes(a.id)} disabled={!a.available}
                onChange={(e) => setLinked(e.target.checked ? [...sel, a.id] : sel.filter((x) => x !== a.id))} />
                {a.name} <small className="muted">{t === 'ad_account' ? `${a.details.accountId} · ${a.details.currency}${a.details.status !== 1 ? ' · not active' : ''}` : a.metaId}{!a.available && ' · no longer shared'}</small></label>
            ))}
            {!s.assets.some((a) => a.type === t) && <small className="muted">None shared.</small>}
          </fieldset>))}</div>
        {canManage && linked && <button className="btn primary" disabled={busy} onClick={() => run(async () => { await api('PUT', `/businesses/${b.id}/meta/assets`, { linked }); setLinked(null); }, 'Saved.')}>Save selection</button>}
      </div>}

      {c?.status === 'active' && <Campaigns businessId={b.id} accounts={s.assets.filter((a) => a.type === 'ad_account' && a.linked && a.available)} canChange={c.canManage && me.permissions.includes('business:write')} />}
    </Page>
  );
}

// ---------------------------------------------------------------- actual campaign data
const LEVEL_LABEL = { campaign: 'Campaigns', adset: 'Ad sets', ad: 'Ads' } as const;
type Level = keyof typeof LEVEL_LABEL;

function Campaigns({ businessId, accounts, canChange }: { businessId: string; accounts: Asset[]; canChange: boolean }) {
  const [change, setChange] = useState<{ row: Row; kind: 'status' | 'budget' | 'targeting' | 'delete' } | null>(null);
  const [account, setAccount] = useState(accounts[0]?.id ?? '');
  const [range, setRange] = useState('last_7d');
  const [path, setPath] = useState<{ level: Level; parent?: string; name?: string }[]>([{ level: 'campaign' }]);
  const [fresh, setFresh] = useState(0);
  const cur = path[path.length - 1];
  const acc = accounts.find((a) => a.id === account) ?? accounts[0];
  const data = useLoad<Objects>(acc ? `/businesses/${businessId}/meta/objects?${new URLSearchParams({ account: acc.id, level: cur.level, range, ...(cur.parent ? { parent: cur.parent } : {}), ...(fresh ? { fresh: 'true' } : {}) })}` : null);
  if (!accounts.length) return <div className="card empty">Tick at least one ad account above to see its campaigns.</div>;
  const cur$ = data.data?.account.currency ?? '';
  const money = (v: number | null) => (v == null ? '—' : `${v.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${cur$}`);
  const n = (v: number | null, d = 0) => (v == null ? '—' : v.toLocaleString(undefined, { maximumFractionDigits: d }));
  const next: Record<Level, Level | null> = { campaign: 'adset', adset: 'ad', ad: null };

  return (
    <div className="card meta-perf">
      <div className="row wrap">
        <b>Actual performance</b>
        <select aria-label="Ad account" value={acc!.id} onChange={(e) => { setAccount(e.target.value); setPath([{ level: 'campaign' }]); }}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
        <select aria-label="Date range" value={range} onChange={(e) => setRange(e.target.value)}>{Object.entries(RANGES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <button className="btn ghost tiny push" onClick={() => setFresh(fresh + 1)}>Refresh from Meta</button>
      </div>
      <p className="small">{path.map((p, i) => <span key={i}>{i > 0 && ' › '}{i < path.length - 1 ? <button className="btn link" onClick={() => setPath(path.slice(0, i + 1))}>{p.name ?? LEVEL_LABEL[p.level]}</button> : <b>{p.name ? `${p.name} · ${LEVEL_LABEL[p.level]}` : LEVEL_LABEL[p.level]}</b>}</span>)}</p>
      {data.error && <div className="error">{data.error}</div>}
      {!data.data && !data.error && <p className="muted">Loading from Meta…</p>}
      {data.data && (data.data.rows.length === 0 ? <p className="muted">No {LEVEL_LABEL[cur.level].toLowerCase()} in this ad account.</p> : <div className="table-wrap"><table className="table meta-table">
        <thead><tr><th>Name</th><th>Status</th>{cur.level === 'campaign' && <th>Objective</th>}{cur.level !== 'ad' && <th>Budget</th>}<th>Spend</th><th>Reach</th><th>Impressions</th><th>Clicks</th><th>CTR</th><th>CPC</th><th>CPM</th><th>Purchases</th><th>Leads</th><th>ROAS</th>{canChange && cur.level !== 'ad' && <th>Request a change</th>}</tr></thead>
        <tbody>{data.data.rows.map((r) => { const m = r.metrics; return (
          <tr key={r.id}>
            <td>{next[cur.level] ? <button className="btn link" onClick={() => setPath([...path, { level: next[cur.level]!, parent: r.id, name: r.name }])}>{r.name}</button> : r.name}</td>
            <td><small>{r.status?.toLowerCase().replace(/_/g, ' ')}</small></td>
            {cur.level === 'campaign' && <td><small>{r.objective?.replace(/^OUTCOME_/, '').toLowerCase() ?? '—'}</small></td>}
            {cur.level !== 'ad' && <td>{r.dailyBudget != null ? `${money(r.dailyBudget)}/day` : r.lifetimeBudget != null ? `${money(r.lifetimeBudget)} total` : '—'}</td>}
            <td>{money(m?.spend ?? null)}</td><td>{n(m?.reach ?? null)}</td><td>{n(m?.impressions ?? null)}</td><td>{n(m?.clicks ?? null)}</td>
            <td>{m?.ctr == null ? '—' : `${n(m.ctr, 2)} %`}</td><td>{money(m?.cpc ?? null)}</td><td>{money(m?.cpm ?? null)}</td>
            <td>{n(m?.purchases ?? null)}</td><td>{n(m?.leads ?? null)}</td><td>{m?.roas == null ? '—' : `${n(m.roas, 2)}×`}</td>
            {canChange && cur.level !== 'ad' && <td className="meta-actions">
              <button className="btn tiny" onClick={() => setChange({ row: r, kind: 'status' })}>{r.status === 'ACTIVE' ? 'Pause' : 'Start'}</button>
              {r.dailyBudget != null && <button className="btn tiny" onClick={() => setChange({ row: r, kind: 'budget' })}>Budget</button>}
              {cur.level === 'adset' && <button className="btn tiny" onClick={() => setChange({ row: r, kind: 'targeting' })}>Targeting</button>}
              <button className="btn tiny ghost danger" onClick={() => setChange({ row: r, kind: 'delete' })}>Delete</button></td>}
          </tr>); })}</tbody>
      </table></div>)}
      {change && <ChangeForm key={`${change.row.id}${change.kind}`} {...change} businessId={businessId} account={acc!.id} currency={cur$} onDone={() => setChange(null)} />}
      {data.data && <small className="muted">Actual figures reported by Meta for {RANGES[data.data.range].toLowerCase()} · fetched {new Date(data.data.fetchedAt).toLocaleTimeString()} (cached up to 5 minutes). “—” means Meta reported nothing for that metric. Conversions and ROAS appear only when the Meta pixel or Conversions API reports them.</small>}
    </div>
  );
}

/** A change to a live campaign or ad set becomes an approval request; the server reads the current settings from Meta. */
function ChangeForm({ row, kind, businessId, account, currency, onDone }: { row: Row; kind: 'status' | 'budget' | 'targeting' | 'delete'; businessId: string; account: string; currency: string; onDone: () => void }) {
  const [budget, setBudget] = useState(String(row.dailyBudget ?? ''));
  const [t, setT] = useState({ countries: '', ageMin: 18, ageMax: 65, gender: 'all' });
  const [res, setRes] = useState<{ ok?: boolean; err?: string }>({});
  const target = row.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
  const submit = async () => {
    try {
      await api('POST', `/businesses/${businessId}/approvals`, { kind, account, objectId: row.id,
        ...(kind === 'status' ? { status: target } : kind === 'budget' ? { dailyBudget: Number(budget) } : kind === 'targeting' ? { targeting: { ...t, countries: [...new Set(t.countries.toUpperCase().split(/[^A-Z]+/).filter((x) => x.length === 2))] } } : {}) });
      setRes({ ok: true });
    } catch (e) { setRes({ err: (e as Error).message }); }
  };
  if (res.ok) return <div className="notice">Request created. An admin reviews current vs proposed settings on <Link to="/approvals">Approvals</Link>; nothing changes on Meta before that. <button className="btn ghost tiny" onClick={onDone}>Close</button></div>;
  return (
    <div className="meta-change">
      <b>{row.name}:</b>
      {kind === 'status' && <span>{target === 'PAUSED' ? 'Pause delivery' : 'Start delivery'}</span>}
      {kind === 'budget' && <label>New daily budget ({currency})<input type="number" min="0" step="any" value={budget} onChange={(e) => setBudget(e.target.value)} /></label>}
      {kind === 'targeting' && <>
        <label>Countries<input placeholder="ZA, NA" value={t.countries} onChange={(e) => setT({ ...t, countries: e.target.value })} /></label>
        <label>Ages<input type="number" min={18} max={65} value={t.ageMin} onChange={(e) => setT({ ...t, ageMin: Number(e.target.value) })} /></label>
        <label>to<input type="number" min={18} max={65} value={t.ageMax} onChange={(e) => setT({ ...t, ageMax: Number(e.target.value) })} /></label>
        <label>Gender<select value={t.gender} onChange={(e) => setT({ ...t, gender: e.target.value })}><option value="all">All</option><option value="female">Women</option><option value="male">Men</option></select></label></>}
      {kind === 'delete' && <span className="warn-text">Delete permanently (cannot be undone)</span>}
      <button className="btn primary" onClick={submit}>Request approval</button>
      <button className="btn ghost" onClick={onDone}>Cancel</button>
      {res.err && <span className="error-text">{res.err}</span>}
    </div>
  );
}
