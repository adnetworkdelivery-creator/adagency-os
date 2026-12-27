import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Konva from 'konva';
import { Transformer, Line } from 'react-konva';
import { api, ApiError, uploadImage, type Asset, type Business, type Me, type Product } from '../api.ts';
import { assetUrl, FONTS, useLoad } from '../ui.tsx';
import { DesignStage, DesignPreview, useFonts, loadImage } from './render.tsx';
import { type Design, type Doc, type Layer, FORMATS, newId, docFonts, contrastText } from './types.ts';
import { ICONS } from './icons.ts';
import { AdaptDialog, SafeZone, SafeZonePicker, safeOf } from '../Platforms.tsx';
import { adaptLayers, newOverlaps, unionSafe } from '../../../shared/platforms.ts';
import { LAYOUTS, productElements } from './layouts.ts';
import { QualityReport, useDesignCheck } from './QualityReport.tsx';

// ---------------------------------------------------------------- history (undo / redo)
type Hist = { past: Doc[]; present: Doc; future: Doc[]; key: string; at: number };
function useHistory(initial: Doc) {
  const [h, setH] = useState<Hist>({ past: [], present: initial, future: [], key: '', at: 0 });
  // Changes with the same key within a second (typing, dragging a slider) are one undo step.
  const update = useCallback((fn: (d: Doc) => Doc, key = '') => setH((s) => {
    const next = fn(s.present);
    if (next === s.present) return s;
    const merge = key !== '' && key === s.key && Date.now() - s.at < 1000;
    return { past: merge ? s.past : [...s.past.slice(-99), s.present], present: next, future: [], key, at: Date.now() };
  }), []);
  const undo = useCallback(() => setH((s) => (s.past.length ? { past: s.past.slice(0, -1), present: s.past.at(-1)!, future: [s.present, ...s.future], key: '', at: 0 } : s)), []);
  const redo = useCallback(() => setH((s) => (s.future.length ? { past: [...s.past, s.present], present: s.future[0], future: s.future.slice(1), key: '', at: 0 } : s)), []);
  return { doc: h.present, update, undo, redo, canUndo: h.past.length > 0, canRedo: h.future.length > 0 };
}

/** Renders the stage without editor overlays (selection box, guides). */
function snapshot(stage: Konva.Stage, opts: Parameters<Konva.Stage['toDataURL']>[0]) {
  const ui = stage.find('.ui');
  ui.forEach((n) => n.hide());
  try { return stage.toDataURL(opts); } finally { ui.forEach((n) => n.show()); }
}

/** The design at exactly W×H (times `mult`); scaling the on-screen canvas up can be a pixel off. */
function fullSize(stage: Konva.Stage, W: number, H: number, mult: number, opts: { mimeType: string; quality: number }) {
  const size = stage.size(), scale = stage.scaleX();
  stage.size({ width: W, height: H }); stage.scale({ x: 1, y: 1 });
  try { return snapshot(stage, { ...opts, pixelRatio: mult }); } finally { stage.size(size); stage.scale({ x: scale, y: scale }); stage.draw(); }
}

const SNAP = 8; // screen pixels

// ---------------------------------------------------------------- editor
export function DesignEditor({ me }: { me: Me }) {
  const { id } = useParams();
  const loaded = useLoad<Design>(`/designs/${id}`);
  if (loaded.error) return <div className="error">{loaded.error} <Link to="/studio/design">Back to designs</Link></div>;
  if (!loaded.data) return <div className="muted">Loading design…</div>;
  return <EditorInner key={loaded.data.id} me={me} design={loaded.data} />;
}

function EditorInner({ me, design }: { me: Me; design: Design }) {
  const editable = me.permissions.includes('business:write');
  const { doc, update, undo, redo, canUndo, canRedo } = useHistory(design.document);
  const [name, setName] = useState(design.name);
  const [size, setSize] = useState({ width: design.width, height: design.height });
  const [selected, setSelected] = useState<string[]>([]);
  const [status, setStatus] = useState<'saved' | 'dirty' | 'saving' | 'error' | 'conflict'>('saved');
  const [tab, setTab] = useState<'add' | 'layers' | 'layouts'>('add');
  const [guides, setGuides] = useState<{ v?: number; h?: number }>({});
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [adapting, setAdapting] = useState(false);
  const [safeId, setSafeId] = useState('');
  const [box, setBox] = useState({ w: 800, h: 600 });
  const textRef = useRef<HTMLTextAreaElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const trRef = useRef<Konva.Transformer>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const version = useRef(design.version);
  const clipboard = useRef<Layer[]>([]);
  const business = useLoad<Business>(`/businesses/${design.businessId}`).data;
  const products = useLoad<Product[]>(`/businesses/${design.businessId}/products`).data ?? [];
  const assets = useLoad<Asset[]>(`/businesses/${design.businessId}/assets`);
  const brandColors = business?.brand.colors?.map((c) => c.hex) ?? [];
  const fonts = useMemo(() => [...new Set([...docFonts(doc), business?.brand.headingFont, business?.brand.bodyFont].filter((f): f is string => !!f))], [doc, business]);
  const epoch = useFonts(fonts);
  const { width: W, height: H } = size;

  const report = useDesignCheck(stageRef, doc, W, H, products.find((p) => p.id === design.productId) ?? null, business ?? null);

  // fit canvas into the available area
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fitScale = Math.min((box.w - 48) / W, (box.h - 48) / H);
  const scale = zoom === 'fit' ? fitScale : zoom;

  // ---- layer helpers
  const sel = doc.layers.filter((l) => selected.includes(l.id));
  const one = sel.length === 1 ? sel[0] : null;
  const patch = useCallback((ids: string[], p: Partial<Layer> | ((l: Layer) => Partial<Layer>), key = '') =>
    update((d) => ({ ...d, layers: d.layers.map((l) => (ids.includes(l.id) ? { ...l, ...(typeof p === 'function' ? p(l) : p) } : l)) }), key), [update]);
  const add = (layers: Layer[]) => { if (!layers.length) return; update((d) => ({ ...d, layers: [...d.layers, ...layers] })); setSelected(layers.map((l) => l.id)); };
  const remove = () => { update((d) => ({ ...d, layers: d.layers.filter((l) => !selected.includes(l.id)) })); setSelected([]); };
  const duplicate = (layers = sel, offset = 30) => add(layers.map((l) => ({ ...l, id: newId(), x: l.x + offset, y: l.y + offset })));
  const reorder = (dir: 1 | -1 | 'top' | 'bottom', ids = selected) => update((d) => {
    const ls = [...d.layers];
    if (dir === 'top' || dir === 'bottom') {
      const moving = ls.filter((l) => ids.includes(l.id)), rest = ls.filter((l) => !ids.includes(l.id));
      return { ...d, layers: dir === 'top' ? [...rest, ...moving] : [...moving, ...rest] };
    }
    const idxs = ls.map((l, i) => (ids.includes(l.id) ? i : -1)).filter((i) => i >= 0);
    for (const i of dir === 1 ? idxs.reverse() : idxs) {
      const j = i + dir;
      if (j < 0 || j >= ls.length || ids.includes(ls[j].id)) continue;
      [ls[i], ls[j]] = [ls[j], ls[i]];
    }
    return { ...d, layers: ls };
  });

  // ---- transformer follows the selection
  useEffect(() => {
    const tr = trRef.current, stage = stageRef.current;
    if (!tr || !stage) return;
    const nodes = sel.filter((l) => !l.locked && l.visible !== false).map((l) => stage.findOne(`#${l.id}`)).filter((n): n is Konva.Node => !!n);
    tr.nodes(nodes);
    tr.getLayer()?.batchDraw();
  }, [selected, doc, epoch]);

  const syncNodes = () => {
    const stage = stageRef.current!;
    patch(trRef.current!.nodes().map((n) => n.id()), (l) => {
      const n = stage.findOne(`#${l.id}`)!;
      const [sx, sy] = [n.scaleX(), n.scaleY()];
      n.scale({ x: 1, y: 1 });
      const base = { x: Math.round(n.x()), y: Math.round(n.y()), rotation: Math.round(n.rotation() * 10) / 10, width: Math.max(4, Math.round(l.width * sx)), height: Math.max(4, Math.round(l.height * sy)) };
      return l.type === 'text' ? { ...base, fontSize: Math.max(6, Math.round((l.fontSize ?? 48) * sy)) } : base;
    });
  };

  // ---- snapping to canvas centre and edges while dragging
  const onDragMove = (e: Konva.KonvaEventObject<DragEvent>) => {
    const node = e.target, layer = node.getLayer();
    if (!layer || e.evt.altKey) return setGuides({});
    const r = node.getClientRect({ relativeTo: layer as any }), tol = SNAP / scale, g: { v?: number; h?: number } = {};
    for (const [edge, target] of [[r.x, 0], [r.x + r.width / 2, W / 2], [r.x + r.width, W]] as const) {
      if (Math.abs(edge - target) < tol) { node.x(node.x() + target - edge); g.v = target; break; }
    }
    for (const [edge, target] of [[r.y, 0], [r.y + r.height / 2, H / 2], [r.y + r.height, H]] as const) {
      if (Math.abs(edge - target) < tol) { node.y(node.y() + target - edge); g.h = target; break; }
    }
    setGuides(g);
  };

  // ---- alignment (uses rendered bounds, so rotation and text height are respected)
  const bounds = () => {
    const stage = stageRef.current!, layer = stage.findOne('Layer')!;
    return sel.map((l) => ({ l, r: stage.findOne(`#${l.id}`)!.getClientRect({ relativeTo: layer as any }) }));
  };
  const align = (mode: 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom') => {
    const bs = bounds();
    if (!bs.length) return;
    const area = bs.length === 1 ? { x: 0, y: 0, width: W, height: H } : {
      x: Math.min(...bs.map((b) => b.r.x)), y: Math.min(...bs.map((b) => b.r.y)),
      width: Math.max(...bs.map((b) => b.r.x + b.r.width)) - Math.min(...bs.map((b) => b.r.x)),
      height: Math.max(...bs.map((b) => b.r.y + b.r.height)) - Math.min(...bs.map((b) => b.r.y)),
    };
    const delta = (r: { x: number; y: number; width: number; height: number }) => ({
      left: { dx: area.x - r.x, dy: 0 }, hcenter: { dx: area.x + area.width / 2 - (r.x + r.width / 2), dy: 0 }, right: { dx: area.x + area.width - (r.x + r.width), dy: 0 },
      top: { dx: 0, dy: area.y - r.y }, vcenter: { dx: 0, dy: area.y + area.height / 2 - (r.y + r.height / 2) }, bottom: { dx: 0, dy: area.y + area.height - (r.y + r.height) },
    })[mode];
    const moves = new Map(bs.map(({ l, r }) => [l.id, delta(r)]));
    patch([...moves.keys()], (l) => ({ x: Math.round(l.x + moves.get(l.id)!.dx), y: Math.round(l.y + moves.get(l.id)!.dy) }));
  };
  const distribute = (axis: 'x' | 'y') => {
    const bs = bounds().sort((a, b) => (axis === 'x' ? a.r.x - b.r.x : a.r.y - b.r.y));
    if (bs.length < 3) return;
    const dim = axis === 'x' ? 'width' : 'height';
    const start = bs[0].r[axis], end = bs.at(-1)!.r[axis] + bs.at(-1)!.r[dim];
    const gap = (end - start - bs.reduce((s, b) => s + b.r[dim], 0)) / (bs.length - 1);
    let pos = start;
    const moves = new Map(bs.map(({ l, r }) => { const d = pos - r[axis]; pos += r[dim] + gap; return [l.id, d]; }));
    patch([...moves.keys()], (l) => ({ [axis]: Math.round(l[axis] + moves.get(l.id)!) }));
  };

  // ---- saving (autosave with version check)
  const first = useRef(true);
  const save = useCallback(async () => {
    const stage = stageRef.current;
    if (!stage || !editable) return;
    setStatus('saving');
    const thumbnail = snapshot(stage, { mimeType: 'image/jpeg', quality: 0.7, pixelRatio: 360 / Math.max(W, H) / scale });
    try {
      const r = await api<Design>('PUT', `/designs/${design.id}`, { version: version.current, name: name.trim() || 'Untitled', width: W, height: H, document: doc, thumbnail });
      version.current = r.version;
      setStatus('saved');
    } catch (e) { setStatus(e instanceof ApiError && e.status === 409 ? 'conflict' : 'error'); }
  }, [doc, name, W, H, scale, editable, design.id]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (status === 'conflict') return;
    setStatus('dirty');
    const t = setTimeout(save, 1200);
    return () => clearTimeout(t);
  }, [doc, name, W, H]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (status === 'dirty' || status === 'saving') e.preventDefault(); };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [status]);

  // ---- export
  const exportImage = async (type: 'png' | 'jpeg', mult: number) => {
    setSelected([]); setGuides({});
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(r));
    const url = fullSize(stageRef.current!, W, H, mult, { mimeType: `image/${type}`, quality: 0.95 });
    const a = Object.assign(document.createElement('a'), { href: url, download: `${(name || 'design').replace(/[^\w\- ]/g, '').replace(/\s+/g, ' ').trim()}-${W * mult}x${H * mult}.${type === 'jpeg' ? 'jpg' : 'png'}` });
    a.click();
  };
  const maxMult = Math.max(1, Math.floor(8000 / Math.max(W, H)));
  // The full-size image Meta campaigns use (the server cannot render the layer document itself).
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [adMsg, setAdMsg] = useState(params.get('ads') ? 'Check the design, then click “Save for ads”.' : '');
  const saveForAds = async () => {
    setSelected([]); setGuides({}); setAdMsg('Saving…');
    if (status !== 'saved') await save();
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(r));
    try {
      await api('PUT', `/designs/${design.id}/ad-image`, { image: fullSize(stageRef.current!, W, H, 1, { mimeType: 'image/jpeg', quality: 0.92 }) });
      setAdMsg(`Saved for ads at ${new Date().toLocaleTimeString()}`);
      const back = params.get('back');
      if (back?.startsWith('/campaigns/') || back?.startsWith('/calendar')) navigate(back);
    } catch (e) { setAdMsg((e as Error).message); }
  };

  // ---- keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); (e.shiftKey ? redo : undo)(); return; }
      if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
      if (!editable) return;
      if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); setSelected(doc.layers.filter((l) => !l.locked).map((l) => l.id)); return; }
      if (e.key === 'Escape') return setSelected([]);
      if (!sel.length) { if (mod && e.key.toLowerCase() === 'v' && clipboard.current.length) duplicate(clipboard.current, 40); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(); }
      else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicate(); }
      else if (mod && e.key.toLowerCase() === 'c') clipboard.current = sel;
      else if (mod && e.key.toLowerCase() === 'v' && clipboard.current.length) duplicate(clipboard.current, 40);
      else if (e.key.startsWith('Arrow')) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1, [dx, dy] = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key] ?? [0, 0];
        patch(selected, (l) => (l.locked ? {} : { x: l.x + dx, y: l.y + dy }), 'nudge');
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  // ---- inserting elements
  const S = Math.min(W, H);
  const brand = business?.brand;
  const primary = brandColors[0] ?? '#7C5CFF', accent = brandColors[1] ?? '#FFC400';
  const ink = contrastText(doc.background.color);
  const addText = (kind: 'heading' | 'sub' | 'body') => {
    const fs = Math.round(S * { heading: 0.09, sub: 0.05, body: 0.032 }[kind]);
    add([{ id: newId(), type: 'text', name: { heading: 'Heading', sub: 'Subheading', body: 'Body text' }[kind], text: { heading: 'Your headline', sub: 'A short subheading', body: 'Add a description of the product or offer.' }[kind],
      x: W * 0.1, y: H / 2 - fs / 2, width: W * 0.8, height: fs * 1.2, fontSize: fs, fontFamily: (kind === 'body' ? brand?.bodyFont : brand?.headingFont) || 'Inter',
      fontWeight: kind === 'body' ? 'normal' : 'bold', fill: ink, align: 'center', lineHeight: kind === 'body' ? 1.35 : 1.1 }]);
  };
  const addShape = (shape: Layer['shape']) => {
    const s = S * 0.3;
    add([{ id: newId(), type: 'shape', name: shape![0].toUpperCase() + shape!.slice(1), shape, x: W / 2 - s / 2, y: H / 2 - (shape === 'line' ? 4 : s / 2), width: s, height: shape === 'line' ? 8 : s, fill: primary, cornerRadius: shape === 'rect' ? 0 : undefined }]);
  };
  const addImage = async (assetId: string, name = 'Image') => {
    const img = await loadImage(assetUrl(assetId)!).catch(() => null);
    const w = W * 0.5, h = img ? w * (img.height / img.width) : w;
    add([{ id: newId(), type: 'image', name, assetId, fit: 'cover', x: (W - w) / 2, y: (H - h) / 2, width: w, height: h }]);
  };
  const upload = async (file?: File) => {
    if (!file) return;
    try { const a = await uploadImage(design.businessId, 'image', file); await assets.reload(); addImage(a.id, file.name.replace(/\.\w+$/, '')); }
    catch (e) { alert((e as Error).message); }
  };
  const applyLayout = (layoutId: string, product: Product | null) => {
    if (!business || (doc.layers.length && !confirm('Replace the current design with this layout? You can undo this.'))) return;
    update(() => LAYOUTS.find((l) => l.id === layoutId)!.build({ width: W, height: H, business, product }));
    setSelected([]);
  };

  const statusText = { saved: 'All changes saved', dirty: 'Unsaved changes…', saving: 'Saving…', error: 'Save failed — retrying on next change', conflict: 'Changed elsewhere — reload the page' }[status];

  return (
    <div className="editor">
      {adapting && <AdaptDialog kind="image" width={W} height={H} onClose={() => setAdapting(false)} onAdapt={async (g) => {
        const layers = adaptLayers(doc.layers, size, g[0], unionSafe(g));
        const d = await api<{ id: string }>('POST', `/businesses/${design.businessId}/designs`, {
          name: `${name} · ${g.map((p) => p.label).join(', ')}`.slice(0, 120), width: g[0].width, height: g[0].height, document: { ...doc, layers }, productId: design.productId });
        const n = newOverlaps(doc.layers, layers);
        return { href: `/studio/design/${d.id}`, warning: n ? `${n} text element${n > 1 ? 's' : ''} overlap: check the layout` : undefined };
      }} />}
      <div className="editor-bar">
        <Link to="/studio/design" className="btn ghost" aria-label="Back to designs">←</Link>
        <input className="name-input" value={name} onChange={(e) => setName(e.target.value)} disabled={!editable} maxLength={120} aria-label="Design name" />
        <span className={`save-status ${status}`} role="status">{editable ? statusText : 'Read only'}</span>
        <div className="push row">
          {editable && <><button className="btn ghost" onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)">↶ Undo</button>
            <button className="btn ghost" onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Shift+Z)">↷ Redo</button></>}
          <div className="zoom">
            <button className="btn ghost" onClick={() => setZoom(Math.max(0.05, scale / 1.25))} aria-label="Zoom out">−</button>
            <button className="btn ghost" onClick={() => setZoom('fit')}>{Math.round(scale * 100)}%</button>
            <button className="btn ghost" onClick={() => setZoom(Math.min(4, scale * 1.25))} aria-label="Zoom in">+</button>
          </div>
          <SafeZonePicker width={W} height={H} value={safeId} onChange={setSafeId} />
          {editable && <button className="btn" onClick={() => setAdapting(true)}>Adapt to platforms</button>}
          {editable && <button className="btn" onClick={saveForAds} title="Store this design at full size for Meta campaigns">Save for ads</button>}
          {adMsg && <small className="muted" role="status">{adMsg}</small>}
          <details className="menu">
            <summary className="btn primary">Export</summary>
            <div className="menu-list">
              {[1, 2, 3].filter((m) => m <= maxMult).map((m) => (
                <div key={m} className="row"><span className="muted">{W * m}×{H * m}</span>
                  <button className="btn ghost" onClick={() => exportImage('png', m)}>PNG</button>
                  <button className="btn ghost" onClick={() => exportImage('jpeg', m)}>JPG</button></div>
              ))}
            </div>
          </details>
        </div>
      </div>

      <div className="editor-body">
        {editable && (
          <aside className="panel left">
            <div className="tabs small">{(['add', 'layers', 'layouts'] as const).map((t) => <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>)}</div>
            {tab === 'add' && <>
              <Section title="Text">
                <button className="btn block" onClick={() => addText('heading')}><b>Add heading</b></button>
                <button className="btn block" onClick={() => addText('sub')}>Add subheading</button>
                <button className="btn block" onClick={() => addText('body')}><small>Add body text</small></button>
              </Section>
              <Section title="Products">
                {!products.length && <small className="muted">No products. <Link to={`/businesses/${design.businessId}/products`}>Add products</Link></small>}
                {products.map((p) => (
                  <button key={p.id} className="btn block product-pick" onClick={() => business && add(productElements({ width: W, height: H, business, product: p }, doc.background.color))}>
                    {p.imageAssetId && <img src={assetUrl(p.imageAssetId)} alt="" />}<span>{p.name}</span>
                  </button>
                ))}
              </Section>
              <Section title="Price tags & labels">
                <div className="grid-4">{(['burst', 'circle', 'rounded', 'ribbon'] as const).map((s) => (
                  <button key={s} className="btn" onClick={() => { const z = S * 0.25; add([{ id: newId(), type: 'badge', name: 'Price tag', shape: s, x: W / 2 - z / 2, y: H / 2 - z / 2, width: s === 'ribbon' ? z * 1.9 : z, height: s === 'ribbon' ? z * 0.62 : z, fill: accent, textColor: contrastText(accent), fontFamily: brand?.headingFont || 'Inter', top: 'ONLY', main: '99.99', bottom: s === 'ribbon' ? '' : 'was 129.99', strikeBottom: true }]); }}>{s}</button>
                ))}</div>
                <button className="btn block" onClick={() => { const h = S * 0.1, w = S * 0.45; add([
                  { id: newId(), type: 'shape', name: 'Button', shape: 'rect', x: (W - w) / 2, y: H * 0.8, width: w, height: h, cornerRadius: h / 2, fill: accent },
                  { id: newId(), type: 'text', name: 'Button text', text: business?.adPreferences.ctas?.[0] || 'Shop now', x: (W - w) / 2, y: H * 0.8 + h * 0.3, width: w, height: h * 0.4, fontSize: Math.round(h * 0.4), fontWeight: 'bold', fill: contrastText(accent), align: 'center', uppercase: true, fontFamily: brand?.bodyFont || 'Inter', lineHeight: 1 }]); }}>Call-to-action button</button>
              </Section>
              <Section title="Shapes">
                <div className="grid-4">{(['rect', 'ellipse', 'triangle', 'star', 'line'] as const).map((s) => <button key={s} className="btn" onClick={() => addShape(s)}>{s}</button>)}</div>
              </Section>
              <Section title="Icons">
                <div className="grid-6">{Object.entries(ICONS).map(([k, ic]) => (
                  <button key={k} className="btn icon-btn" title={ic.label} aria-label={ic.label} onClick={() => { const z = S * 0.1; add([{ id: newId(), type: 'icon', name: ic.label, icon: k, x: W / 2 - z / 2, y: H / 2 - z / 2, width: z, height: z, fill: ink, filled: !!ic.fillable }]); }}>
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={ic.d} /></svg>
                  </button>
                ))}</div>
              </Section>
              <Section title="Images">
                <div className="row">
                  <label className="btn">Upload<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} /></label>
                  {business?.logoAssetId && <button className="btn" onClick={() => addImage(business.logoAssetId!, 'Logo').then(() => {})}>Add logo</button>}
                </div>
                <div className="asset-grid">{assets.data?.map((a) => <button key={a.id} className="asset" title={a.filename} onClick={() => addImage(a.id, a.filename.replace(/\.\w+$/, ''))}><img src={assetUrl(a.id)} alt={a.filename} /></button>)}</div>
              </Section>
            </>}
            {tab === 'layers' && <LayersPanel doc={doc} selected={selected} setSelected={setSelected} patch={patch} reorderTo={(ids, dir) => { setSelected(ids); reorder(dir, ids); }} />}
            {tab === 'layouts' && business && <LayoutsPanel W={W} H={H} business={business} products={products} onPick={applyLayout} />}
          </aside>
        )}

        <div className="canvas-area" ref={areaRef} onMouseDown={(e) => { if (e.target === e.currentTarget) setSelected([]); }}>
          <div className="canvas-wrap" style={{ width: W * scale, height: H * scale }}>
            {safeOf(safeId) && <SafeZone safe={safeOf(safeId)!} />}
            <DesignStage doc={doc} width={W} height={H} scale={scale} stageRef={stageRef} epoch={epoch} editable={editable}
              onBackground={() => setSelected([])}
              onLayerDown={(lid, e) => {
                const shift = (e.evt as MouseEvent).shiftKey;
                setSelected((s) => (shift ? (s.includes(lid) ? s.filter((x) => x !== lid) : [...s, lid]) : s.includes(lid) ? s : [lid]));
              }}
              onLayerChange={(lid, p) => { setGuides({}); patch([lid], p); }}
              onLayerDblClick={(lid) => { if (doc.layers.find((l) => l.id === lid)?.type === 'text') { setSelected([lid]); setTimeout(() => textRef.current?.focus()); } }}
              onDragMove={onDragMove}>
              {guides.v != null && <Line name="ui" points={[guides.v, 0, guides.v, H]} stroke="#ff3ea5" strokeWidth={1 / scale} listening={false} />}
              {guides.h != null && <Line name="ui" points={[0, guides.h, W, guides.h]} stroke="#ff3ea5" strokeWidth={1 / scale} listening={false} />}
              {editable && <Transformer ref={trRef} name="ui" rotateEnabled keepRatio={false} shouldOverdrawWholeArea={selected.length > 1}
                anchorSize={9} borderStroke="#7c5cff" anchorStroke="#7c5cff" rotationSnaps={[0, 45, 90, 135, 180, 225, 270, 315]}
                boundBoxFunc={(o, n) => (n.width < 5 || n.height < 5 ? o : n)} onTransformEnd={syncNodes} onDragEnd={syncNodes} />}
            </DesignStage>
          </div>
        </div>

        <aside className="panel right">
          <Section title="Automatic checks"><QualityReport report={report} onPick={(lid) => setSelected([lid])} /></Section>
          {!editable ? <p className="muted">You can view and export this design. Editing requires the editor role.</p>
            : one ? <LayerProps l={one} patch={(p, key) => patch([one.id], p, key)} brandColors={brandColors} textRef={textRef} onAssetAdded={assets.reload} />
            : sel.length > 1 ? <Section title={`${sel.length} layers selected`}><p className="muted small">Shift-click to add or remove layers. Drag the box to move them together.</p></Section>
            : <CanvasProps doc={doc} update={update} size={size} setSize={setSize} brandColors={brandColors} assets={assets.data ?? []} />}
          {editable && sel.length > 0 && <>
            <Section title={sel.length > 1 ? 'Align selection' : 'Align to canvas'}>
              <div className="grid-6">
                {([['left', '⇤'], ['hcenter', '↔'], ['right', '⇥'], ['top', '⤒'], ['vcenter', '↕'], ['bottom', '⤓']] as const).map(([m, icon]) => <button key={m} className="btn" title={`Align ${m}`} aria-label={`Align ${m}`} onClick={() => align(m)}>{icon}</button>)}
              </div>
              {sel.length > 2 && <div className="row"><button className="btn" onClick={() => distribute('x')}>Space horizontally</button><button className="btn" onClick={() => distribute('y')}>Space vertically</button></div>}
            </Section>
            <Section title="Arrange">
              <div className="row wrap">
                <button className="btn" onClick={() => reorder('top')}>To front</button><button className="btn" onClick={() => reorder(1)}>Forward</button>
                <button className="btn" onClick={() => reorder(-1)}>Backward</button><button className="btn" onClick={() => reorder('bottom')}>To back</button>
              </div>
              <div className="row wrap">
                <button className="btn" onClick={() => duplicate()}>Duplicate</button>
                <button className="btn" onClick={() => patch(selected, (l) => ({ locked: !l.locked }))}>{sel.every((l) => l.locked) ? 'Unlock' : 'Lock'}</button>
                <button className="btn danger" onClick={remove}>Delete</button>
              </div>
            </Section>
          </>}
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- panels
const Section = ({ title, children }: { title: string; children: ReactNode }) => <section className="ed-section"><h4>{title}</h4>{children}</section>;

function Num({ label, value, onChange, step = 1, min, max }: { label: string; value: number | undefined; onChange: (v: number) => void; step?: number; min?: number; max?: number }) {
  return <label className="num">{label}<input type="number" value={value === undefined ? '' : Math.round(value * 100) / 100} step={step} min={min} max={max}
    onChange={(e) => { const v = parseFloat(e.target.value); if (!Number.isNaN(v)) onChange(min !== undefined || max !== undefined ? Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)) : v); }} /></label>;
}
function Slider({ label, value, onChange, min, max, step }: { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step: number }) {
  return <label className="slider">{label}<input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(parseFloat(e.target.value))} /></label>;
}
function ColorField({ label, value, onChange, brandColors }: { label: string; value?: string; onChange: (v: string) => void; brandColors: string[] }) {
  const v = value && value !== 'transparent' ? value.slice(0, 7) : '#000000';
  return (
    <div className="color-field">
      <span>{label}</span>
      <div className="row">
        <input type="color" value={v} onChange={(e) => onChange(e.target.value.toUpperCase())} aria-label={label} />
        <input className="hex" value={value ?? ''} onChange={(e) => /^#[0-9a-fA-F]{6}$/.test(e.target.value) && onChange(e.target.value.toUpperCase())} aria-label={`${label} hex`} maxLength={7} />
        {[...brandColors, '#FFFFFF', '#111111'].map((c) => <button key={c} className="swatch-btn" style={{ background: c }} title={c} aria-label={`Use ${c}`} onClick={() => onChange(c)} />)}
      </div>
    </div>
  );
}

function LayerProps({ l, patch, brandColors, textRef, onAssetAdded }: { l: Layer; patch: (p: Partial<Layer>, key?: string) => void; brandColors: string[]; textRef: React.RefObject<HTMLTextAreaElement | null>; onAssetAdded: () => void }) {
  const [cutting, setCutting] = useState('');
  const removeBg = async () => {
    setCutting('Removing background…');
    try {
      const a = await api<Asset>('POST', `/assets/${l.assetId}/cutout`);
      if (a.id !== l.assetId) patch({ assetId: a.id, fit: 'contain' });
      onAssetAdded(); setCutting('');
    } catch (e) { setCutting((e as Error).message); }
  };
  const k = (field: string) => `${l.id}:${field}`;
  const set = (field: keyof Layer) => (v: any) => patch({ [field]: v }, k(field));
  return <>
    <Section title={({ text: 'Text', image: 'Image', shape: 'Shape', icon: 'Icon', badge: 'Price tag' } as const)[l.type]}>
      <label>Layer name<input value={l.name ?? ''} maxLength={80} onChange={(e) => set('name')(e.target.value)} /></label>
      <div className="grid-2c">
        <Num label="X" value={l.x} onChange={set('x')} /><Num label="Y" value={l.y} onChange={set('y')} />
        <Num label="Width" value={l.width} onChange={set('width')} min={1} /><Num label="Height" value={l.height} onChange={set('height')} min={1} />
        <Num label="Rotation" value={l.rotation ?? 0} onChange={set('rotation')} min={-360} max={360} />
        <Num label="Opacity %" value={Math.round((l.opacity ?? 1) * 100)} onChange={(v) => set('opacity')(v / 100)} min={0} max={100} />
      </div>
    </Section>

    {l.type === 'text' && <Section title="Typography">
      <label>Text<textarea ref={textRef} rows={3} value={l.text ?? ''} maxLength={2000} onChange={(e) => set('text')(e.target.value)} /></label>
      <FontField value={l.fontFamily} onChange={set('fontFamily')} />
      <div className="grid-2c">
        <Num label="Size" value={l.fontSize} onChange={set('fontSize')} min={1} max={2000} />
        <Num label="Line height" value={l.lineHeight ?? 1.1} step={0.05} onChange={set('lineHeight')} min={0.5} max={3} />
        <Num label="Letter spacing" value={l.letterSpacing ?? 0} onChange={set('letterSpacing')} min={-50} max={200} />
      </div>
      <div className="row wrap toggles">
        <button className={`btn ${l.fontWeight === 'bold' ? 'on' : ''}`} onClick={() => patch({ fontWeight: l.fontWeight === 'bold' ? 'normal' : 'bold' })} aria-pressed={l.fontWeight === 'bold'}><b>B</b></button>
        <button className={`btn ${l.italic ? 'on' : ''}`} onClick={() => patch({ italic: !l.italic })} aria-pressed={!!l.italic}><i>I</i></button>
        <button className={`btn ${l.uppercase ? 'on' : ''}`} onClick={() => patch({ uppercase: !l.uppercase })} aria-pressed={!!l.uppercase}>AA</button>
        {(['left', 'center', 'right'] as const).map((a) => <button key={a} className={`btn ${(l.align ?? 'left') === a ? 'on' : ''}`} onClick={() => patch({ align: a })} aria-pressed={(l.align ?? 'left') === a}>{a}</button>)}
      </div>
      <ColorField label="Colour" value={l.fill} onChange={set('fill')} brandColors={brandColors} />
      <ColorField label="Outline" value={l.strokeColor} onChange={set('strokeColor')} brandColors={brandColors} />
      <Slider label={`Outline width ${l.strokeWidth ?? 0}`} value={l.strokeWidth ?? 0} min={0} max={20} step={0.5} onChange={set('strokeWidth')} />
    </Section>}

    {l.type === 'image' && <Section title="Image">
      <div className="row toggles">
        {(['cover', 'contain'] as const).map((f) => <button key={f} className={`btn ${(l.fit ?? 'cover') === f ? 'on' : ''}`} onClick={() => patch({ fit: f })}>{f === 'cover' ? 'Fill & crop' : 'Fit whole image'}</button>)}
        <button className={`btn ${l.flipX ? 'on' : ''}`} onClick={() => patch({ flipX: !l.flipX })}>Flip</button>
      </div>
      <button className="btn block" disabled={!!cutting && cutting.endsWith('…')} onClick={removeBg}>Remove background</button>
      {cutting && <small className="muted" role="status">{cutting}</small>}
      {(l.fit ?? 'cover') === 'cover' && <>
        <Slider label="Crop zoom" value={l.cropZoom ?? 1} min={1} max={5} step={0.05} onChange={set('cropZoom')} />
        <Slider label="Crop position ←→" value={l.cropX ?? 0.5} min={0} max={1} step={0.01} onChange={set('cropX')} />
        <Slider label="Crop position ↑↓" value={l.cropY ?? 0.5} min={0} max={1} step={0.01} onChange={set('cropY')} />
        <Slider label="Corner radius" value={l.cornerRadius ?? 0} min={0} max={Math.min(l.width, l.height) / 2} step={1} onChange={set('cornerRadius')} />
      </>}
      <h5>Colour adjustments</h5>
      <Slider label="Brightness" value={l.brightness ?? 0} min={-0.5} max={0.5} step={0.01} onChange={set('brightness')} />
      <Slider label="Contrast" value={l.contrast ?? 0} min={-50} max={50} step={1} onChange={set('contrast')} />
      <Slider label="Saturation" value={l.saturation ?? 0} min={-2} max={2} step={0.05} onChange={set('saturation')} />
      <button className="btn ghost" onClick={() => patch({ brightness: 0, contrast: 0, saturation: 0 })}>Reset adjustments</button>
    </Section>}

    {(l.type === 'shape' || l.type === 'badge') && <Section title={l.type === 'badge' ? 'Price tag' : 'Fill'}>
      {l.type === 'badge' && <>
        <label>Shape<select value={l.shape} onChange={(e) => patch({ shape: e.target.value as Layer['shape'] })}>{['burst', 'circle', 'rounded', 'ribbon'].map((s) => <option key={s}>{s}</option>)}</select></label>
        <label>Top line<input value={l.top ?? ''} maxLength={60} onChange={(e) => set('top')(e.target.value)} placeholder="ONLY" /></label>
        <label>Main (price or %)<input value={l.main ?? ''} maxLength={60} onChange={(e) => set('main')(e.target.value)} /></label>
        <label>Bottom line<input value={l.bottom ?? ''} maxLength={60} onChange={(e) => set('bottom')(e.target.value)} placeholder="was 129.99" /></label>
        <label className="check"><input type="checkbox" checked={!!l.strikeBottom} onChange={(e) => patch({ strikeBottom: e.target.checked })} />Strike through bottom line (old price)</label>
        <FontField value={l.fontFamily} onChange={set('fontFamily')} />
        <ColorField label="Text colour" value={l.textColor} onChange={set('textColor')} brandColors={brandColors} />
      </>}
      <ColorField label="Fill" value={l.fill} onChange={set('fill')} brandColors={brandColors} />
      <label className="check"><input type="checkbox" checked={!!l.fill2} onChange={(e) => patch({ fill2: e.target.checked ? '#000000' : undefined })} />Gradient</label>
      {l.fill2 && <><ColorField label="Gradient end" value={l.fill2} onChange={set('fill2')} brandColors={brandColors} />
        <Slider label={`Angle ${l.gradientAngle ?? 180}°`} value={l.gradientAngle ?? 180} min={0} max={360} step={5} onChange={set('gradientAngle')} /></>}
      {l.type === 'shape' && l.shape === 'rect' && <Slider label="Corner radius" value={l.cornerRadius ?? 0} min={0} max={Math.min(l.width, l.height) / 2} step={1} onChange={set('cornerRadius')} />}
      <ColorField label="Border" value={l.strokeColor} onChange={set('strokeColor')} brandColors={brandColors} />
      <Slider label={`Border width ${l.strokeWidth ?? 0}`} value={l.strokeWidth ?? 0} min={0} max={40} step={1} onChange={set('strokeWidth')} />
    </Section>}

    {l.type === 'icon' && <Section title="Icon">
      <ColorField label="Colour" value={l.fill} onChange={set('fill')} brandColors={brandColors} />
      <Slider label="Line weight" value={l.strokeWidth || 2} min={0.5} max={4} step={0.25} onChange={set('strokeWidth')} />
      {ICONS[l.icon ?? '']?.fillable && <label className="check"><input type="checkbox" checked={!!l.filled} onChange={(e) => patch({ filled: e.target.checked })} />Filled</label>}
    </Section>}

    <Section title="Shadow">
      <Slider label={`Blur ${l.shadowBlur ?? 0}`} value={l.shadowBlur ?? 0} min={0} max={150} step={1} onChange={(v) => patch({ shadowBlur: v, shadowColor: l.shadowColor ?? '#000000', shadowOpacity: l.shadowOpacity ?? 0.4 }, k('shadowBlur'))} />
      <Slider label={`Offset ${l.shadowOffsetY ?? 0}`} value={l.shadowOffsetY ?? 0} min={-100} max={100} step={1} onChange={set('shadowOffsetY')} />
      <Slider label={`Opacity ${Math.round((l.shadowOpacity ?? 0.4) * 100)}%`} value={l.shadowOpacity ?? 0.4} min={0} max={1} step={0.05} onChange={set('shadowOpacity')} />
      <ColorField label="Shadow colour" value={l.shadowColor} onChange={set('shadowColor')} brandColors={brandColors} />
    </Section>
  </>;
}

function FontField({ value, onChange }: { value?: string; onChange: (v: string) => void }) {
  return <label>Font<input list="editor-fonts" value={value ?? ''} maxLength={60} onChange={(e) => onChange(e.target.value)} />
    <datalist id="editor-fonts">{FONTS.map((f) => <option key={f} value={f} />)}</datalist></label>;
}

function CanvasProps({ doc, update, size, setSize, brandColors, assets }: {
  doc: Doc; update: (fn: (d: Doc) => Doc, key?: string) => void; size: { width: number; height: number };
  setSize: (s: { width: number; height: number }) => void; brandColors: string[]; assets: Asset[];
}) {
  const bg = doc.background;
  const setBg = (p: Partial<Doc['background']>, key = '') => update((d) => ({ ...d, background: { ...d.background, ...p } }), key && `bg:${key}`);
  const fmt = FORMATS.find((f) => f.width === size.width && f.height === size.height)?.id ?? 'custom';
  return <>
    <Section title="Canvas size">
      <select value={fmt} onChange={(e) => { const f = FORMATS.find((x) => x.id === e.target.value); if (f) setSize({ width: f.width, height: f.height }); }} aria-label="Format">
        {FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label} — {f.width}×{f.height}</option>)}
        {fmt === 'custom' && <option value="custom">Custom</option>}
      </select>
      <div className="grid-2c">
        <Num label="Width" value={size.width} min={100} max={8000} onChange={(v) => setSize({ ...size, width: Math.round(v) })} />
        <Num label="Height" value={size.height} min={100} max={8000} onChange={(v) => setSize({ ...size, height: Math.round(v) })} />
      </div>
      <small className="muted">Changing size keeps elements where they are. Use “Adapt to platforms” for resized copies with the layout refitted.</small>
    </Section>
    <Section title="Background">
      <div className="row toggles">{(['solid', 'linear', 'radial'] as const).map((t) => <button key={t} className={`btn ${bg.type === t ? 'on' : ''}`} onClick={() => setBg({ type: t, color2: bg.color2 ?? '#000000' })}>{t === 'solid' ? 'Solid' : t === 'linear' ? 'Gradient' : 'Radial'}</button>)}</div>
      <ColorField label="Colour" value={bg.color} onChange={(v) => setBg({ color: v }, 'color')} brandColors={brandColors} />
      {bg.type !== 'solid' && <ColorField label="Second colour" value={bg.color2} onChange={(v) => setBg({ color2: v }, 'color2')} brandColors={brandColors} />}
      {bg.type === 'linear' && <Slider label={`Angle ${bg.angle ?? 180}°`} value={bg.angle ?? 180} min={0} max={360} step={5} onChange={(v) => setBg({ angle: v }, 'angle')} />}
      <h5>Background photo</h5>
      <div className="asset-grid">
        {assets.map((a) => <button key={a.id} className={`asset ${bg.assetId === a.id ? 'on' : ''}`} title={a.filename} onClick={() => setBg({ assetId: a.id, productBox: undefined })}><img src={assetUrl(a.id)} alt={a.filename} /></button>)}
      </div>
      {bg.assetId && <>
        <Slider label={`Darken ${Math.round((bg.overlay ?? 0) * 100)}%`} value={bg.overlay ?? 0} min={0} max={0.9} step={0.05} onChange={(v) => setBg({ overlay: v }, 'overlay')} />
        <button className="btn ghost" onClick={() => setBg({ assetId: null, productBox: undefined })}>Remove photo</button>
      </>}
    </Section>
    <Section title="Tips">
      <p className="muted small">Double-click text to edit it. Shift-click to select several layers. Drag near the centre or edges to snap (hold Alt to disable). Ctrl+Z undo, Ctrl+D duplicate, arrows nudge, Delete removes.</p>
    </Section>
  </>;
}

function LayersPanel({ doc, selected, setSelected, patch, reorderTo }: {
  doc: Doc; selected: string[]; setSelected: (ids: string[]) => void;
  patch: (ids: string[], p: Partial<Layer> | ((l: Layer) => Partial<Layer>)) => void; reorderTo: (ids: string[], dir: 1 | -1) => void;
}) {
  if (!doc.layers.length) return <p className="muted small">No layers yet. Add text, products or shapes from the Add tab.</p>;
  return (
    <ul className="layers">
      {[...doc.layers].reverse().map((l) => (
        <li key={l.id} className={selected.includes(l.id) ? 'on' : ''}>
          <button className="layer-name" onClick={(e) => setSelected(e.shiftKey ? [...selected, l.id] : [l.id])}>
            <span className="muted">{({ text: 'T', image: '▣', shape: '◆', icon: '★', badge: '%' } as const)[l.type]}</span>
            {l.name || (l.type === 'text' ? l.text?.slice(0, 24) : l.type)}
          </button>
          <button className="btn ghost tiny" title={l.visible === false ? 'Show' : 'Hide'} aria-label={l.visible === false ? 'Show layer' : 'Hide layer'} onClick={() => patch([l.id], { visible: l.visible === false })}>{l.visible === false ? '◌' : '●'}</button>
          <button className="btn ghost tiny" title={l.locked ? 'Unlock' : 'Lock'} aria-label={l.locked ? 'Unlock layer' : 'Lock layer'} onClick={() => patch([l.id], { locked: !l.locked })}>{l.locked ? '🔒' : '🔓'}</button>
          <button className="btn ghost tiny" aria-label="Move up" onClick={() => reorderTo([l.id], 1)}>▲</button>
          <button className="btn ghost tiny" aria-label="Move down" onClick={() => reorderTo([l.id], -1)}>▼</button>
        </li>
      ))}
    </ul>
  );
}

function LayoutsPanel({ W, H, business, products, onPick }: { W: number; H: number; business: Business; products: Product[]; onPick: (layout: string, p: Product | null) => void }) {
  const [pid, setPid] = useState(products[0]?.id ?? '');
  const product = products.find((p) => p.id === pid) ?? null;
  return <>
    <label>Product<select value={pid} onChange={(e) => setPid(e.target.value)}><option value="">No product</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <p className="muted small">Replaces the canvas with a brand layout. Undo brings your design back.</p>
    <div className="layout-grid">{LAYOUTS.map((l) => <LayoutCard key={`${l.id}-${pid}`} label={l.label} doc={l.build({ width: W, height: H, business, product })} W={W} H={H} onClick={() => onPick(l.id, product)} size={130} />)}</div>
  </>;
}

export function LayoutCard({ label, doc, W, H, onClick, size }: { label: string; doc: Doc; W: number; H: number; onClick: () => void; size: number }) {
  return (
    <button className="layout-card" onClick={onClick} aria-label={`Use layout ${label}`}>
      <div className="layout-thumb" style={{ width: size, height: size }}><DesignPreview doc={doc} width={W} height={H} maxSize={size} /></div>
      <span>{label}</span>
    </button>
  );
}
