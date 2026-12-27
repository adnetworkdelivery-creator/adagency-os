import type { Layer } from './types.ts';
import type { Product } from '../api.ts';
import { nearly, words } from '../../../shared/directions.ts';

// Poster checks on what was really drawn: useDesignCheck (QualityReport.tsx) measures the rendered design, this file judges the numbers.
export type Rect = { x: number; y: number; width: number; height: number };
export type Issue = { layerId?: string; message: string };
export type Drawn = {
  width: number; height: number; layers: Layer[]; // visible layers, bottom first
  rects: Map<string, Rect>; // where each layer's ink is
  split: Set<string>; // text layers with a word broken over two lines
  behind: Map<string, number[][]>; // [r, g, b] samples under each text layer
  products: { rect: Rect; above: string[] }[]; // the product, and the layers drawn over it
  product: Pick<Product, 'name' | 'price' | 'compareAtPrice' | 'offer' | 'description' | 'category'> | null; currency: string;
};

// ---------------------------------------------------------------- contrast (WCAG)
const luminance = (rgb: number[]) => rgb.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
export function contrast(a: number[], b: number[]) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const solid = (c?: string): c is string => !!c && c !== 'transparent' && c.length === 7;

// ---------------------------------------------------------------- prices
// shortcut: a separator followed by three digits is read as thousands, so 3-decimal currencies (KWD, BHD, OMR) need their own rule
const NUMBER = String.raw`\d+(?:[\s.,'’]\d{3})*(?:[.,]\d{1,2})?(?!\d)`;
const amount = (t: string) => {
  const m = /^(.*?)(?:[.,](\d{1,2}))?$/.exec(t.trim())!;
  return Number(`${m[1].replace(/\D/g, '')}.${m[2] ?? 0}`);
};
/** Amounts of money written in `t`, in the business's currency. */
export function moneyIn(t: string, currency: string) {
  const marks = [...new Set((['narrowSymbol', 'symbol', 'code'] as const).map((currencyDisplay) => new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay }).formatToParts(1).find((p) => p.type === 'currency')!.value))]
    .map((s) => s.replace(/[^\p{L}\d]/gu, '\\$&')).join('|');
  return [...t.matchAll(new RegExp(`(?<![\\p{L}\\d])(?:${marks})\\s?(${NUMBER})|(?<![\\p{L}\\d])(${NUMBER})\\s?(?:${marks})(?![\\p{L}\\d])`, 'giu'))].map((m) => ({ written: m[0], value: amount(m[1] ?? m[2]) }));
}
const OFF = /(\d+(?:[.,]\d+)?)\s?%\s?(?:off|discount|korting|less)|(?:save|up to|-)\s?(\d+(?:[.,]\d+)?)\s?%/gi;

const area = (r: Rect) => r.width * r.height;
const shared = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
const label = (l: Layer) => `“${(l.type === 'badge' ? l.main || l.name : l.text || l.name || l.type)!.trim().slice(0, 40)}”`;

export function findIssues(d: Drawn): Issue[] {
  const out: Issue[] = [], canvas = { x: 0, y: 0, width: d.width, height: d.height }, S = Math.min(d.width, d.height);
  const copy = d.layers.filter((l) => (l.type === 'text' && l.text?.trim()) || l.type === 'badge');
  const seen = (l: Layer) => d.rects.get(l.id)!;

  for (const l of copy) {
    const r = seen(l);
    if (shared(r, canvas) < area(r) * 0.985) out.push({ layerId: l.id, message: `${label(l)} runs off the edge of the poster.` });
    if (d.split.has(l.id)) out.push({ layerId: l.id, message: `${label(l)} has a word cut over two lines. Make the box wider or the text smaller.` });
  }
  // turned text has a larger outline than its letters, so only level text is compared
  const level = copy.filter((l) => !l.rotation);
  level.forEach((a, i) => level.slice(i + 1).forEach((b) => {
    if (shared(seen(a), seen(b)) > 0.12 * Math.min(area(seen(a)), area(seen(b)))) out.push({ layerId: b.id, message: `${label(b)} and ${label(a)} overlap.` });
  }));

  for (const l of copy) {
    const inks = (l.type === 'badge' ? [l.textColor ?? '#111111'] : [l.fill ?? '#ffffff', l.fill2]).filter(solid).map(rgb);
    // an outline in the opposite tone keeps letters readable on anything
    if (!inks.length || (l.strokeWidth && solid(l.strokeColor) && inks.every((i) => contrast(i, rgb(l.strokeColor!)) >= 3))) continue;
    const under = l.type === 'badge' ? [l.fill ?? '#cccccc', l.fill2].filter(solid).map(rgb) : d.behind.get(l.id) ?? [];
    const ratios = under.map((u) => Math.min(...inks.map((i) => contrast(i, u)))).sort((a, b) => a - b);
    // WCAG: 4.5 for small text, 3 for large (or bold and nearly large); a shadow behind the letters makes up for some of it
    const need = (l.type === 'badge' || (l.fontSize ?? 48) >= S * (l.fontWeight === 'bold' ? 0.027 : 0.035) ? 3 : 4.5) * (l.shadowBlur && (l.shadowOpacity ?? 0.5) >= 0.5 ? 0.66 : 1);
    const worst = ratios[Math.floor(ratios.length * 0.3)]; // the hardest-to-read third
    if (worst < need) out.push({ layerId: l.id, message: `${label(l)} is hard to read on its background (contrast ${worst.toFixed(1)}, should be ${need.toFixed(1)}).` });
  }

  for (const { rect, above } of d.products) {
    if (shared(rect, canvas) < area(rect) * 0.9) out.push({ message: `Part of the product (${Math.round(100 - (shared(rect, canvas) / area(rect)) * 100)}%) is outside the poster.` });
    const over = d.layers.filter((l) => above.includes(l.id) && (l.opacity ?? 1) >= 0.5 && l.fill !== 'transparent' && l.fill2 !== 'transparent' && !l.fill2?.endsWith('00')).map(seen);
    let hidden = 0;
    for (let i = 0; i < 400; i++) {
      const x = rect.x + (((i % 20) + 0.5) / 20) * rect.width, y = rect.y + ((Math.floor(i / 20) + 0.5) / 20) * rect.height;
      if (over.some((o) => x >= o.x && x <= o.x + o.width && y >= o.y && y <= o.y + o.height)) hidden++;
    }
    if (hidden > 100) out.push({ message: `Text or shapes cover ${Math.round(hidden / 4)}% of the product.` });
  }

  if (d.product) {
    const p = d.product, saved = [p.price, p.compareAtPrice].filter((v) => v != null).map(Number), source = [p.name, p.offer, p.description, p.category].filter(Boolean).join(' \n ');
    const amounts = [...saved, ...(saved.length === 2 ? [saved[1] - saved[0]] : []), ...(source.match(new RegExp(NUMBER, 'g')) ?? []).map(amount)];
    const cut = saved.length === 2 ? (1 - saved[0] / saved[1]) * 100 : NaN, percents = [Math.floor(cut), Math.round(cut), ...[...source.matchAll(/(\d+(?:[.,]\d+)?)\s?%/g)].map((m) => amount(m[1]))];
    const known = new Set(words(source)), name = p.name.toLowerCase(), all = copy.flatMap((l) => [l.text, l.top, l.main, l.bottom]).filter(Boolean).join(' \n ').toLowerCase();
    for (const l of copy) {
      const t = [l.text, l.top, l.main, l.bottom].filter(Boolean).join(' \n ');
      const bare = l.type === 'badge' && new RegExp(`^${NUMBER}$`).test(l.main?.trim() ?? '') ? [{ written: l.main!, value: amount(l.main!) }] : [];
      for (const m of [...moneyIn(t, d.currency), ...bare]) if (!amounts.some((a) => Math.abs(a - m.value) < 0.005)) out.push({ layerId: l.id, message: `“${m.written.trim()}” is not a price or offer saved for ${p.name}.` });
      for (const m of t.matchAll(OFF)) if (!percents.includes(amount(m[1] ?? m[2]))) out.push({ layerId: l.id, message: `“${m[0].trim()}” does not match the prices or offer saved for ${p.name}.` });
      const slip = all.includes(name) ? undefined : words(t).find((w) => !known.has(w) && words(p.name).some((n) => n.length > 4 && nearly(w, n)));
      if (slip) out.push({ layerId: l.id, message: `“${slip}” may be a misspelling of the product name ${p.name}.` });
    }
  }
  return out;
}
