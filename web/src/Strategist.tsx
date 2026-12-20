import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, type Business, type Concept, type Me, type Product } from './api.ts';
import { Page, useActiveBusiness, useLoad } from './ui.tsx';
import type { Media } from './Media.tsx';
import { buildConcept } from './design/layouts.ts';
import { DesignPreview } from './design/render.tsx';
import { PLACEMENTS } from '../../shared/platforms.ts';
import { AUTO_STYLES, rankMusic } from '../../shared/timeline.ts';

// Stage 10: the AI strategist (a team of roles planning from saved business data) and the central agent
// that turns one instruction into a strategy plus posters and a video, using the existing engines.

type Plan = {
  summary: string;
  research: { positioning: string; customerNeeds: string[]; differentiators: string[]; risks: string[] };
  objective: string; objectiveReason: string;
  audiences: { name: string; description: string; ageMin: number; ageMax: number; gender: string; locations: string; interests: string[]; reason: string }[];
  angles: { name: string; message: string }[];
  copy: { primaryTexts: string[]; headlines: string[]; descriptions: string[]; ctas: string[] };
  posters: Concept[];
  video: { recommended: boolean; style: keyof typeof AUTO_STYLES; hook: string; reason: string };
  placements: string[]; budgetNote: string; testPlan: string; kpis: { metric: string; why: string }[]; assumptions: string[];
};
export type Strategy = { id: string; businessId: string; productId: string | null; productName: string | null; instruction: string; plan: Plan;
  outputs: { designIds: string[]; productionIds: string[] }; model: string; costUsd: number; createdAt: string };
type Context = { products: number; recent: { type: string; name: string }[]; media: Record<string, number>; strategies: number; gaps: string[] };
type Integrations = { ai: { configured: boolean } };

const OBJECTIVES: Record<string, string> = { awareness: 'Awareness', traffic: 'Traffic', engagement: 'Engagement', leads: 'Leads', app_promotion: 'App promotion', sales: 'Sales' };
const POSTER = { width: 1080, height: 1350 }; // 4:5 feed; "Adapt to platforms" in the editor makes the other sizes
const nice = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());

function useBusiness(me: Me) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  return { bizId, business: useLoad<Business>(bizId ? `/businesses/${bizId}` : null) };
}
const NoBusiness = ({ title }: { title: string }) => <Page title={title}><div className="card empty">Choose a business in the top bar, or <Link to="/businesses">open one from the list</Link>.</div></Page>;

/** What the AI team already knows, and what is missing; filled in once on the business page, reused everywhere. */
function ContextCard({ business }: { business: Business }) {
  const c = useLoad<Context>(`/businesses/${business.id}/context`).data;
  if (!c) return null;
  const clips = (c.media.clip ?? 0) + (c.media.product_demo ?? 0) + (c.media.testimonial ?? 0);
  return (
    <div className="card context-card">
      <b>What the AI knows about {business.name}</b>
      <p className="muted small">Brand, products and prices, preferences, {c.products} active product{c.products === 1 ? '' : 's'}, {clips} ready video clip{clips === 1 ? '' : 's'},
        {' '}{c.recent.length} recent creative{c.recent.length === 1 ? '' : 's'} and {c.strategies} earlier strateg{c.strategies === 1 ? 'y' : 'ies'}. You never need to repeat this.</p>
      {c.gaps.length > 0 && <p className="small">Missing, so the AI will state assumptions: {c.gaps.join(', ')}. <Link to={`/businesses/${business.id}`}>Fill in the business profile</Link></p>}
    </div>
  );
}

// ---------------------------------------------------------------- central agent
type Step = { label: string; state: 'todo' | 'run' | 'done' | 'skip' | 'fail' | 'later'; note?: ReactNode };

export function AgentPage({ me }: { me: Me }) {
  const { bizId, business } = useBusiness(me);
  const products = useLoad<Product[]>(bizId ? `/businesses/${bizId}/products` : null).data?.filter((p) => p.active) ?? [];
  const media = useLoad<Media[]>(bizId ? `/businesses/${bizId}/media` : null).data ?? [];
  const integ = useLoad<Integrations>('/integrations').data;
  const [f, setF] = useState({ productId: '', instruction: '', objective: '', posters: true, video: true });
  const [steps, setSteps] = useState<Step[]>([]);
  const [result, setResult] = useState<Strategy | null>(null);
  const [busy, setBusy] = useState(false);
  const canWrite = me.permissions.includes('business:write');

  if (!bizId || business.error) return <NoBusiness title="AI Agent" />;
  const b = business.data;
  if (!b) return <div className="muted">Loading…</div>;
  const product = products.find((p) => p.id === f.productId) ?? null;
  const clips = media.filter((m) => m.kind === 'video' && m.status === 'ready');
  const music = media.filter((m) => m.kind === 'audio' && m.status === 'ready' && m.purpose === 'music');

  const run = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setResult(null);
    const s: Step[] = [
      { label: `Business: ${b.name}`, state: 'done' },
      { label: product ? `Product: ${product.name}${product.price ? ` · ${product.price} ${b.currency}` : ''}` : 'Product: none (whole business)', state: 'done' },
      { label: 'Strategy, audiences, copy and placements (AI strategist)', state: 'run' },
      { label: 'Posters (design engine)', state: f.posters ? 'todo' : 'skip' },
      { label: 'Video ad (video engine)', state: f.video ? 'todo' : 'skip' },
      { label: 'Prepare the Meta campaign', state: 'todo' },
      { label: 'Your approval', state: 'todo' },
      { label: 'Monitor actual performance and optimise', state: 'later', note: 'Stage 13: from real Meta data only' },
    ];
    const show = (i: number, patch: Partial<Step>) => { s[i] = { ...s[i], ...patch }; setSteps([...s]); };
    show(2, {});
    try {
      const st = await api<Strategy>('POST', `/businesses/${b.id}/strategies`, { productId: product?.id ?? null, instruction: f.instruction, objective: f.objective });
      show(2, { state: 'done', note: `${OBJECTIVES[st.plan.objective]} objective · AI cost $${st.costUsd.toFixed(3)}` });
      setResult(st);
      const designIds: string[] = [], productionIds: string[] = [];
      if (f.posters) {
        show(3, { state: 'run' });
        if (!st.plan.posters.length) show(3, { state: 'skip', note: 'The strategist proposed no poster concepts' });
        else {
          for (const c of st.plan.posters) {
            const doc = buildConcept({ ...POSTER, business: b, product, concept: c, productAssetId: product?.imageAssetId ?? null });
            designIds.push((await api<{ id: string }>('POST', `/businesses/${b.id}/designs`, { name: `${product?.name ?? b.name} · ${c.name}`.slice(0, 120), ...POSTER, document: doc, productId: product?.id ?? null })).id);
          }
          show(3, { state: 'done', note: `${designIds.length} editable poster${designIds.length === 1 ? '' : 's'} saved in the Design Studio` });
        }
      }
      if (f.video) {
        if (!clips.length) show(4, { state: 'skip', note: <>No ready video clips. <Link to="/assets">Upload footage</Link> and run the agent again.</> });
        else {
          show(4, { state: 'run' });
          const style = st.plan.video.style;
          const p = await api<{ id: string }>('POST', `/businesses/${b.id}/productions`, {
            name: `${product?.name ?? b.name} · agent`.slice(0, 80), instruction: [st.plan.video.hook && `Hook: ${st.plan.video.hook}`, st.plan.angles[0]?.message, f.instruction].filter(Boolean).join('. ').slice(0, 600),
            duration: 15, format: 'story', mediaIds: clips.slice(0, 10).map((m) => m.id), musicId: rankMusic(music, style, 15)[0]?.id ?? null,
            productId: product?.id ?? null, styles: [style], useAi: true,
          });
          productionIds.push(p.id);
          show(4, { state: 'done', note: <>{AUTO_STYLES[style]} edit queued · <Link to="/studio/video">follow it in the Video Studio</Link></> });
        }
      }
      if (designIds.length || productionIds.length) await api('POST', `/strategies/${st.id}/outputs`, { designIds, productionIds });
      const conn = (await api<{ connection: { status: string } | null }>('GET', `/businesses/${b.id}/meta`)).connection;
      if (conn?.status !== 'active') {
        show(5, { state: 'skip', note: <>No active Meta connection. <Link to="/meta">Connect Meta</Link>, then create the campaign from this strategy in <Link to="/campaigns">Campaigns</Link>.</> });
        show(6, { state: 'skip' });
      } else {
        show(5, { state: 'run' });
        const d = await api<{ id: string }>('POST', `/businesses/${b.id}/campaigns`, { strategyId: st.id });
        show(5, { state: 'done', note: <>Draft with the strategy's audience, copy, placements and creatives · <Link to={`/campaigns/${d.id}`}>review it</Link> (set the budget, countries and landing page; save the posters for ads)</> });
        show(6, { state: 'later', note: <>When the draft passes validation, request approval. An admin approves it on <Link to="/approvals">Approvals</Link>; only that exact campaign is sent to Meta, created paused unless you chose otherwise.</> });
      }
    } catch (err) {
      const i = s.findIndex((x) => x.state === 'run');
      show(i < 0 ? 2 : i, { state: 'fail', note: (err as Error).message });
      for (let j = (i < 0 ? 2 : i) + 1; j < 7; j++) if (s[j].state === 'todo') show(j, { state: 'skip' });
    }
    setBusy(false);
  };

  return (
    <Page title="AI Agent" subtitle={`${b.name} · one instruction in: strategy, copy, audiences, posters and a video out — everything stays editable.`}>
      <ContextCard business={b} />
      {integ && !integ.ai.configured && <div className="card"><b>The AI agent needs an AI model on the server.</b>
        <p className="muted small">Set OLLAMA_URL (free, local) or ANTHROPIC_API_KEY (pay per use, about $0.10–0.30 per strategy). Without it you can still make posters with free quick variations in the <Link to="/studio/design">Design Studio</Link> and videos with the built-in editing rules in the <Link to="/studio/video">Video Studio</Link>.</p></div>}
      {canWrite ? (
        <form className="card agent-form" onSubmit={run}>
          <label>Instruction<textarea required maxLength={1000} rows={3} value={f.instruction} onChange={(e) => setF({ ...f, instruction: e.target.value })}
            placeholder="e.g. Create a new advertising campaign for this product for the holiday season" /></label>
          <div className="row wrap">
            <label>Product<select value={f.productId} onChange={(e) => setF({ ...f, productId: e.target.value })}><option value="">Whole business</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            <label>Objective<select value={f.objective} onChange={(e) => setF({ ...f, objective: e.target.value })}>
              <option value="">{b.adPreferences.objective ? `Business default (${OBJECTIVES[b.adPreferences.objective]})` : 'Let the AI recommend'}</option>
              {Object.entries(OBJECTIVES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label className="inline"><input type="checkbox" checked={f.posters} onChange={(e) => setF({ ...f, posters: e.target.checked })} /> Create posters</label>
            <label className="inline" title={clips.length ? '' : 'Upload video clips in the Media Library first'}><input type="checkbox" checked={f.video} onChange={(e) => setF({ ...f, video: e.target.checked })} /> Produce a video ({clips.length} clip{clips.length === 1 ? '' : 's'})</label>
            <button className="btn primary push" disabled={busy || !integ?.ai.configured}>{busy ? 'Working…' : '✦ Run the agent'}</button>
          </div>
        </form>
      ) : <div className="card muted">Your role can view strategies but not run the agent.</div>}
      {steps.length > 0 && <ol className="card agent-steps">{steps.map((s, i) => (
        <li key={i} className={`step-${s.state}`}><span className="step-mark">{({ todo: '○', run: '◌', done: '✓', skip: '–', fail: '✕', later: '⏸' })[s.state]}</span>
          {s.label}{s.state === 'run' && <span className="spinner" />}{s.note && <small className="muted"> · {s.note}</small>}</li>))}</ol>}
      {result && <StrategyView s={result} business={b} />}
    </Page>
  );
}

// ---------------------------------------------------------------- strategist library
export function StrategistPage({ me }: { me: Me }) {
  const { bizId, business } = useBusiness(me);
  const list = useLoad<Strategy[]>(bizId ? `/businesses/${bizId}/strategies` : null);
  const [open, setOpen] = useState<string | null>(null);
  if (!bizId || business.error) return <NoBusiness title="AI Strategist" />;
  const b = business.data;
  if (!b) return <div className="muted">Loading…</div>;
  const canWrite = me.permissions.includes('business:write');
  const sel = list.data?.find((s) => s.id === open) ?? list.data?.[0];
  return (
    <Page title="AI Strategist" subtitle={`${b.name} · strategies from your marketing team: researcher, audience strategist, copywriter, creative director and campaign strategist.`}
      actions={canWrite && <Link className="btn primary" to="/agent">✦ New strategy with the agent</Link>}>
      <ContextCard business={b} />
      {list.data?.length === 0 && <div className="card empty">No strategies yet for {b.name}. {canWrite && <>Open the <Link to="/agent">AI Agent</Link> and give it one instruction.</>}</div>}
      {sel && <div className="strategist">
        <div className="card strategy-list">{list.data!.map((s) => (
          <button key={s.id} className={`strategy-item ${s.id === sel.id ? 'active' : ''}`} onClick={() => setOpen(s.id)}>
            <b>{s.instruction}</b><small className="muted">{s.productName ?? 'Whole business'} · {OBJECTIVES[s.plan.objective]} · {new Date(s.createdAt).toLocaleDateString()}</small>
          </button>))}</div>
        <div>
          <StrategyView s={sel} business={b} />
          {canWrite && <button className="btn ghost danger tiny" onClick={async () => { if (confirm('Delete this strategy? Its posters and videos stay.')) { await api('DELETE', `/strategies/${sel.id}`); setOpen(null); list.reload(); } }}>Delete strategy</button>}
        </div>
      </div>}
    </Page>
  );
}

// ---------------------------------------------------------------- one strategy, by team role
const Role = ({ who, children }: { who: string; children: ReactNode }) => <section className="card team-role"><h3>{who}</h3>{children}</section>;
const Bullets = ({ items }: { items: string[] }) => (items.length ? <ul>{items.map((t, i) => <li key={i}>{t}</li>)}</ul> : <p className="muted small">None.</p>);

export function StrategyView({ s, business }: { s: Strategy; business: Business }) {
  const p = s.plan;
  const products = useLoad<Product[]>(`/businesses/${business.id}/products`).data;
  const product = products?.find((x) => x.id === s.productId) ?? null;
  return (
    <div className="strategy">
      <div className="card"><span className="pill">Plan · AI-generated from your data · not performance data</span>
        <p>{p.summary}</p><small className="muted">“{s.instruction}” · {s.model} · ${s.costUsd.toFixed(3)} · {new Date(s.createdAt).toLocaleString()}</small></div>
      <Role who="Marketing Researcher">
        <p><b>Positioning:</b> {p.research.positioning}</p>
        <div className="cols3"><div><b>Customer needs</b><Bullets items={p.research.customerNeeds} /></div><div><b>Differentiators</b><Bullets items={p.research.differentiators} /></div><div><b>Risks</b><Bullets items={p.research.risks} /></div></div>
        <small className="muted">Reasoned from your business and product data only; no external market research.</small>
      </Role>
      <Role who="Audience Strategist">
        {p.audiences.map((a, i) => <div key={i} className="audience"><b>{a.name}</b> <span className="muted small">{a.ageMin}–{a.ageMax} · {a.gender === 'all' ? 'all genders' : a.gender} · {a.locations || 'locations not set'}</span>
          <p className="small">{a.description}</p>{a.interests.length > 0 && <p className="small">Interests: {a.interests.join(', ')}</p>}<small className="muted">{a.reason}</small></div>)}
        <small className="muted">Interests are suggestions; in Campaigns they are looked up in Meta's own interest list before use.</small>
      </Role>
      <Role who="Copywriter">
        <b>Angles</b><ul>{p.angles.map((a, i) => <li key={i}><b>{a.name}:</b> {a.message}</li>)}</ul>
        <b>Primary text</b><Bullets items={p.copy.primaryTexts} />
        <div className="cols3"><div><b>Headlines</b><Bullets items={p.copy.headlines} /></div><div><b>Descriptions</b><Bullets items={p.copy.descriptions} /></div><div><b>Buttons</b><Bullets items={p.copy.ctas.map(nice)} /></div></div>
      </Role>
      <Role who="Creative Director">
        {p.posters.length > 0 && <div className="layout-grid">{p.posters.map((c, i) => (
          <div key={i} className="concept-card"><DesignPreview doc={buildConcept({ ...POSTER, business, product, concept: c, productAssetId: product?.imageAssetId ?? null })} width={POSTER.width} height={POSTER.height} maxSize={180} />
            <b>{c.name}</b><small className="muted">{c.rationale}</small></div>))}</div>}
        <p className="small"><b>Video:</b> {p.video.recommended ? `${AUTO_STYLES[p.video.style]}${p.video.hook ? `, opening “${p.video.hook}”` : ''}. ` : 'Not recommended for this brief. '}<span className="muted">{p.video.reason}</span></p>
        {(s.outputs.designIds.length > 0 || s.outputs.productionIds.length > 0) && <p className="small">Created: {s.outputs.designIds.map((id, i) => <Link key={id} to={`/studio/design/${id}`}>poster {i + 1} </Link>)}
          {s.outputs.productionIds.length > 0 && <Link to="/studio/video">video in the Video Studio</Link>}</p>}
      </Role>
      <Role who="Campaign Strategist">
        <p><b>Objective:</b> {OBJECTIVES[p.objective]} <span className="muted small">— {p.objectiveReason}</span></p>
        <p><b>Placements:</b> {p.placements.map((id) => PLACEMENTS.find((x) => x.id === id)?.label ?? id).join(', ') || '—'}</p>
        <p><b>Budget</b> <span className="pill">Estimate</span> {p.budgetNote}</p>
        <p><b>Test first:</b> {p.testPlan}</p>
        <b>Metrics to watch</b><ul>{p.kpis.map((k, i) => <li key={i}><b>{k.metric}</b> — {k.why}</li>)}</ul>
        {p.assumptions.length > 0 && <><b>Assumptions</b><Bullets items={p.assumptions} /></>}
      </Role>
      <Role who="Performance Analyst · Optimisation Agent · Approval Agent">
        <p className="muted small">No campaign results yet: actual spend, reach, CTR, conversions and ROAS appear only after a real Meta connection (Stage 11) and analytics (Stage 13). Nothing above is a forecast of results.
          Publishing, budgets and targeting need an admin's approval, enforced on the server: <Link to="/campaigns">prepare a campaign from this strategy</Link>.</p>
      </Role>
    </div>
  );
}
