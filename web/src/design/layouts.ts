import type { Business, Product } from '../api.ts';
import { formatMoney } from '../ui.tsx';
import { type Doc, type Layer, contrastText, newId } from './types.ts';

// Layout engine: builds an editable layer document from the business brand and a product.
// Positions are proportional so every layout adapts to square, portrait, story and landscape.
// Stage 4 (AI) picks layouts, writes copy and creates variations on top of these.

export type LayoutInput = { width: number; height: number; business: Business; product?: Product | null };
export type LayoutDef = { id: string; label: string; build: (i: LayoutInput) => Doc };

function shade(hex: string, amount: number) {
  const n = parseInt(hex.slice(1, 7), 16);
  const ch = (v: number) => Math.round(Math.min(255, Math.max(0, amount < 0 ? v * (1 + amount) : v + (255 - v) * amount))).toString(16).padStart(2, '0');
  return `#${ch(n >> 16)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

/** Largest font size (≤ base) that fits `text` in `maxLines` lines of `width`. Approximate glyph width 0.55em. */
function fit(text: string, width: number, base: number, maxLines = 2) {
  let size = base;
  while (size > 12 && Math.ceil((text.length * size * 0.55) / width) > maxLines) size *= 0.92;
  const lines = Math.max(1, Math.ceil((text.length * size * 0.55) / width));
  return { size: Math.round(size), height: Math.round(lines * size * 1.1) };
}

function ctx({ width: W, height: H, business: b, product: p }: LayoutInput) {
  const colors = b.brand.colors ?? [];
  const primary = colors[0]?.hex ?? '#1E2A78';
  const accent = colors[1]?.hex ?? '#FFC400';
  const price = p?.price != null ? formatMoney(p.price, b.currency) : '';
  const was = p?.compareAtPrice != null ? formatMoney(p.compareAtPrice, b.currency) : '';
  return {
    W, H, S: Math.min(W, H), landscape: W / H > 1.3, tall: H / W > 1.5, b, p, primary, accent,
    heading: b.brand.headingFont || 'Montserrat', body: b.brand.bodyFont || 'Inter',
    headline: p?.name || b.brand.tagline || b.name,
    kicker: p?.offer || (p ? b.brand.tagline : '') || '',
    price, was, cta: b.adPreferences.ctas?.[0] || 'Shop now',
  };
}
type C = ReturnType<typeof ctx>;

// ---- reusable elements
const L = (l: Omit<Layer, 'id'>): Layer => ({ id: newId(), ...l });
const text = (c: C, name: string, t: string, x: number, y: number, w: number, base: number, color: string, o: Partial<Layer> = {}, lines = 2) => {
  const f = fit(o.uppercase ? t.toUpperCase() : t, w, base, lines);
  return L({ type: 'text', name, text: t, x, y, width: w, height: f.height, fontSize: f.size, fontFamily: c.body, fill: color, lineHeight: 1.1, ...o });
};
const logo = (c: C, x: number, y: number, size: number): Layer[] => c.b.logoAssetId
  ? [L({ type: 'image', name: 'Logo', assetId: c.b.logoAssetId, fit: 'contain', x, y, width: size * 2.2, height: size })] : [];
const product = (c: C, x: number, y: number, w: number, h: number, shadow = true): Layer[] => c.p?.imageAssetId
  ? [L({ type: 'image', name: 'Product photo', assetId: c.p.imageAssetId, fit: 'contain', x, y, width: w, height: h,
      ...(shadow ? { shadowColor: '#000000', shadowBlur: c.S * 0.04, shadowOffsetY: c.S * 0.02, shadowOpacity: 0.35 } : {}) })] : [];
const priceBadge = (c: C, x: number, y: number, size: number, shape: Layer['shape'] = 'burst', fill = c.accent): Layer[] => c.price
  ? [L({ type: 'badge', name: 'Price tag', shape, x, y, width: shape === 'ribbon' ? size * 1.9 : size, height: shape === 'ribbon' ? size * 0.62 : size, fill,
      textColor: contrastText(fill), fontFamily: c.heading, top: c.was ? 'NOW' : 'ONLY', main: c.price, bottom: c.was, strikeBottom: !!c.was,
      shadowColor: '#000000', shadowBlur: size * 0.08, shadowOffsetY: size * 0.03, shadowOpacity: 0.3 })] : [];
const button = (c: C, cx: number, y: number, w: number, h: number, fill: string, align: 'center' | 'left' = 'center'): Layer[] => {
  const x = align === 'center' ? cx - w / 2 : cx;
  const fs = Math.round(h * 0.4);
  return [
    L({ type: 'shape', name: 'Button', shape: 'rect', x, y, width: w, height: h, cornerRadius: h / 2, fill }),
    L({ type: 'text', name: 'Button text', text: c.cta, x, y: y + (h - fs) / 2, width: w, height: fs, fontSize: fs, fontFamily: c.body, fontWeight: 'bold', fill: contrastText(fill), align: 'center', lineHeight: 1, uppercase: true, letterSpacing: fs * 0.05 }),
  ];
};

// ---- layouts
const bold: LayoutDef = {
  id: 'bold', label: 'Bold promo',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, fg = contrastText(c.primary), m = S * 0.06;
    const bg = { type: 'radial' as const, color: shade(c.primary, 0.12), color2: shade(c.primary, -0.45) };
    if (c.landscape) {
      const col = W * 0.46;
      return { background: bg, layers: [
        ...logo(c, m, m, S * 0.11),
        ...(c.kicker ? [text(c, 'Offer', c.kicker, m, H * 0.26, col, S * 0.06, c.accent, { fontWeight: 'bold', uppercase: true, letterSpacing: 2 }, 1)] : []),
        text(c, 'Headline', c.headline, m, H * 0.38, col, S * 0.13, fg, { fontFamily: c.heading, fontWeight: 'bold', uppercase: true }),
        ...button(c, m, H - m - S * 0.14, col * 0.6, S * 0.14, c.accent, 'left'),
        ...product(c, W * 0.5, H * 0.08, W * 0.46, H * 0.84),
        ...priceBadge(c, W * 0.47, H * 0.5, S * 0.42),
      ] };
    }
    const top = c.tall ? H * 0.1 : m;
    return { background: bg, layers: [
      ...logo(c, m, top, S * 0.1),
      ...(c.kicker ? [text(c, 'Offer', c.kicker, m, top + S * 0.15, W - 2 * m, S * 0.045, c.accent, { fontWeight: 'bold', uppercase: true, letterSpacing: 3, align: 'center' }, 1)] : []),
      text(c, 'Headline', c.headline, m, top + S * 0.22, W - 2 * m, S * 0.1, fg, { fontFamily: c.heading, fontWeight: 'bold', uppercase: true, align: 'center' }),
      ...product(c, W * 0.1, H * (c.tall ? 0.33 : 0.38), W * 0.8, H * (c.tall ? 0.42 : 0.4)),
      ...priceBadge(c, W - m - S * 0.32, H * (c.tall ? 0.62 : 0.62), S * 0.32),
      ...button(c, W / 2, H - m - S * 0.1 - (c.tall ? H * 0.08 : 0), W * 0.5, S * 0.1, c.accent),
    ] };
  },
};

const clean: LayoutDef = {
  id: 'clean', label: 'Clean showcase',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.07, ink = '#151515';
    const bg = { type: 'solid' as const, color: '#F6F5F2' };
    const details = (x: number, y: number, w: number): Layer[] => {
      const head = text(c, 'Product name', c.headline, x, y, w, S * 0.075, ink, { fontFamily: c.heading, fontWeight: 'bold' });
      let yy = y + head.height + S * 0.025;
      const out: Layer[] = [head];
      if (c.p?.description) { const d = text(c, 'Description', c.p.description.slice(0, 110), x, yy, w, S * 0.032, '#555555', { lineHeight: 1.35 }, 3); out.push(d); yy += d.height + S * 0.03; }
      if (c.price) {
        out.push(text(c, 'Price', c.price, x, yy, w, S * 0.085, c.primary, { fontFamily: c.heading, fontWeight: 'bold' }, 1));
        if (c.was) out.push(text(c, 'Original price', c.was, x, yy + S * 0.1, w, S * 0.035, '#888888', {}, 1));
        yy += S * (c.was ? 0.16 : 0.11);
      }
      if (c.kicker) {
        const fs = Math.round(S * 0.03), pw = Math.min(w, c.kicker.length * fs * 0.62 + fs * 2);
        out.push(L({ type: 'shape', name: 'Offer pill', shape: 'rect', x, y: yy, width: pw, height: fs * 2, cornerRadius: fs, fill: c.accent }),
          L({ type: 'text', name: 'Offer', text: c.kicker, x, y: yy + fs * 0.5, width: pw, height: fs, fontSize: fs, fontWeight: 'bold', fill: contrastText(c.accent), align: 'center', fontFamily: c.body, lineHeight: 1 }));
        yy += fs * 2 + S * 0.04;
      }
      return [...out, ...button(c, x, yy, Math.min(w, S * 0.42), S * 0.095, c.primary, 'left')];
    };
    if (c.landscape) return { background: bg, layers: [
      L({ type: 'shape', name: 'Panel', shape: 'rect', x: 0, y: 0, width: W * 0.5, height: H, fill: '#FFFFFF' }),
      ...product(c, W * 0.04, H * 0.08, W * 0.42, H * 0.84, false),
      ...details(W * 0.55, H * 0.12, W * 0.4),
      ...logo(c, W - m - S * 0.22, H - m - S * 0.1, S * 0.1),
    ] };
    return { background: bg, layers: [
      L({ type: 'shape', name: 'Panel', shape: 'rect', x: 0, y: 0, width: W, height: H * 0.52, fill: '#FFFFFF' }),
      ...product(c, W * 0.12, H * 0.06, W * 0.76, H * 0.42, false),
      ...details(m, H * 0.56, W - 2 * m),
      ...logo(c, W - m - S * 0.2, m, S * 0.09),
    ] };
  },
};

const split: LayoutDef = {
  id: 'split', label: 'Colour split',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, fg = contrastText(c.primary), m = S * 0.07;
    const bg = { type: 'solid' as const, color: '#FFFFFF' };
    const block = c.landscape ? { x: 0, y: 0, w: W * 0.48, h: H } : { x: 0, y: H * 0.55, w: W, h: H * 0.45 };
    const tx = block.x + m, tw = block.w - 2 * m;
    let y = block.y + m;
    const layers: Layer[] = [
      L({ type: 'shape', name: 'Colour block', shape: 'rect', x: block.x, y: block.y, width: block.w, height: block.h, fill: c.primary, fill2: shade(c.primary, -0.3), gradientAngle: 160 }),
      ...product(c, c.landscape ? W * 0.52 : W * 0.1, c.landscape ? H * 0.08 : H * 0.04, c.landscape ? W * 0.44 : W * 0.8, c.landscape ? H * 0.84 : H * 0.48),
    ];
    if (c.kicker) { const k = text(c, 'Offer', c.kicker, tx, y, tw, S * 0.04, c.accent, { fontWeight: 'bold', uppercase: true, letterSpacing: 2 }, 1); layers.push(k); y += k.height + S * 0.02; }
    const h = text(c, 'Headline', c.headline, tx, y, tw, S * 0.085, fg, { fontFamily: c.heading, fontWeight: 'bold' });
    layers.push(h); y += h.height + S * 0.03;
    if (c.price) { layers.push(text(c, 'Price', c.price + (c.was ? `  ` : ''), tx, y, tw * 0.6, S * 0.08, fg, { fontFamily: c.heading, fontWeight: 'bold' }, 1)); if (c.was) layers.push(text(c, 'Original price', `was ${c.was}`, tx, y + S * 0.095, tw, S * 0.032, shade(fg === '#FFFFFF' ? '#FFFFFF' : '#111111', fg === '#FFFFFF' ? -0.25 : 0.3), {}, 1)); }
    layers.push(...button(c, block.x + block.w - m - S * 0.36, block.y + block.h - m - S * 0.095, S * 0.36, S * 0.095, c.accent, 'left'));
    layers.push(...logo(c, c.landscape ? tx : W - m - S * 0.2, c.landscape ? H - m - S * 0.09 : m, S * 0.09));
    return { background: bg, layers };
  },
};

const sale: LayoutDef = {
  id: 'sale', label: 'Big sale',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.06;
    const bg = { type: 'linear' as const, color: '#1A1A1A', color2: '#050505', angle: 160 };
    const big = (c.p?.offer || 'Special offer').toUpperCase();
    const stripeY = c.landscape ? H * 0.12 : H * (c.tall ? 0.12 : 0.07);
    const stripeH = S * 0.2;
    const layers: Layer[] = [
      L({ type: 'shape', name: 'Accent stripe', shape: 'rect', x: -W * 0.1, y: stripeY, width: W * 1.2, height: stripeH, rotation: -4, fill: c.accent }),
      text(c, 'Sale headline', big, m, stripeY + stripeH * 0.18, W - 2 * m, stripeH * 0.62, contrastText(c.accent), { fontFamily: c.heading, fontWeight: 'bold', align: 'center', rotation: -4 }, 1),
    ];
    if (c.landscape) {
      layers.push(...product(c, W * 0.06, H * 0.4, W * 0.42, H * 0.56),
        text(c, 'Product name', c.headline, W * 0.52, H * 0.44, W * 0.42, S * 0.075, '#FFFFFF', { fontFamily: c.heading, fontWeight: 'bold' }),
        ...priceBadge(c, W * 0.52, H * 0.66, S * 0.26, 'ribbon', c.primary));
    } else {
      layers.push(...product(c, W * 0.1, stripeY + stripeH + H * 0.04, W * 0.8, H * (c.tall ? 0.36 : 0.38)),
        text(c, 'Product name', c.headline, m, H * (c.tall ? 0.7 : 0.72), W - 2 * m, S * 0.06, '#FFFFFF', { fontFamily: c.heading, fontWeight: 'bold', align: 'center' }),
        ...priceBadge(c, W / 2 - S * 0.29, H * (c.tall ? 0.77 : 0.81), S * 0.3, 'ribbon', c.primary));
    }
    layers.push(...logo(c, m, H - m - S * 0.08 - (c.tall ? H * 0.06 : 0), S * 0.08));
    return { background: bg, layers };
  },
};

export const LAYOUTS: LayoutDef[] = [bold, clean, split, sale];

export const blankDoc = (b: Business): Doc => ({ background: { type: 'solid', color: b.brand.colors?.[0]?.hex ?? '#FFFFFF' }, layers: [] });

/** Product photo + name + price tag, centred, for "add product" in the editor. */
export function productElements(i: LayoutInput, backgroundColor: string): Layer[] {
  const c = ctx(i), { W, H, S } = c;
  const name = text(c, 'Product name', c.headline, W * 0.1, H * 0.12, W * 0.8, S * 0.07, contrastText(backgroundColor), { fontFamily: c.heading, fontWeight: 'bold', align: 'center' });
  return [...product(c, W * 0.2, H * 0.28, W * 0.6, H * 0.45), name, ...priceBadge(c, W * 0.62, H * 0.62, S * 0.26)];
}
