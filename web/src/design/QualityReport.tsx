import { useEffect, useState, type RefObject } from 'react';
import type Konva from 'konva';
import type { Business, Product } from '../api.ts';
import { assetUrl } from '../ui.tsx';
import { coverCrop, loadImage, useFonts } from './render.tsx';
import { findIssues, type Drawn, type Issue, type Rect } from './checks.ts';
import { docFonts, type Doc } from './types.ts';

type Report = { issues: Issue[]; unchecked: string[] } | { failed: true } | null; // null: still checking

/** Measures the design as drawn on `stage`. */
function inspect(stage: Konva.Stage, doc: Doc, W: number, H: number, bg: HTMLImageElement | null, product: Product | null, currency: string): Report {
  const layers = doc.layers.filter((l) => l.visible !== false && (l.opacity ?? 1) > 0), rects = new Map<string, Rect>(), split = new Set<string>(), behind = new Map<string, number[][]>();
  const group = (id: string) => stage.findOne(`#${id}`) as Konva.Group;
  const outline = (id: string, x: number, y: number, w: number, h: number): Rect => {
    const t = group(id).getTransform(), ps = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]].map(([px, py]) => t.point({ x: px, y: py }));
    const [xs, ys] = [ps.map((p) => p.x), ps.map((p) => p.y)];
    return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  };
  for (const l of layers) {
    let box = [0, 0, l.width, l.height];
    if (l.type === 'text') {
      const node = group(l.id).findOne('Text') as Konva.Text, w = Math.min(node.getTextWidth(), l.width);
      box = [l.align === 'center' ? (l.width - w) / 2 : l.align === 'right' ? l.width - w : 0, 0, w, node.height()];
      const count = (t: string) => t.split(/\s+/).filter(Boolean).length;
      if (count(node.textArr.map((a) => a.text).join(' ')) > count(node.text())) split.add(l.id);
    } else if (l.type === 'badge' && l.shape !== 'rounded') box = [l.width * 0.12, l.height * 0.12, l.width * 0.76, l.height * 0.76]; // round tags leave their corners empty
    else if (l.type === 'image' && l.fit === 'contain') {
      const img = group(l.id).findOne('Image');
      if (img) box = [(l.width - img.width()) / 2, (l.height - img.height()) / 2, img.width(), img.height()];
    }
    rects.set(l.id, outline(l.id, box[0], box[1], box[2], box[3]));
  }

  // the poster without its text, small, to see what is behind each line
  const hide = [...stage.find('.ui'), ...layers.filter((l) => l.type === 'text').map((l) => group(l.id))], k = 480 / Math.max(W, H);
  hide.forEach((n) => n.hide());
  let canvas: HTMLCanvasElement;
  try { canvas = stage.toCanvas({ pixelRatio: k / stage.scaleX() }); } finally { hide.forEach((n) => n.show()); }
  const g = canvas.getContext('2d')!;
  for (const l of layers.filter((x) => x.type === 'text')) {
    const r = rects.get(l.id)!, x = Math.max(0, Math.floor(r.x * k)), y = Math.max(0, Math.floor(r.y * k)), w = Math.min(canvas.width - x, Math.ceil(r.width * k)), h = Math.min(canvas.height - y, Math.ceil(r.height * k));
    if (w < 1 || h < 1) continue;
    const { data } = g.getImageData(x, y, w, h), px: number[][] = [];
    for (let i = 0; i < data.length; i += 4) px.push([data[i], data[i + 1], data[i + 2]]);
    behind.set(l.id, px);
  }

  const products: Drawn['products'] = layers.flatMap((l, i) => (l.type === 'image' && (l.name === 'Product photo' || (product?.imageAssetId && l.assetId === product.imageAssetId)) ? [{ rect: rects.get(l.id)!, above: layers.slice(i + 1).map((x) => x.id) }] : []));
  const painted = doc.background.productBox;
  if (bg && painted) { // the product is part of the AI photo
    const c = coverCrop(bg.width, bg.height, W, H), s = W / c.width;
    products.push({ rect: { x: (painted.left * bg.width - c.x) * s, y: (painted.top * bg.height - c.y) * s, width: painted.width * bg.width * s, height: painted.height * bg.height * s }, above: layers.map((l) => l.id) });
  }
  return { issues: findIssues({ width: W, height: H, layers, rects, split, behind, products, product, currency }),
    unchecked: [...(products.length ? [] : ['whether the product is covered (its position is not known)']), ...(product ? [] : ['prices (no saved product is linked)'])] };
}

/** Checks the design again shortly after every change. */
export function useDesignCheck(stage: RefObject<Konva.Stage | null>, doc: Doc, W: number, H: number, product: Product | null, business: Business | null): Report {
  const epoch = useFonts(docFonts(doc)), currency = business?.currency;
  const [report, setReport] = useState<Report>(null);
  useEffect(() => {
    let live = true;
    setReport(null);
    const t = setTimeout(async () => {
      try {
        const load = (id?: string | null) => (id ? loadImage(assetUrl(id)!) : null);
        const [bg] = await Promise.all([load(doc.background.assetId), ...doc.layers.filter((l) => l.type === 'image').map((l) => load(l.assetId))]);
        await document.fonts.ready;
        await new Promise((r) => setTimeout(r, 100)); // let the canvas draw them
        if (live && stage.current && currency) setReport(inspect(stage.current, doc, W, H, bg, product, currency));
      } catch { if (live) setReport({ failed: true }); }
    }, 600);
    return () => { live = false; clearTimeout(t); };
  }, [doc, W, H, epoch, product, currency]);
  return report;
}

export function QualityReport({ report, onPick }: { report: Report; onPick?: (layerId: string) => void }) {
  if (!report) return <small className="muted" role="status">Checking the design…</small>;
  if ('failed' in report) return <small className="error-text" role="status">Not checked: part of the design did not load.</small>;
  const { issues, unchecked } = report;
  return (
    <div className="quality" role="status">
      {issues.length ? <ul>{issues.map((i, k) => <li key={k}>{i.layerId && onPick ? <button className="linkish" onClick={() => onPick(i.layerId!)}>{i.message}</button> : i.message}</li>)}</ul>
        : <small className="ok-text">✓ No problems found with text fit, readability{unchecked.length < 2 ? `, ${unchecked.length ? (unchecked[0].startsWith('prices') ? 'product visibility' : 'prices') : 'product visibility or prices'}` : ''}.</small>}
      {unchecked.length > 0 && <small className="muted">Not checked: {unchecked.join('; ')}.</small>}
    </div>
  );
}
