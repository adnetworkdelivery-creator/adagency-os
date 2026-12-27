import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, uploadImage, type AdPreferences, type Brand, type Business, type Me, type Product } from './api.ts';
import { Page, useLoad, useActiveBusiness, formatMoney, assetUrl, useGoogleFont, FONTS } from './ui.tsx';

const CURRENCIES = ['USD', 'EUR', 'GBP', 'ZAR', 'NGN', 'KES', 'GHS', 'AUD', 'CAD', 'INR', 'AED', 'BRL'];
const OBJECTIVES: [string, string][] = [['', 'Not set'], ['awareness', 'Awareness'], ['traffic', 'Traffic'], ['engagement', 'Engagement'], ['leads', 'Leads'], ['app_promotion', 'App promotion'], ['sales', 'Sales']];
const PLATFORMS = ['facebook', 'instagram', 'messenger', 'tiktok', 'youtube', 'website'];

type Flash = { ok?: string; err?: string };
const FlashMsg = ({ f }: { f: Flash }) => <>{f.ok && <div className="notice">{f.ok}</div>}{f.err && <div className="error" role="alert">{f.err}</div>}</>;
const fields = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>; };

export const Logo = ({ b, size = 40 }: { b: Pick<Business, 'name' | 'logoAssetId' | 'brand'>; size?: number }) => b.logoAssetId
  ? <img className="biz-logo" src={assetUrl(b.logoAssetId)} alt="" width={size} height={size} />
  : <span className="biz-logo biz-initial" style={{ width: size, height: size, background: b.brand.colors?.[0]?.hex ?? '#2a2350' }} aria-hidden>{b.name[0]?.toUpperCase()}</span>;

// ---------------------------------------------------------------- list
export function BusinessList({ me }: { me: Me }) {
  const [showArchived, setShowArchived] = useState(false);
  const list = useLoad<Business[]>(`/businesses${showArchived ? '?archived=true' : ''}`);
  const canWrite = me.permissions.includes('business:write');
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState('');
  const [, setActive] = useActiveBusiness(me.activeWorkspace!.id);
  const nav = useNavigate();

  const create = async (e: FormEvent<HTMLFormElement>) => {
    const f = fields(e);
    try {
      const b = await api<Business>('POST', '/businesses', { name: f.name, industry: f.industry, currency: f.currency });
      setActive(b.id);
      nav(`/businesses/${b.id}`);
    } catch (x) { setErr((x as Error).message); }
  };

  return (
    <Page title="Businesses & Clients" subtitle="Each business has its own brand, products and preferences. Data never crosses between businesses."
      actions={canWrite && <button className="btn primary" onClick={() => setCreating(true)}>+ New business</button>}>
      {creating && (
        <form className="card row wrap" onSubmit={create}>
          <input name="name" placeholder="Business name" required maxLength={120} autoFocus aria-label="Business name" />
          <input name="industry" placeholder="Industry (e.g. Electronics retail)" maxLength={120} aria-label="Industry" />
          <select name="currency" defaultValue="USD" aria-label="Currency">{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
          <button className="btn primary">Create</button>
          <button type="button" className="btn ghost" onClick={() => setCreating(false)}>Cancel</button>
          {err && <div className="error full">{err}</div>}
        </form>
      )}
      {list.error && <div className="error">{list.error}</div>}
      {list.data?.length === 0 && <div className="card empty">{showArchived ? 'No archived businesses.' : canWrite ? 'No businesses yet. Create your first one — your own business or a client’s.' : 'No businesses have been shared with you yet.'}</div>}
      <div className="modules">
        {list.data?.map((b) => (
          <Link key={b.id} to={`/businesses/${b.id}`} className="card module" onClick={() => setActive(b.id)}>
            <div className="module-head"><Logo b={b} />{b.name}</div>
            <p className="muted">{b.industry || 'No industry set'} · {b.productCount} product{b.productCount === 1 ? '' : 's'} · {b.currency}</p>
            <div className="swatches">{b.brand.colors?.map((c) => <span key={c.hex + c.name} className="swatch" style={{ background: c.hex }} title={`${c.name} ${c.hex}`} />)}</div>
          </Link>
        ))}
      </div>
      {me.permissions.includes('business:archive') && (
        <button className="btn link" onClick={() => setShowArchived(!showArchived)}>{showArchived ? '← Active businesses' : 'Show archived'}</button>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------- detail
const TABS = ['profile', 'brand', 'products', 'advertising'] as const;
type Tab = (typeof TABS)[number];

export function BusinessDetail({ me }: { me: Me }) {
  const { id, tab = 'profile' } = useParams();
  const biz = useLoad<Business>(`/businesses/${id}`);
  const [, setActive] = useActiveBusiness(me.activeWorkspace!.id);
  const [flash, setFlash] = useState<Flash>({});
  const canWrite = me.permissions.includes('business:write');
  useEffect(() => { if (biz.data) setActive(biz.data.id); }, [biz.data?.id]);
  useEffect(() => setFlash({}), [tab]);

  if (biz.error) return <Page title="Business"><div className="error">{biz.error}</div><Link to="/businesses">← All businesses</Link></Page>;
  if (!biz.data) return <div className="muted">Loading…</div>;
  const b = biz.data;
  if (!TABS.includes(tab as Tab)) return <Navigate to={`/businesses/${b.id}`} replace />;

  const save = async (patch: Partial<Business>, ok = 'Saved') => {
    setFlash({});
    try { await api('PATCH', `/businesses/${b.id}`, patch); await biz.reload(); setFlash({ ok }); } catch (e) { setFlash({ err: (e as Error).message }); }
  };
  const archive = async () => {
    if (!confirm(b.archivedAt ? `Restore ${b.name}?` : `Archive ${b.name}? It will be hidden but its history is kept.`)) return;
    await api('POST', `/businesses/${b.id}/archive`, { archived: !b.archivedAt });
    biz.reload();
  };

  return (
    <Page title={<span className="row"><Logo b={b} size={36} />{b.name}{b.archivedAt && <span className="pill">Archived</span>}</span>}
      subtitle={<><Link to="/businesses">All businesses</Link> · {b.industry || 'No industry set'}{!canWrite && ' · read only'}</>}
      actions={me.permissions.includes('business:archive') && <button className="btn ghost" onClick={archive}>{b.archivedAt ? 'Restore' : 'Archive'}</button>}>
      <nav className="tabs" aria-label="Business sections">
        {TABS.map((t) => <Link key={t} to={`/businesses/${b.id}${t === 'profile' ? '' : `/${t}`}`} className={`tab ${t === tab ? 'active' : ''}`} aria-current={t === tab ? 'page' : undefined}>{t[0].toUpperCase() + t.slice(1)}</Link>)}
      </nav>
      <FlashMsg f={flash} />
      <fieldset disabled={!canWrite} className="plain">
        {tab === 'profile' && <ProfileTab b={b} save={save} />}
        {tab === 'brand' && <BrandTab b={b} save={save} onError={(err) => setFlash({ err })} />}
        {tab === 'advertising' && <AdvertisingTab b={b} save={save} />}
      </fieldset>
      {tab === 'products' && <ProductsTab b={b} canWrite={canWrite} />}
    </Page>
  );
}

function ProfileTab({ b, save }: { b: Business; save: (p: Partial<Business>) => void }) {
  return (
    <form className="card form-grid" onSubmit={(e) => save(fields(e) as Partial<Business>)}>
      <label>Business name<input name="name" defaultValue={b.name} required maxLength={120} /></label>
      <label>Industry<input name="industry" defaultValue={b.industry} maxLength={120} /></label>
      <label className="full">What the business does<textarea name="description" defaultValue={b.description} maxLength={4000} rows={4} placeholder="Products, what makes it different, who buys from it. The AI uses this for every creative." /></label>
      <label>Website<input name="website" defaultValue={b.website} maxLength={500} placeholder="https://" /></label>
      <label>Phone / WhatsApp<input name="phone" defaultValue={b.phone} maxLength={60} /></label>
      <label>Email<input name="email" type="email" defaultValue={b.email} maxLength={254} /></label>
      <label>Currency<select name="currency" defaultValue={b.currency}>{[...new Set([b.currency, ...CURRENCIES])].map((c) => <option key={c}>{c}</option>)}</select></label>
      <label className="full">Address / service area<input name="address" defaultValue={b.address} maxLength={500} /></label>
      <div className="full"><button className="btn primary">Save profile</button></div>
    </form>
  );
}

function BrandTab({ b, save, onError }: { b: Business; save: (p: Partial<Business>, ok?: string) => Promise<void>; onError: (e: string) => void }) {
  const [brand, setBrand] = useState<Brand>({ colors: [], ...b.brand });
  const set = (patch: Partial<Brand>) => setBrand((x) => ({ ...x, ...patch }));
  const colors = brand.colors ?? [];
  useGoogleFont(brand.headingFont); useGoogleFont(brand.bodyFont);

  const uploadLogo = async (file?: File) => {
    if (!file) return;
    try { const a = await uploadImage(b.id, 'logo', file); await save({ logoAssetId: a.id }, 'Logo updated'); } catch (e) { onError((e as Error).message); }
  };

  return (
    <div className="grid-brand">
      <form className="card form-grid" onSubmit={(e) => { e.preventDefault(); save({ brand }, 'Brand saved'); }}>
        <div className="full logo-row">
          <Logo b={b} size={72} />
          <label className="btn">Upload logo<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => uploadLogo(e.target.files?.[0])} /></label>
          {b.logoAssetId && <button type="button" className="btn ghost" onClick={() => save({ logoAssetId: null }, 'Logo removed')}>Remove</button>}
          <small className="muted">PNG with transparent background works best. Max 10 MB.</small>
        </div>

        <div className="full">
          <div className="label">Brand colours</div>
          {colors.map((c, i) => (
            <div key={i} className="row color-row">
              <input type="color" value={c.hex} onChange={(e) => set({ colors: colors.map((x, j) => (j === i ? { ...x, hex: e.target.value } : x)) })} aria-label={`Colour ${i + 1}`} />
              <input value={c.hex} pattern="#[0-9a-fA-F]{6}" onChange={(e) => set({ colors: colors.map((x, j) => (j === i ? { ...x, hex: e.target.value } : x)) })} aria-label={`Hex ${i + 1}`} className="hex" />
              <input value={c.name} maxLength={40} placeholder="Primary, accent, background…" onChange={(e) => set({ colors: colors.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} aria-label={`Colour name ${i + 1}`} />
              <button type="button" className="btn ghost" onClick={() => set({ colors: colors.filter((_, j) => j !== i) })} aria-label={`Remove colour ${i + 1}`}>✕</button>
            </div>
          ))}
          {colors.length < 10 && <button type="button" className="btn ghost" onClick={() => set({ colors: [...colors, { name: colors.length ? '' : 'Primary', hex: '#7c5cff' }] })}>+ Add colour</button>}
        </div>

        <datalist id="fonts">{FONTS.map((f) => <option key={f} value={f} />)}</datalist>
        <label>Heading font<input list="fonts" value={brand.headingFont ?? ''} maxLength={60} onChange={(e) => set({ headingFont: e.target.value })} placeholder="Google Font name" /></label>
        <label>Body font<input list="fonts" value={brand.bodyFont ?? ''} maxLength={60} onChange={(e) => set({ bodyFont: e.target.value })} /></label>
        <label className="full">Tagline / slogan<input value={brand.tagline ?? ''} maxLength={200} onChange={(e) => set({ tagline: e.target.value })} /></label>
        <label className="full">Brand voice<textarea rows={2} value={brand.voice ?? ''} maxLength={2000} onChange={(e) => set({ voice: e.target.value })} placeholder="e.g. Energetic and friendly, speaks to budget-conscious families" /></label>
        <label className="full">Visual style<textarea rows={2} value={brand.style ?? ''} maxLength={2000} onChange={(e) => set({ style: e.target.value })} placeholder="e.g. Bold red and yellow, big price callouts, clean product cut-outs" /></label>
        <label className="full">Avoid<textarea rows={2} value={brand.avoid ?? ''} maxLength={2000} onChange={(e) => set({ avoid: e.target.value })} placeholder="e.g. No dark backgrounds, no slang, never show competitor logos" /></label>
        <div className="full"><button className="btn primary">Save brand</button></div>
      </form>
      <BrandPreview b={b} brand={brand} />
    </div>
  );
}

function BrandPreview({ b, brand }: { b: Business; brand: Brand }) {
  const [primary, secondary] = [brand.colors?.[0]?.hex ?? '#7c5cff', brand.colors?.[1]?.hex ?? '#ffffff'];
  return (
    <div className="card preview-card" aria-label="Brand preview">
      <h3>Preview</h3>
      <div className="brand-preview" style={{ background: primary, color: secondary }}>
        <Logo b={b} size={44} />
        <div style={{ fontFamily: brand.headingFont || undefined }} className="bp-heading">{b.name}</div>
        <div style={{ fontFamily: brand.bodyFont || undefined }} className="bp-body">{brand.tagline || 'Your tagline appears here'}</div>
        <span className="bp-cta" style={{ background: secondary, color: primary, fontFamily: brand.bodyFont || undefined }}>Shop now</span>
      </div>
      <small className="muted">A quick check of your colours and fonts. The Design Studio (Stage 3) builds real ads from this profile.</small>
    </div>
  );
}

function AdvertisingTab({ b, save }: { b: Business; save: (p: Partial<Business>, ok?: string) => void }) {
  const a = b.adPreferences;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const get = (k: string) => String(fd.get(k) ?? '').trim();
    const num = (k: string) => (get(k) ? Number(get(k)) : undefined);
    const prefs: AdPreferences = {
      objective: get('objective'), audience: get('audience'), locations: get('locations'), tone: get('tone'), notes: get('notes'),
      platforms: fd.getAll('platforms') as string[], ctas: get('ctas').split(',').map((s) => s.trim()).filter(Boolean),
      ageMin: num('ageMin'), ageMax: num('ageMax'), monthlyBudget: num('monthlyBudget') ?? null,
    };
    if (prefs.ageMin && prefs.ageMax && prefs.ageMin > prefs.ageMax) return alert('Minimum age must not exceed maximum age');
    save({ adPreferences: JSON.parse(JSON.stringify(prefs)) }, 'Advertising preferences saved');
  };
  return (
    <form className="card form-grid" onSubmit={submit}>
      <label>Main objective<select name="objective" defaultValue={a.objective ?? ''}>{OBJECTIVES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
      <label>Monthly ad budget ({b.currency})<input name="monthlyBudget" type="number" min={0} step="0.01" defaultValue={a.monthlyBudget ?? ''} /></label>
      <div className="full"><div className="label">Platforms</div><div className="row wrap">
        {PLATFORMS.map((p) => <label key={p} className="check"><input type="checkbox" name="platforms" value={p} defaultChecked={a.platforms?.includes(p)} />{p[0].toUpperCase() + p.slice(1)}</label>)}
      </div></div>
      <label className="full">Target audience<textarea name="audience" rows={3} maxLength={2000} defaultValue={a.audience} placeholder="Who buys, their interests, problems and buying triggers" /></label>
      <label>Locations<input name="locations" maxLength={500} defaultValue={a.locations} placeholder="Cities, regions or radius" /></label>
      <div className="row"><label>Age from<input name="ageMin" type="number" min={13} max={65} defaultValue={a.ageMin} /></label><label>to<input name="ageMax" type="number" min={13} max={65} defaultValue={a.ageMax} /></label></div>
      <label>Tone of ads<input name="tone" maxLength={500} defaultValue={a.tone} placeholder="Urgent and promotional, premium, playful…" /></label>
      <label>Preferred calls to action<input name="ctas" defaultValue={a.ctas?.join(', ')} placeholder="Shop now, Order on WhatsApp" /></label>
      <label className="full">Notes<textarea name="notes" rows={2} maxLength={2000} defaultValue={a.notes} placeholder="Seasonal sales, delivery areas, anything the strategist should know" /></label>
      <div className="full"><button className="btn primary">Save preferences</button></div>
    </form>
  );
}

// ---------------------------------------------------------------- products
function ProductsTab({ b, canWrite }: { b: Business; canWrite: boolean }) {
  const products = useLoad<Product[]>(`/businesses/${b.id}/products`);
  const [editing, setEditing] = useState<Product | 'new' | null>(null);
  const done = () => { setEditing(null); products.reload(); };

  return (
    <>
      {canWrite && !editing && <button className="btn primary mb" onClick={() => setEditing('new')}>+ Add product or service</button>}
      {editing && <ProductForm b={b} p={editing === 'new' ? null : editing} onDone={done} onCancel={() => setEditing(null)} />}
      {products.data?.length === 0 && !editing && <div className="card empty">No products yet. Add what you sell with prices and offers — the studios use them in every ad.</div>}
      <div className="products">
        {products.data?.map((p) => (
          <div key={p.id} className={`card product ${p.active ? '' : 'inactive'}`}>
            <div className="product-img">{p.imageAssetId ? <img src={assetUrl(p.imageAssetId)} alt="" /> : <span className="muted">No photo</span>}</div>
            <div className="product-body">
              <div className="row between"><b>{p.name}</b>{p.kind === 'service' && <span className="pill">Service</span>}{!p.active && <span className="pill">Hidden</span>}</div>
              <div className="price">
                {formatMoney(p.price, b.currency)}
                {p.compareAtPrice && <s className="muted">{formatMoney(p.compareAtPrice, b.currency)}</s>}
              </div>
              {p.offer && <span className="offer">{p.offer}</span>}
              <small className="muted">{[p.category, p.sku].filter(Boolean).join(' · ')}</small>
              {canWrite && <div className="row"><button className="btn ghost" onClick={() => setEditing(p)}>Edit</button></div>}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function ProductForm({ b, p, onDone, onCancel }: { b: Business; p: Product | null; onDone: () => void; onCancel: () => void }) {
  const [imageId, setImageId] = useState(p?.imageAssetId ?? null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    const f = fields(e);
    const money = (v: string) => (v.trim() === '' ? null : Number(v));
    const body = {
      name: f.name, kind: f.kind, description: f.description, category: f.category, sku: f.sku, offer: f.offer,
      price: money(f.price), compareAtPrice: money(f.compareAtPrice), imageAssetId: imageId, active: f.active === 'on',
    };
    setErr(''); setBusy(true);
    try { await (p ? api('PATCH', `/products/${p.id}`, body) : api('POST', `/businesses/${b.id}/products`, body)); onDone(); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  const upload = async (file?: File) => {
    if (!file) return;
    setErr('');
    try { setImageId((await uploadImage(b.id, 'product_image', file)).id); } catch (x) { setErr((x as Error).message); }
  };
  const remove = async () => {
    if (!p || !confirm(`Delete ${p.name}?`)) return;
    await api('DELETE', `/products/${p.id}`); onDone();
  };

  return (
    <form className="card form-grid" onSubmit={submit}>
      <h3 className="full">{p ? `Edit ${p.name}` : 'New product or service'}</h3>
      <div className="full logo-row">
        <div className="product-img sm">{imageId ? <img src={assetUrl(imageId)} alt="" /> : <span className="muted">No photo</span>}</div>
        <label className="btn">Upload photo<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => upload(e.target.files?.[0])} /></label>
        {imageId && <button type="button" className="btn ghost" onClick={() => setImageId(null)}>Remove</button>}
      </div>
      <label>Name<input name="name" defaultValue={p?.name} required maxLength={160} /></label>
      <label>Type<select name="kind" defaultValue={p?.kind ?? 'product'}><option value="product">Product</option><option value="service">Service</option></select></label>
      <label>Price ({b.currency})<input name="price" type="number" min={0} step="0.01" defaultValue={p?.price ?? ''} /></label>
      <label>Original price (if on promotion)<input name="compareAtPrice" type="number" min={0} step="0.01" defaultValue={p?.compareAtPrice ?? ''} /></label>
      <label className="full">Promotional offer<input name="offer" maxLength={200} defaultValue={p?.offer} placeholder="e.g. 20% off this weekend · Free delivery" /></label>
      <label className="full">Description <small className="muted">(one selling point per line, "Title - detail": they become the icon rows on promo posters)</small><textarea name="description" rows={5} maxLength={4000} defaultValue={p?.description} placeholder={'Easy to fly - Beginner friendly\nDurable design - Built to last\n360° stunts - Awesome flips\nRechargeable - Longer playtime'} /></label>
      <label>Category<input name="category" maxLength={120} defaultValue={p?.category} /></label>
      <label>SKU / code<input name="sku" maxLength={80} defaultValue={p?.sku} /></label>
      <label className="check full"><input type="checkbox" name="active" defaultChecked={p?.active ?? true} />Available (shown to the studios and campaigns)</label>
      {err && <div className="error full">{err}</div>}
      <div className="full row">
        <button className="btn primary" disabled={busy}>{p ? 'Save' : 'Add'}</button>
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        {p && <button type="button" className="btn ghost danger push" onClick={remove}>Delete</button>}
      </div>
    </form>
  );
}

/** /products: the product catalogue of the business currently selected in the top bar. */
export function ActiveProducts({ me }: { me: Me }) {
  const [active] = useActiveBusiness(me.activeWorkspace!.id);
  return active ? <Navigate to={`/businesses/${active}/products`} replace /> : <SelectBusinessFirst />;
}
const SelectBusinessFirst = (): ReactNode => (
  <Page title="Products & Services"><div className="card empty">Choose a business in the top bar, or <Link to="/businesses">open one from the list</Link>.</div></Page>
);
