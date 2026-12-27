import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type Business, type Me } from './api.ts';
import { Page, useActiveBusiness, useLoad } from './ui.tsx';
import { PLACEMENTS } from '../../shared/platforms.ts';

// Stage 12: campaigns prepared from the studios' creatives, checked against the linked Meta assets, and sent to Meta only
// through an approval the server enforces (server/campaigns.ts). Figures here are settings and estimates, never results.

type Ad = { creative: { type: 'design' | 'video'; id: string } | null; primaryText: string; headline: string; description: string; cta: string };
type Spec = {
  accountId: string | null; pageId: string | null; instagramId: string | null; objective: string; pixelId: string; specialCategory: string;
  dailyBudget: number | null; startTime: string | null; endTime: string | null; countries: string[]; ageMin: number; ageMax: number; gender: 'all' | 'female' | 'male';
  interests: { id: string; name: string }[]; placements: string[]; link: string; activate: boolean; ads: Ad[];
};
type Draft = { id: string; businessId: string; strategyId: string | null; name: string; spec: Spec; status: 'draft' | 'published'; metaCampaignId: string | null; updatedAt: string; approvalStatus?: string | null };
type Full = Draft & { check: { errors: string[]; warnings: string[]; tips: string[] }; currency: string;
  strategy: { audiences: { name: string; description: string; ageMin: number; ageMax: number; gender: string; locations: string; interests: string[] }[]; budgetNote: string; placements: string[] } | null };
export type Creatives = { designs: { id: string; name: string; width: number; height: number; thumbnail: string | null; ready: boolean; stale: boolean }[];
  videos: { id: string; name: string; renderId: string | null; width: number; height: number; duration: number; ready: boolean }[] };
export type MetaAsset = { id: string; type: 'ad_account' | 'page' | 'instagram'; name: string; details: Record<string, any>; linked: boolean; available: boolean };

const OBJECTIVES: Record<string, string> = { awareness: 'Awareness (reach)', traffic: 'Traffic (link clicks)', engagement: 'Engagement', leads: 'Leads (website, needs pixel)', sales: 'Sales (website, needs pixel)', app_promotion: 'App promotion (not supported)' };
const CTAS = ['SHOP_NOW', 'LEARN_MORE', 'SIGN_UP', 'BOOK_NOW', 'CONTACT_US', 'GET_OFFER', 'ORDER_NOW', 'SUBSCRIBE', 'GET_QUOTE', 'APPLY_NOW', 'DOWNLOAD', 'CALL_NOW', 'SEND_MESSAGE', 'WHATSAPP_MESSAGE'];
const META_PLACEMENT_IDS = ['fb_feed', 'ig_feed', 'ig_stories', 'fb_reels', 'ig_reels'];
const SPECIAL: Record<string, string> = { NONE: 'None', HOUSING: 'Housing', EMPLOYMENT: 'Employment', FINANCIAL_PRODUCTS_SERVICES: 'Financial products and services', ISSUES_ELECTIONS_POLITICS: 'Social issues, elections or politics' };
const nice = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
export const local = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 16) : '');
export const NoBusiness = ({ title }: { title: string }) => <Page title={title}><div className="card empty">Choose a business in the top bar, or <Link to="/businesses">open one from the list</Link>.</div></Page>;

// ---------------------------------------------------------------- list
export function CampaignsPage({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const drafts = useLoad<Draft[]>(bizId ? `/businesses/${bizId}/campaigns` : null);
  const strategies = useLoad<{ id: string; instruction: string; createdAt: string }[]>(bizId ? `/businesses/${bizId}/strategies` : null);
  const [strategyId, setStrategyId] = useState('');
  const [err, setErr] = useState('');
  const navigate = useNavigate();
  const canWrite = me.permissions.includes('business:write');
  if (!bizId || business.error) return <NoBusiness title="Campaigns" />;
  const b = business.data;
  if (!b) return <div className="muted">Loading…</div>;
  const create = async () => {
    try { navigate(`/campaigns/${(await api<Draft>('POST', `/businesses/${b.id}/campaigns`, { strategyId: strategyId || null })).id}`); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Page title="Campaigns" subtitle={`${b.name} · prepared here, published to Meta only after approval`}>
      {err && <div className="error">{err}</div>}
      {canWrite && <div className="card row wrap">
        <label>Start from <select value={strategyId} onChange={(e) => setStrategyId(e.target.value)}>
          <option value="">Blank campaign</option>
          {strategies.data?.map((s) => <option key={s.id} value={s.id}>Strategy: {s.instruction.slice(0, 60)} ({new Date(s.createdAt).toLocaleDateString()})</option>)}
        </select></label>
        <button className="btn primary" onClick={create}>New campaign</button>
        <small className="muted">A strategy fills in the objective, audience, placements, copy and its posters and videos.</small>
      </div>}
      {drafts.data?.length === 0 && <div className="card empty">No campaigns yet for {b.name}.</div>}
      {!!drafts.data?.length && <div className="card"><table className="table"><thead><tr><th>Campaign</th><th>Objective</th><th>Daily budget</th><th>Status</th><th>Updated</th></tr></thead>
        <tbody>{drafts.data.map((d) => <tr key={d.id}>
          <td><Link to={`/campaigns/${d.id}`}>{d.name}</Link></td><td>{nice(d.spec.objective)}</td><td>{d.spec.dailyBudget ?? '—'}</td>
          <td><span className={`pill ${d.status === 'published' ? 'pill-ok' : ''}`}>{d.status === 'published' ? `On Meta (${d.metaCampaignId})` : d.approvalStatus ? `Draft · approval ${d.approvalStatus}` : 'Draft'}</span></td>
          <td><small>{new Date(d.updatedAt).toLocaleString()}</small></td></tr>)}</tbody></table></div>}
    </Page>
  );
}

// ---------------------------------------------------------------- editor
export function CampaignEditor({ me }: { me: Me }) {
  const { id } = useParams();
  const loaded = useLoad<Full>(`/campaigns/${id}`);
  if (loaded.error) return <div className="error">{loaded.error} <Link to="/campaigns">Back to campaigns</Link></div>;
  if (!loaded.data) return <div className="muted">Loading campaign…</div>;
  return <EditorInner key={loaded.data.id} me={me} draft={loaded.data} reload={loaded.reload} />;
}

function EditorInner({ me, draft, reload }: { me: Me; draft: Full; reload: () => Promise<void> | void }) {
  const [spec, setSpec] = useState<Spec>(draft.spec);
  const [name, setName] = useState(draft.name);
  const [dirty, setDirty] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const [cpr, setCpr] = useState('');
  const meta = useLoad<{ assets: MetaAsset[]; connection: { canManage: boolean; status: string } | null }>(`/businesses/${draft.businessId}/meta`).data;
  const creatives = useLoad<Creatives>(`/businesses/${draft.businessId}/campaign-creatives`).data;
  const navigate = useNavigate();
  const editable = me.permissions.includes('business:write') && draft.status === 'draft';
  const set = (p: Partial<Spec>) => { setSpec({ ...spec, ...p }); setDirty(true); };
  const setAd = (i: number, p: Partial<Ad>) => set({ ads: spec.ads.map((a, j) => (j === i ? { ...a, ...p } : a)) });
  const linked = (t: MetaAsset['type']) => meta?.assets.filter((a) => a.type === t && a.linked && a.available) ?? [];
  const page = linked('page').find((p) => p.id === spec.pageId);
  const save = async () => {
    try { await api('PUT', `/campaigns/${draft.id}`, { name, spec }); setDirty(false); setMsg({ ok: 'Saved and checked.' }); await reload(); } catch (e) { setMsg({ err: (e as Error).message }); }
  };
  const request = async () => {
    try { await api('POST', `/campaigns/${draft.id}/request-publish`); navigate('/approvals'); } catch (e) { setMsg({ err: (e as Error).message }); }
  };
  const c = draft.check, cur = draft.currency;
  const estimate = Number(cpr) > 0 ? (Number(cpr) * 50) / 7 : null;

  return (
    <Page title={<input className="title-input" aria-label="Campaign name" value={name} disabled={!editable} onChange={(e) => { setName(e.target.value); setDirty(true); }} />}
      subtitle={draft.status === 'published' ? `On Meta as campaign ${draft.metaCampaignId}. Change it from Meta Ads Manager; every change needs approval.` : 'Draft: nothing is sent to Meta until an admin approves it.'}
      actions={<div className="row"><Link className="btn ghost" to="/campaigns">All campaigns</Link>
        {editable && <button className="btn" disabled={!dirty} onClick={save}>{dirty ? 'Save and check' : 'Saved'}</button>}
        {editable && <button className="btn primary" disabled={dirty || c.errors.length > 0} onClick={request} title={c.errors.length ? 'Fix the errors first' : ''}>Request approval to publish</button>}</div>}>
      {(msg.ok || msg.err) && <div className={msg.err ? 'error' : 'notice'} role="status">{msg.err ?? msg.ok}</div>}

      <div className="card camp-check">
        <b>Validation before submission</b>{dirty && <small className="muted"> · save to check your latest changes</small>}
        {c.errors.length === 0 ? <p className="small ok-text">No blocking problems.</p> : <ul className="small">{c.errors.map((e) => <li key={e} className="error-text">{e}</li>)}</ul>}
        {c.warnings.length > 0 && <ul className="small">{c.warnings.map((w) => <li key={w} className="warn-text">{w}</li>)}</ul>}
        {c.tips.length > 0 && <ul className="small muted">{c.tips.map((t) => <li key={t}>Recommendation: {t}</li>)}</ul>}
        {meta?.connection && !meta.connection.canManage && <p className="small">This connection only allows reading. <Link to="/meta">Reconnect in Meta Ads Manager</Link> and allow managing ads to publish.</p>}
      </div>

      <fieldset className="plain" disabled={!editable}>
        <div className="card cols3">
          <label>Ad account<select value={spec.accountId ?? ''} onChange={(e) => set({ accountId: e.target.value || null })}><option value="">Choose…</option>
            {linked('ad_account').map((a) => <option key={a.id} value={a.id}>{a.name} ({a.details.currency})</option>)}</select></label>
          <label>Facebook Page<select value={spec.pageId ?? ''} onChange={(e) => set({ pageId: e.target.value || null })}><option value="">Choose…</option>
            {linked('page').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>Instagram account<select value={spec.instagramId ?? ''} onChange={(e) => set({ instagramId: e.target.value || null })}><option value="">Facebook Page only</option>
            {linked('instagram').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          {meta && !linked('ad_account').length && <small className="muted">No linked ad account. <Link to="/meta">Connect and tick accounts in Meta Ads Manager.</Link></small>}
        </div>

        <div className="card cols3">
          <label>Objective<select value={spec.objective} onChange={(e) => set({ objective: e.target.value })}>{Object.entries(OBJECTIVES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          {['sales', 'leads'].includes(spec.objective) && <label>Meta pixel (dataset) ID<input inputMode="numeric" value={spec.pixelId} onChange={(e) => set({ pixelId: e.target.value.replace(/\D/g, '').slice(0, 20) })} /></label>}
          <label>Special ad category<select value={spec.specialCategory} onChange={(e) => set({ specialCategory: e.target.value })}>{Object.entries(SPECIAL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>Landing page<input type="url" placeholder="https://" value={spec.link} onChange={(e) => set({ link: e.target.value.trim() })} /></label>
        </div>

        <div className="card">
          <b>Budget and schedule</b>
          <div className="cols3">
            <label>Daily budget ({cur})<input type="number" min="0" step="any" value={spec.dailyBudget ?? ''} onChange={(e) => set({ dailyBudget: e.target.value === '' ? null : Number(e.target.value) })} /></label>
            <label>Start<input type="datetime-local" value={local(spec.startTime)} onChange={(e) => set({ startTime: e.target.value ? new Date(e.target.value).toISOString() : null })} /></label>
            <label>End (optional)<input type="datetime-local" value={local(spec.endTime)} onChange={(e) => set({ endTime: e.target.value ? new Date(e.target.value).toISOString() : null })} /></label>
          </div>
          <div className="camp-reco small">
            {draft.strategy?.budgetNote && <p><b>Strategist's note (AI, an estimate):</b> {draft.strategy.budgetNote}</p>}
            <label className="row wrap">Learning-phase estimate: expected cost per result ({cur})
              <input type="number" min="0" step="any" style={{ width: 110 }} value={cpr} onChange={(e) => setCpr(e.target.value)} />
              {estimate != null && <span>→ about <b>{estimate.toFixed(2)} {cur}</b> a day <button type="button" className="btn tiny" onClick={() => set({ dailyBudget: Math.ceil(estimate) })}>Use</button></span>}</label>
            <small className="muted">Meta's guidance: an ad set needs about 50 optimisation events a week to leave the learning phase (50 × cost per result ÷ 7). Your cost per result is an assumption until Meta reports actual results.</small>
          </div>
          <label className="check"><input type="checkbox" checked={spec.activate} onChange={(e) => set({ activate: e.target.checked })} /> Start delivery as soon as it is published (otherwise it is created paused)</label>
        </div>

        <Audience spec={spec} set={set} businessId={draft.businessId} suggestions={draft.strategy?.audiences ?? []} />

        <div className="card">
          <b>Placements</b>
          <label className="check"><input type="checkbox" checked={!spec.placements.length} onChange={(e) => set({ placements: e.target.checked ? [] : ['fb_feed', 'ig_feed'] })} /> Advantage+ placements (Meta chooses across Facebook, Instagram, Messenger and Audience Network)</label>
          {spec.placements.length > 0 && <div className="row wrap">{META_PLACEMENT_IDS.map((p) => <label key={p} className="check"><input type="checkbox" checked={spec.placements.includes(p)}
            onChange={(e) => set({ placements: e.target.checked ? [...spec.placements, p] : spec.placements.filter((x) => x !== p) })} />{PLACEMENTS.find((x) => x.id === p)?.label}</label>)}</div>}
          {draft.strategy?.placements?.length ? <small className="muted">Strategist recommended: {draft.strategy.placements.map((p) => PLACEMENTS.find((x) => x.id === p)?.label ?? p).join(', ')}.</small> : null}
        </div>

        <div className="card">
          <div className="row"><b>Ads</b>{editable && spec.ads.length < 6 && <button type="button" className="btn tiny push" onClick={() => set({ ads: [...spec.ads, { ...(spec.ads.at(-1) ?? { primaryText: '', headline: '', description: '', cta: 'LEARN_MORE' }), creative: null }] })}>+ Add ad</button>}</div>
          {spec.ads.map((ad, i) => <AdEditor key={i} i={i} ad={ad} setAd={setAd} creatives={creatives} draftId={draft.id} pageName={page?.name ?? 'Your Page'} link={spec.link}
            remove={spec.ads.length > 1 ? () => set({ ads: spec.ads.filter((_, j) => j !== i) }) : undefined} />)}
        </div>
      </fieldset>
      {editable && <button className="btn ghost danger" onClick={() => confirm('Delete this draft? Nothing on Meta is affected.') && api('DELETE', `/campaigns/${draft.id}`).then(() => navigate('/campaigns'))}>Delete draft</button>}
    </Page>
  );
}

function Audience({ spec, set, businessId, suggestions }: { spec: Spec; set: (p: Partial<Spec>) => void; businessId: string; suggestions: NonNullable<Full['strategy']>['audiences'] }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: string; name: string; audienceLower: number | null; audienceUpper: number | null }[] | null>(null);
  const [err, setErr] = useState('');
  const [countries, setCountries] = useState(spec.countries.join(', '));
  useEffect(() => setCountries(spec.countries.join(', ')), [spec.countries.join()]);
  const search = async (term = q) => {
    setErr(''); setQ(term);
    try { setFound(await api('GET', `/businesses/${businessId}/meta/interests?q=${encodeURIComponent(term)}`)); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="card">
      <b>Audience</b>
      <div className="cols3">
        <label>Countries (2-letter codes)<input placeholder="ZA, NA" value={countries} onChange={(e) => setCountries(e.target.value)}
          onBlur={() => set({ countries: [...new Set(countries.toUpperCase().split(/[^A-Z]+/).filter((x) => x.length === 2))] })} /></label>
        <div className="row"><label>Age from<input type="number" min={18} max={65} value={spec.ageMin} onChange={(e) => set({ ageMin: Math.min(65, Math.max(18, Number(e.target.value) || 18)) })} /></label>
          <label>to<input type="number" min={18} max={65} value={spec.ageMax} onChange={(e) => set({ ageMax: Math.min(65, Math.max(18, Number(e.target.value) || 65)) })} /></label></div>
        <label>Gender<select value={spec.gender} onChange={(e) => set({ gender: e.target.value as Spec['gender'] })}><option value="all">All</option><option value="female">Women</option><option value="male">Men</option></select></label>
      </div>
      <div className="row wrap">{spec.interests.map((x) => <span key={x.id} className="pill">{x.name} <button type="button" className="btn link" aria-label={`Remove ${x.name}`} onClick={() => set({ interests: spec.interests.filter((y) => y.id !== x.id) })}>×</button></span>)}</div>
      <div className="row wrap"><input placeholder="Find a Meta interest" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } }} />
        <button type="button" className="btn" disabled={q.trim().length < 2} onClick={() => search()}>Search Meta</button></div>
      {err && <div className="error">{err}</div>}
      {found && <div className="row wrap">{found.length === 0 ? <small className="muted">Meta has no matching interest.</small> : found.map((x) => <button type="button" key={x.id} className="btn tiny"
        disabled={spec.interests.some((y) => y.id === x.id)} onClick={() => set({ interests: [...spec.interests, { id: x.id, name: x.name }] })}>+ {x.name}{x.audienceLower != null && <small className="muted"> · {x.audienceLower.toLocaleString()}–{x.audienceUpper?.toLocaleString()}</small>}</button>)}</div>}
      {suggestions.length > 0 && <div className="camp-reco small"><b>Audience recommendations (AI strategist, not yet tested):</b>
        {suggestions.map((a) => <div key={a.name}><b>{a.name}</b>: {a.description} · {a.ageMin}–{a.ageMax}, {a.gender}{a.locations ? ` · ${a.locations}` : ''}
          {' '}<button type="button" className="btn tiny" onClick={() => set({ ageMin: a.ageMin, ageMax: a.ageMax, gender: a.gender as Spec['gender'] })}>Use ages and gender</button>
          {a.interests.length > 0 && <> · interests: {a.interests.map((t) => <button type="button" key={t} className="btn link" onClick={() => search(t)}>{t}</button>)}</>}</div>)}
        <small className="muted">Interests are looked up in Meta's own list so only real targeting options are used.</small></div>}
    </div>
  );
}

function AdEditor({ i, ad, setAd, creatives, remove, draftId, pageName, link }: { i: number; ad: Ad; setAd: (i: number, p: Partial<Ad>) => void; creatives: Creatives | undefined; remove?: () => void; draftId: string; pageName: string; link: string }) {
  const host = (() => { try { return new URL(link).hostname.toUpperCase(); } catch { return ''; } })();
  const d = ad.creative?.type === 'design' ? creatives?.designs.find((x) => x.id === ad.creative!.id) : undefined;
  const v = ad.creative?.type === 'video' ? creatives?.videos.find((x) => x.id === ad.creative!.id) : undefined;
  return (
    <div className="camp-ad">
      <div className="camp-ad-form">
        <div className="row"><b>Ad {i + 1}</b>{remove && <button type="button" className="btn ghost tiny push" onClick={remove}>Remove</button>}</div>
        <label>Creative<select value={ad.creative ? `${ad.creative.type}:${ad.creative.id}` : ''} onChange={(e) => { const [type, id] = e.target.value.split(':'); setAd(i, { creative: id ? { type: type as 'design' | 'video', id } : null }); }}>
          <option value="">Choose…</option>
          <optgroup label="Designs">{creatives?.designs.map((x) => <option key={x.id} value={`design:${x.id}`}>{x.name} · {x.width}×{x.height}{x.ready ? '' : ' (not saved for ads)'}</option>)}</optgroup>
          <optgroup label="Videos">{creatives?.videos.map((x) => <option key={x.id} value={`video:${x.id}`}>{x.name}{x.ready ? ` · ${x.width}×${x.height} · ${Math.round(x.duration)} s` : ' (not rendered)'}</option>)}</optgroup>
        </select></label>
        {d && (!d.ready || d.stale) && <small className="warn-text">{d.ready ? 'Edited since it was saved for ads.' : 'Not saved for ads yet.'} <Link to={`/studio/design/${d.id}?ads=1&back=/campaigns/${draftId}`}>Open it and click “Save for ads”</Link></small>}
        {v && !v.ready && <small className="warn-text">No finished render. <Link to={`/studio/video/${v.id}`}>Render it in the Video Studio</Link></small>}
        <label>Primary text <small className="muted">{ad.primaryText.length}/125 shown before “See more”</small><textarea rows={3} maxLength={2200} value={ad.primaryText} onChange={(e) => setAd(i, { primaryText: e.target.value })} /></label>
        <label>Headline <small className="muted">{ad.headline.length}/40</small><input maxLength={255} value={ad.headline} onChange={(e) => setAd(i, { headline: e.target.value })} /></label>
        <label>Description <small className="muted">{ad.description.length}/30</small><input maxLength={255} value={ad.description} onChange={(e) => setAd(i, { description: e.target.value })} /></label>
        <label>Button<select value={ad.cta} onChange={(e) => setAd(i, { cta: e.target.value })}>{CTAS.map((x) => <option key={x} value={x}>{nice(x)}</option>)}</select></label>
      </div>
      <figure className="camp-preview" aria-label={`Preview of ad ${i + 1}`}>
        <div className="camp-preview-head"><b>{pageName}</b><small>Sponsored</small></div>
        <p className="camp-preview-text">{ad.primaryText.length > 125 ? <>{ad.primaryText.slice(0, 125)}… <span className="muted">See more</span></> : ad.primaryText}</p>
        {d?.ready ? <img src={`/api/designs/${d.id}/ad-image`} alt={d.name} /> : d?.thumbnail ? <img src={d.thumbnail} alt={d.name} /> : v?.renderId ? <video src={`/api/renders/${v.renderId}/file`} muted controls preload="metadata" /> : <div className="camp-preview-empty">No creative</div>}
        <div className="camp-preview-foot"><div><small className="muted">{host}</small>
          <b>{ad.headline}</b><small>{ad.description}</small></div><span className="btn tiny">{nice(ad.cta)}</span></div>
        <figcaption className="muted small">Approximate feed preview. Meta's final look differs by placement and device.</figcaption>
      </figure>
    </div>
  );
}

// ---------------------------------------------------------------- approvals
type Approval = { id: string; kind: string; status: string; draftId: string | null; payloadHash: string; requestedAt: string; requestedBy: string | null; decidedAt: string | null; decidedBy: string | null;
  note: string | null; error: string | null; result: any; executedAt: string | null; runAt: string | null;
  summary: { business: string; account: string; campaign: string; action: string; changes: { label: string; from?: string; to: string }[]; budgetImpact: string; risks: string[] } };
export const A_STATUS: Record<string, string> = { pending: 'Waiting for approval', approved: 'Approved · sending to Meta', executing: 'Sending to Meta', done: 'Done on Meta', failed: 'Failed', rejected: 'Rejected', cancelled: 'Cancelled' };

export function ApprovalsPage({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const list = useLoad<Approval[]>(bizId ? `/businesses/${bizId}/approvals` : null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const canApprove = me.permissions.includes('campaigns:approve'), canWrite = me.permissions.includes('business:write');
  const busy = list.data?.some((a) => a.status === 'executing' || (a.status === 'approved' && (!a.runAt || new Date(a.runAt) <= new Date())));
  useEffect(() => { if (!busy) return; const t = setInterval(list.reload, 3000); return () => clearInterval(t); }, [busy]);
  if (!bizId) return <NoBusiness title="Approvals" />;
  const act = async (fn: () => Promise<unknown>) => { setErr(''); try { await fn(); } catch (e) { setErr((e as Error).message); } await list.reload(); };
  const decide = (a: Approval, decision: 'approve' | 'reject') => act(() => api('POST', `/approvals/${a.id}/decide`, { decision, payloadHash: a.payloadHash, note: notes[a.id] ?? '' }));
  const withdraw = (a: Approval) => canWrite && <button className="btn ghost" onClick={() => act(() => api('POST', `/approvals/${a.id}/cancel`))}>Withdraw</button>;
  return (
    <Page title="Approvals" subtitle="Every post, campaign, budget, targeting, pause or delete action waits here. The server sends only the exact change an admin approves.">
      {err && <div className="error">{err}</div>}
      {!canApprove && <div className="notice">You can request changes; a workspace admin or owner approves them.</div>}
      {list.data?.length === 0 && <div className="card empty">No requests yet. Prepare a post in the <Link to="/calendar">Calendar</Link>, a campaign in <Link to="/campaigns">Campaigns</Link> or from a live campaign in <Link to="/meta">Meta Ads Manager</Link>.</div>}
      {list.data?.map((a) => (
        <div key={a.id} className={`card approval approval-${a.status}`}>
          <div className="row wrap"><b>{a.summary.action}</b><span className={`pill ${a.status === 'done' ? 'pill-ok' : a.status === 'failed' || a.status === 'pending' ? 'pill-warn' : ''}`}>{a.kind === 'post' && a.status === 'approved' && a.runAt ? 'Approved · scheduled' : A_STATUS[a.status]}</span>
            <small className="muted push">Requested by {a.requestedBy ?? 'someone'} · {new Date(a.requestedAt).toLocaleString()}</small></div>
          <dl className="approval-head small"><dt>Business</dt><dd>{a.summary.business}</dd><dt>{a.kind === 'post' ? 'Account' : 'Ad account'}</dt><dd>{a.summary.account}</dd><dt>{a.kind === 'post' ? 'Design' : 'Campaign'}</dt><dd>{a.summary.campaign}{a.draftId && <> · <Link to={`/campaigns/${a.draftId}`}>open draft</Link></>}</dd>
            {a.kind === 'post' && <><dt>Goes out</dt><dd><b>{a.runAt ? new Date(a.runAt).toLocaleString() : 'As soon as it is approved'}</b></dd></>}</dl>
          {a.kind === 'post' && <img className="approval-img" src={`/api/approvals/${a.id}/image`} alt={`Picture of ${a.summary.campaign}`} />}
          <table className="table small approval-table"><thead><tr><th>Setting</th>{a.summary.changes.some((c) => c.from != null) && <th>Current (from Meta)</th>}<th>Proposed</th></tr></thead>
            <tbody>{a.summary.changes.map((c) => <tr key={c.label}><td>{c.label}</td>{a.summary.changes.some((x) => x.from != null) && <td>{c.from ?? '—'}</td>}<td>{c.to}</td></tr>)}</tbody></table>
          <p className="small"><b>Budget impact:</b> {a.summary.budgetImpact}</p>
          {a.summary.risks.length > 0 && <div className="small"><b>Risks</b><ul>{a.summary.risks.map((r) => <li key={r}>{r}</li>)}</ul></div>}
          {a.status === 'pending' && <div className="row wrap">
            {canApprove && <><input placeholder="Note (optional)" value={notes[a.id] ?? ''} onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })} />
              <button className="btn primary" onClick={() => confirm(`${a.runAt ? `Approve? It goes out on ${new Date(a.runAt).toLocaleString()}.` : 'Approve and send to Meta now?'}\n\n${a.summary.action}\n${a.summary.budgetImpact}`) && decide(a, 'approve')}>{a.runAt ? 'Approve and schedule' : 'Approve and send to Meta'}</button>
              <button className="btn ghost danger" onClick={() => decide(a, 'reject')}>Reject</button></>}
            {withdraw(a)}
          </div>}
          {a.kind === 'post' && a.status === 'approved' && a.runAt && <div className="row">{withdraw(a)}</div>}
          {a.decidedAt && <small className="muted">{a.status === 'rejected' ? 'Rejected' : 'Approved'} by {a.decidedBy ?? 'someone'} · {new Date(a.decidedAt).toLocaleString()}{a.note && ` · “${a.note}”`}</small>}
          {a.status === 'cancelled' && a.note && <small className="muted"> · {a.note}</small>}
          {a.status === 'done' && <p className="small ok-text">Meta confirmed{a.result?.campaignId ? `: campaign ${a.result.campaignId}, ad set ${a.result.adsetId}, ${a.result.ads?.length ?? 0} ad(s)${a.result.activated ? ', delivery started' : ', paused'}` : ''} · {new Date(a.executedAt!).toLocaleString()}{a.result?.link && <> · <a href={a.result.link} target="_blank" rel="noreferrer">See the post</a></>}</p>}
          {a.status === 'failed' && <p className="small error-text">{a.error}</p>}
          <small className="muted mono">Approval fingerprint {a.payloadHash.slice(0, 16)}…</small>
        </div>
      ))}
    </Page>
  );
}
