import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, uploadImage, type Asset, type Business, type Concept, type Me, type Product } from '../api.ts';
import { Page, useLoad, useActiveBusiness } from '../ui.tsx';
import { type Design, type Doc, FORMATS } from './types.ts';
import { LAYOUTS, blankDoc, buildConcept, buildScene, productSlot, quickConcepts, type SceneImage } from './layouts.ts';
import { LayoutCard } from './Editor.tsx';
import { DesignPreview } from './render.tsx';
import { ThreeConcepts } from './Concepts.tsx';
import { Compare, type CompareItem } from './Compare.tsx';
import { History, remember } from './History.tsx';

export type Integrations = { ai: { configured: boolean; model: string }; cutout: { available: boolean }; imageGen: { configured: boolean } };
type ConceptResult = { concepts: Concept[]; cached: boolean; costUsd: number; model: string };
const QUICK = 'Brand layout variation (no AI).';

/** Poster Studio: the designs of the business selected in the top bar. */
export function DesignStudio({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const designs = useLoad<Design[]>(bizId ? `/businesses/${bizId}/designs` : null);
  const canWrite = me.permissions.includes('business:write');
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(canWrite && params.has('new'));
  const history = canWrite && params.get('view') === 'history';
  const [picked, setPicked] = useState<string[]>([]);
  const [comparing, setComparing] = useState<CompareItem[] | null>(null);
  const nav = useNavigate();

  if (!bizId || business.error) return <Page title="Poster Studio"><div className="card empty">Choose a business in the top bar to see and create its designs, or <Link to="/businesses">open one from the list</Link>.</div></Page>;
  if (!business.data) return <div className="muted">Loading…</div>;
  const b = business.data;

  const act = async (fn: () => Promise<unknown>) => { try { await fn(); designs.reload(); } catch (e) { alert((e as Error).message); } };

  const chosen = picked.filter((id) => designs.data?.some((d) => d.id === id));
  const compare = async () => {
    const full = await Promise.all(chosen.map((id) => api<Design>('GET', `/designs/${id}`)));
    setComparing(full.map((d) => ({ key: d.id, name: d.name, note: <small className="muted">{d.width}×{d.height}</small>, doc: d.document, width: d.width, height: d.height,
      actions: <button className="btn primary" onClick={() => nav(`/studio/design/${d.id}`)}>{canWrite ? 'Edit' : 'Open'}</button> })));
  };

  return (
    <Page title="Poster Studio" subtitle={`Posters, ads and banners for ${b.name}. Every design stays editable.`}
      actions={canWrite && !creating && <button className="btn primary" onClick={() => setCreating(true)}>New poster</button>}>
      {creating && <NewDesign business={b} onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); designs.reload(); }} />}
      {canWrite && !creating && <div className="tabs small">
        <button className={`tab ${history ? '' : 'active'}`} aria-current={!history} onClick={() => setParams({})}>Saved designs</button>
        <button className={`tab ${history ? 'active' : ''}`} aria-current={history} onClick={() => setParams({ view: 'history' })}>History</button>
      </div>}
      {history && !creating ? <History key={b.id} businessId={b.id} onSave={async (body) => { try { nav(`/studio/design/${(await api<Design>('POST', `/businesses/${b.id}/designs`, body)).id}`); } catch (e) { alert((e as Error).message); } }} /> : <>
      {(designs.data?.length ?? 0) > 1 && <div className="row compare-bar"><span className="muted">Tick two or three designs to compare them.</span>
        <button className="btn" disabled={chosen.length < 2} onClick={() => act(compare)}>Compare{chosen.length > 1 ? ` ${chosen.length} designs` : ''}</button></div>}
      {designs.data?.length === 0 && !creating && <div className="card empty">No designs yet for {b.name}. {canWrite && 'Click “New poster” and pick a product and a size.'}</div>}
      <div className="design-grid">
        {designs.data?.map((d) => (
          <div key={d.id} className="card design-card">
            <Link to={`/studio/design/${d.id}`} className="design-thumb">{d.thumbnail ? <img src={d.thumbnail} alt="" /> : d.document ? <DesignPreview doc={d.document} width={d.width} height={d.height} maxSize={180} /> : <span className="muted">No preview</span>}</Link>
            <div className="design-meta">
              <Link to={`/studio/design/${d.id}`}><b>{d.name}</b></Link>
              <small className="muted">{d.width}×{d.height}, {new Date(d.updatedAt).toLocaleDateString()}</small>
              {designs.data!.length > 1 && <label className="check"><input type="checkbox" checked={chosen.includes(d.id)} disabled={chosen.length === 3 && !chosen.includes(d.id)}
                onChange={(e) => setPicked(e.target.checked ? [...chosen, d.id] : chosen.filter((x) => x !== d.id))} aria-label={`Compare ${d.name}`} />Compare</label>}
              {canWrite && <div className="row">
                <button className="btn ghost tiny" onClick={() => act(() => api('POST', `/designs/${d.id}/duplicate`))}>Duplicate</button>
                <button className="btn ghost tiny danger" onClick={() => confirm(`Delete “${d.name}”?`) && act(() => api('DELETE', `/designs/${d.id}`))}>Delete</button>
              </div>}
            </div>
          </div>
        ))}
      </div></>}
      {comparing && <Compare items={comparing} onClose={() => setComparing(null)} />}
    </Page>
  );
}

function NewDesign({ business, onCancel, onSaved }: { business: Business; onCancel: () => void; onSaved: () => void }) {
  const productList = useLoad<Product[]>(`/businesses/${business.id}/products`);
  const products = productList.data?.filter((p) => p.active) ?? [];
  const [formatId, setFormatId] = useState<string>('square');
  const [pid, setPid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Upload a photo straight from the studio: it becomes a product of this business and is selected.
  const uploadProduct = async (file?: File) => {
    if (!file) return;
    const name = prompt('Product name', file.name.replace(/\.\w+$/, '').replace(/[-_]+/g, ' ').slice(0, 160))?.trim();
    if (!name) return;
    setBusy(true);
    try {
      const img = await uploadImage(business.id, 'product_image', file);
      const p = await api<Product>('POST', `/businesses/${business.id}/products`, { name, kind: 'product', imageAssetId: img.id, active: true });
      await productList.reload();
      setPid(p.id);
    } catch (e) { alert((e as Error).message); }
    setBusy(false);
  };
  const [mode, setMode] = useState<'concepts' | 'layouts' | 'variations'>('concepts');
  const nav = useNavigate();
  const f = FORMATS.find((x) => x.id === formatId)!;
  const productId = pid ?? products[0]?.id ?? '';
  const product = products.find((p) => p.id === productId) ?? null;

  const save = (doc: Doc, label: string) => api<Design>('POST', `/businesses/${business.id}/designs`, {
    name: `${product?.name ?? business.name} · ${label}`.slice(0, 120), width: f.width, height: f.height, document: doc, productId: product?.id ?? null,
  });
  const create = async (doc: Doc, label: string) => {
    setBusy(true);
    try { nav(`/studio/design/${(await save(doc, label)).id}`); } catch (e) { alert((e as Error).message); setBusy(false); }
  };
  // `open`: index of the one to edit next; without it, back to the list
  const saveAll = async (items: { doc: Doc; label: string }[], open?: number) => {
    setBusy(true);
    try {
      const saved: Design[] = [];
      for (const it of items) saved.push(await save(it.doc, it.label));
      if (open == null) onSaved(); else nav(`/studio/design/${saved[open].id}`);
    } catch (e) { alert((e as Error).message); }
    setBusy(false);
  };

  return (
    <div className="card new-design">
      <div className="row wrap">
        <label>Format<select value={formatId} onChange={(e) => setFormatId(e.target.value)}>{FORMATS.map((x) => <option key={x.id} value={x.id}>{x.label} — {x.width}×{x.height}</option>)}</select></label>
        <label>Product<select value={productId} onChange={(e) => setPid(e.target.value)}><option value="">No product</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label className={`btn ${busy ? 'disabled' : ''}`}>Upload product<input type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={busy}
          onChange={(e) => { uploadProduct(e.target.files?.[0]); e.target.value = ''; }} /></label>
        <button className="btn ghost push" onClick={onCancel}>Cancel</button>
      </div>
      <div className="tabs small">
        <button className={`tab ${mode === 'concepts' ? 'active' : ''}`} onClick={() => setMode('concepts')}>Three concepts</button>
        <button className={`tab ${mode === 'variations' ? 'active' : ''}`} onClick={() => setMode('variations')}>Create variations</button>
        <button className={`tab ${mode === 'layouts' ? 'active' : ''}`} onClick={() => setMode('layouts')}>Pick a layout</button>
      </div>
      {mode === 'concepts'
        ? <ThreeConcepts key={`${productId}-${formatId}`} business={business} product={product} W={f.width} H={f.height} busy={busy} onSave={saveAll} />
        : mode === 'variations' ? <Variations key={`${productId}-${formatId}`} business={business} product={product} W={f.width} H={f.height} busy={busy} onOpen={create} onSaveAll={saveAll} />
        : <>
      <p className="muted small">Layouts use {business.name}'s colours, fonts, logo and the product's photo, price and offer. Pick one to open it in the editor.</p>
      <fieldset disabled={busy} className="plain layout-grid">
        {LAYOUTS.map((l) => <LayoutCard key={`${l.id}-${formatId}-${productId}`} label={l.label} doc={l.build({ width: f.width, height: f.height, business, product })} W={f.width} H={f.height} size={200} onClick={() => create(l.build({ width: f.width, height: f.height, business, product }), l.label)} />)}
        <button className="layout-card" onClick={() => create(blankDoc(business), 'Blank')}><div className="layout-thumb blank" style={{ width: 200, height: 200 }}>Blank canvas</div><span>Blank</span></button>
      </fieldset></>}
    </div>
  );
}

/** Generates several finished concepts at once: with the AI art director (paid, optional) or locally (free). */
function Variations({ business, product, W, H, busy, onOpen, onSaveAll }: {
  business: Business; product: Product | null; W: number; H: number; busy: boolean;
  onOpen: (doc: Doc, label: string) => void; onSaveAll: (items: { doc: Doc; label: string }[]) => void;
}) {
  const integ = useLoad<Integrations>('/integrations').data;
  const [instruction, setInstruction] = useState('');
  const [count, setCount] = useState(4);
  const [cutout, setCutout] = useState(true);
  const [cutoutId, setCutoutId] = useState<string | null>(null);
  const [concepts, setConcepts] = useState<Concept[]>([]);
  const [note, setNote] = useState('');
  const [working, setWorking] = useState('');
  const [aiBg, setAiBg] = useState(true);
  const [bgs, setBgs] = useState<SceneImage[]>([]);
  const canCut = !!integ?.cutout.available && !!product?.imageAssetId;
  const canBg = !!integ?.imageGen?.configured;

  const photo = async () => {
    if (!canCut || !cutout) return null;
    if (cutoutId) return cutoutId;
    setWorking('Removing the photo background…');
    const { id } = await api<{ id: string }>('POST', `/assets/${product!.imageAssetId}/cutout`);
    setCutoutId(id);
    return id;
  };
  const toDocs = (list: Concept[], scenes: SceneImage[], productAssetId: string | null) => list.map((c, i) => {
    const input = { width: W, height: H, business, product, concept: c, productAssetId };
    return { c, doc: scenes[i] ? buildScene(input, scenes[i]) : buildConcept(input) };
  });
  const run = async (ai: boolean, fresh = false) => {
    setNote(''); setBgs([]);
    let list: Concept[] = [];
    const ids: SceneImage[] = [];
    let cut: string | null = null;
    try {
      cut = await photo();
      if (ai) {
        setWorking('The AI art director is planning concepts…');
        const r = await api<ConceptResult>('POST', `/businesses/${business.id}/creative/concepts`, { productId: product?.id ?? null, instruction, width: W, height: H, count, fresh });
        list = r.concepts;
        setNote(r.cached ? 'Same brief as before: loaded from the cache, no charge.' : `${r.concepts.length} concepts · AI cost $${r.costUsd.toFixed(3)} (${r.model})`);
      } else {
        list = quickConcepts(business, product, count);
        setNote('Quick variations from your brand layouts: free, no AI.');
      }
      setConcepts(list);
      if (canBg && aiBg) {
        // One scene per variation, one at a time so a failure keeps the ones already made.
        for (let i = 0; i < list.length; i++) {
          setWorking(`Drawing AI background ${i + 1} of ${list.length}…`);
          ids.push(await api<Asset & SceneImage>('POST', `/businesses/${business.id}/creative/background`, {
            productId: product?.id ?? null, instruction, width: W, height: H, slot: productSlot({ width: W, height: H, business, product, concept: list[i] }) ?? undefined }));
          setBgs([...ids]);
        }
      }
    } catch (e) { setNote((e as Error).message); }
    if (list.length) {
      const failed = await remember(business.id, { productId: product?.id ?? null, brief: instruction, width: W, height: H, items: toDocs(list, ids, cut).map(({ c, doc }) => ({ doc, label: c.name })) });
      if (failed) setNote((n) => n + failed);
    }
    setWorking('');
  };
  const docs = toDocs(concepts, bgs, cutout ? cutoutId : null);
  const size = Math.round(240 * Math.min(1, W / H));
  const aiTitle = integ?.ai.configured ? 'Uses the AI model set on the server. Repeating the same brief is free (cached).' : 'Set OLLAMA_URL (free) or ANTHROPIC_API_KEY on the server to enable';

  return (
    <div className="variations">
      <label>What should these ads do? <small className="muted">(used by the AI; optional)</small>
        <textarea value={instruction} onChange={(e) => setInstruction(e.target.value)} maxLength={600} rows={2}
          placeholder="e.g. Black Friday post for young families, focus on the big screen and free delivery" /></label>
      <div className="row wrap">
        <label className="inline">Variations <select value={count} onChange={(e) => setCount(+e.target.value)}>{[2, 3, 4, 5, 6].map((n) => <option key={n}>{n}</option>)}</select></label>
        {canCut && <label className="inline"><input type="checkbox" checked={cutout} onChange={(e) => setCutout(e.target.checked)} /> Remove product photo background</label>}
        {canBg && <label className="inline" title="FLUX.2 on Cloudflare places your product photo in a realistic scene. Free daily allowance (about 90 posters), then it pauses until the next day"><input type="checkbox" checked={aiBg} onChange={(e) => setAiBg(e.target.checked)} /> AI photo scene (FLUX.2, free)</label>}
        <div className="push row">
          <button className="btn" disabled={!!working || busy} onClick={() => run(false)}>Quick variations · free</button>
          <button className="btn primary" disabled={!!working || busy || !integ?.ai.configured} onClick={() => run(true)} title={aiTitle}>✦ Generate with AI</button>
        </div>
      </div>
      {integ && !integ.ai.configured && <p className="muted small">AI concepts need an AI model on the server: a free local one (OLLAMA_URL) or the Anthropic API (pay per use). Quick variations work without it.</p>}
      {working && <p className="muted">{working}</p>}
      {note && <p className="muted small" role="status">{note}
        {concepts[0] && concepts[0].rationale !== QUICK && <> · <button className="btn ghost tiny" disabled={!!working} onClick={() => run(true, true)}>Regenerate</button></>}</p>}
      {docs.length > 0 && <>
        <div className="layout-grid">
          {docs.map(({ c, doc }, i) => (
            <div key={i} className="concept-card">
              <button className="layout-card" disabled={busy} onClick={() => onOpen(doc, c.name)} aria-label={`Open concept ${c.name}`}>
                <div className="layout-thumb"><DesignPreview doc={doc} width={W} height={H} maxSize={size} /></div>
                <span>{c.name}</span>
              </button>
              {c.rationale !== QUICK && <small className="muted">{c.rationale}</small>}
            </div>
          ))}
        </div>
        <div className="row"><button className="btn" disabled={busy} onClick={() => onSaveAll(docs.map(({ c, doc }) => ({ doc, label: c.name })))}>Save all {docs.length} as designs</button></div>
      </>}
    </div>
  );
}
