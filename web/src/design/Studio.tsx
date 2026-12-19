import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Business, type Me, type Product } from '../api.ts';
import { Page, useLoad, useActiveBusiness } from '../ui.tsx';
import { type Design, FORMATS } from './types.ts';
import { LAYOUTS, blankDoc } from './layouts.ts';
import { LayoutCard } from './Editor.tsx';

/** Graphic Design Studio: the designs of the business selected in the top bar. */
export function DesignStudio({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const designs = useLoad<Design[]>(bizId ? `/businesses/${bizId}/designs` : null);
  const [creating, setCreating] = useState(false);
  const canWrite = me.permissions.includes('business:write');

  if (!bizId || business.error) return <Page title="Graphic Design Studio"><div className="card empty">Choose a business in the top bar to see and create its designs, or <Link to="/businesses">open one from the list</Link>.</div></Page>;
  if (!business.data) return <div className="muted">Loading…</div>;
  const b = business.data;

  const act = async (fn: () => Promise<unknown>) => { try { await fn(); designs.reload(); } catch (e) { alert((e as Error).message); } };

  return (
    <Page title="Graphic Design Studio" subtitle={`${b.name} · posters, ads and banners. Every design stays fully editable.`}
      actions={canWrite && !creating && <button className="btn primary" onClick={() => setCreating(true)}>+ New design</button>}>
      {creating && <NewDesign business={b} onCancel={() => setCreating(false)} />}
      {designs.data?.length === 0 && !creating && <div className="card empty">No designs yet for {b.name}. {canWrite && 'Click “New design” and pick a product, a format and a layout.'}</div>}
      <div className="design-grid">
        {designs.data?.map((d) => (
          <div key={d.id} className="card design-card">
            <Link to={`/studio/design/${d.id}`} className="design-thumb">{d.thumbnail ? <img src={d.thumbnail} alt="" /> : <span className="muted">No preview</span>}</Link>
            <div className="design-meta">
              <Link to={`/studio/design/${d.id}`}><b>{d.name}</b></Link>
              <small className="muted">{d.width}×{d.height} · {new Date(d.updatedAt).toLocaleDateString()}</small>
              {canWrite && <div className="row">
                <button className="btn ghost tiny" onClick={() => act(() => api('POST', `/designs/${d.id}/duplicate`))}>Duplicate</button>
                <button className="btn ghost tiny danger" onClick={() => confirm(`Delete “${d.name}”?`) && act(() => api('DELETE', `/designs/${d.id}`))}>Delete</button>
              </div>}
            </div>
          </div>
        ))}
      </div>
    </Page>
  );
}

function NewDesign({ business, onCancel }: { business: Business; onCancel: () => void }) {
  const products = useLoad<Product[]>(`/businesses/${business.id}/products`).data?.filter((p) => p.active) ?? [];
  const [formatId, setFormatId] = useState<string>('square');
  const [pid, setPid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  const f = FORMATS.find((x) => x.id === formatId)!;
  const productId = pid ?? products[0]?.id ?? '';
  const product = products.find((p) => p.id === productId) ?? null;

  const create = async (doc: Design['document'], layout: string) => {
    setBusy(true);
    try {
      const d = await api<Design>('POST', `/businesses/${business.id}/designs`, {
        name: `${product?.name ?? business.name} · ${layout}`.slice(0, 120), width: f.width, height: f.height, document: doc, productId: product?.id ?? null,
      });
      nav(`/studio/design/${d.id}`);
    } catch (e) { alert((e as Error).message); setBusy(false); }
  };

  return (
    <div className="card new-design">
      <div className="row wrap">
        <label>Format<select value={formatId} onChange={(e) => setFormatId(e.target.value)}>{FORMATS.map((x) => <option key={x.id} value={x.id}>{x.label} — {x.width}×{x.height}</option>)}</select></label>
        <label>Product<select value={productId} onChange={(e) => setPid(e.target.value)}><option value="">No product</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <button className="btn ghost push" onClick={onCancel}>Cancel</button>
      </div>
      <p className="muted small">Layouts use {business.name}'s colours, fonts, logo and the product's photo, price and offer. Pick one to open it in the editor.</p>
      <fieldset disabled={busy} className="plain layout-grid">
        {LAYOUTS.map((l) => <LayoutCard key={`${l.id}-${formatId}-${productId}`} label={l.label} doc={l.build({ width: f.width, height: f.height, business, product })} W={f.width} H={f.height} size={200} onClick={() => create(l.build({ width: f.width, height: f.height, business, product }), l.label)} />)}
        <button className="layout-card" onClick={() => create(blankDoc(business), 'Blank')}><div className="layout-thumb blank" style={{ width: 200, height: 200 }}>Blank canvas</div><span>Blank</span></button>
      </fieldset>
    </div>
  );
}
