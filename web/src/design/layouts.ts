import type { Business, Concept, Product } from '../api.ts';
import { formatMoney } from '../ui.tsx';
import { type Background, type Doc, type Layer, contrastText, newId } from './types.ts';
import { parseFeatures } from '../../../shared/features.ts';

// Layout engine: builds an editable layer document from the business brand and a product.
// Positions are proportional so every layout adapts to square, portrait, story and landscape.
// Stage 4: a Concept (from the AI art director or quickConcepts) overrides copy, colours, price tag and background.

export type LayoutInput = { width: number; height: number; business: Business; product?: Product | null; concept?: Concept | null; productAssetId?: string | null; scene?: boolean | 'light' };
export type LayoutDef = { id: string; label: string; build: (i: LayoutInput) => Doc };

function shade(hex: string, amount: number) {
  const n = parseInt(hex.slice(1, 7), 16);
  const ch = (v: number) => Math.round(Math.min(255, Math.max(0, amount < 0 ? v * (1 + amount) : v + (255 - v) * amount))).toString(16).padStart(2, '0');
  return `#${ch(n >> 16)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

/** Largest font size (≤ base) that fits `text` in `maxLines` lines of `width`. `em` is the approximate glyph width. */
function fit(text: string, width: number, base: number, maxLines = 2, em = 0.55) {
  let size = base;
  while (size > 12 && Math.ceil((text.length * size * em) / width) > maxLines) size *= 0.92;
  const lines = Math.max(1, Math.ceil((text.length * size * em) / width));
  return { size: Math.round(size), height: Math.round(lines * size * 1.1) };
}

function ctx({ width: W, height: H, business: b, product: p, concept: k, productAssetId, scene = false }: LayoutInput) {
  const colors = b.brand.colors ?? [];
  const primary = k?.primary ?? colors[0]?.hex ?? '#1E2A78';
  const accent = k?.accent ?? colors[1]?.hex ?? '#FFC400';
  const price = p?.price != null ? formatMoney(p.price, b.currency) : '';
  const was = p?.compareAtPrice != null ? formatMoney(p.compareAtPrice, b.currency) : '';
  return {
    W, H, scene, S: Math.min(W, H), // scene: the layout sits on a photo (see buildScene)
    landscape: W / H > 1.3, tall: H / W > 1.5, b, p, primary, accent,
    heading: b.brand.headingFont || 'Montserrat', body: b.brand.bodyFont || 'Inter',
    headline: k?.headline || p?.name || b.brand.tagline || b.name,
    kicker: k ? k.offer : p?.offer || (p ? b.brand.tagline : '') || '',
    sub: k?.subheadline ?? '',
    // the exact product name, when a direction's headline does not already say it
    caption: k?.direction && p && !k.headline.toLowerCase().includes(p.name.toLowerCase()) ? p.name : '',
    price, was, cta: k?.cta || b.adPreferences.ctas?.[0] || 'Shop now',
    badge: k?.badge, upper: (d: boolean) => (k ? k.uppercase : d),
    photo: productAssetId ?? p?.imageAssetId ?? null,
    // promo poster: selling points from the AI concept, else from a product description written one per line
    features: k?.features?.length ? k.features : parseFeatures(p?.description),
    ribbon: k?.subheadline || p?.category || '',
    script: (k ? k.offer : p?.offer) || b.brand.tagline || '',
  };
}
type C = ReturnType<typeof ctx>;

// ---- reusable elements
const L = (l: Omit<Layer, 'id'>): Layer => ({ id: newId(), ...l });
const text = (c: C, name: string, t: string, x: number, y: number, w: number, base: number, color: string, o: Partial<Layer> = {}, lines = 2) => {
  // bold capitals run about 30% wider than the 0.55em average
  const f = fit(o.uppercase ? t.toUpperCase() : t, w, base, lines, o.fontWeight === 'bold' ? (o.uppercase ? 0.72 : 0.62) : 0.55);
  return L({ type: 'text', name, text: t, x, y, width: w, height: f.height, fontSize: f.size, fontFamily: c.body, fill: color, lineHeight: 1.1, ...o });
};
const logo = (c: C, x: number, y: number, size: number): Layer[] => c.b.logoAssetId
  ? [L({ type: 'image', name: 'Logo', assetId: c.b.logoAssetId, fit: 'contain', x, y, width: size * 2.2, height: size })] : [];
const product = (c: C, x: number, y: number, w: number, h: number, shadow = true): Layer[] => c.photo
  ? [L({ type: 'image', name: 'Product photo', assetId: c.photo, fit: 'contain', x, y, width: w, height: h,
      ...(shadow ? { shadowColor: '#000000', shadowBlur: c.S * 0.04, shadowOffsetY: c.S * 0.02, shadowOpacity: 0.35 } : {}) })] : [];
const priceBadge = (c: C, x: number, y: number, size: number, shape0: Layer['shape'] = 'burst', fill = c.accent): Layer[] => {
  if (!c.price || c.badge === 'none') return [];
  const shape = c.badge ?? shape0, width = shape === 'ribbon' ? size * 1.9 : size;
  return [L({ type: 'badge', name: 'Price tag', shape, x: Math.min(x, c.W - width), y, width, height: shape === 'ribbon' ? size * 0.62 : size, fill,
      textColor: contrastText(fill), fontFamily: c.heading, top: c.was ? 'NOW' : 'ONLY', main: c.price, bottom: c.was, strikeBottom: !!c.was,
      shadowColor: '#000000', shadowBlur: size * 0.08, shadowOffsetY: size * 0.03, shadowOpacity: 0.3 })];
};
const button = (c: C, cx: number, y: number, w: number, h: number, fill: string, align: 'center' | 'left' = 'center'): Layer[] => {
  const x = align === 'center' ? cx - w / 2 : cx;
  const fs = Math.round(h * 0.4);
  return [
    L({ type: 'shape', name: 'Button', shape: 'rect', x, y, width: w, height: h, cornerRadius: h / 2, fill }),
    L({ type: 'text', name: 'Button text', text: c.cta, x, y: y + (h - fs) / 2, width: w, height: fs, fontSize: fs, fontFamily: c.body, fontWeight: 'bold', fill: contrastText(fill), align: 'center', lineHeight: 1, uppercase: true, letterSpacing: fs * 0.05 }),
  ];
};

/** Scales a column of layers down from its top-left corner until it ends above `bottom`. */
const shrinkTo = (layers: Layer[], bottom: number): Layer[] => {
  const x = Math.min(...layers.map((l) => l.x)), y = Math.min(...layers.map((l) => l.y));
  const k = Math.min(1, (bottom - y) / (Math.max(...layers.map((l) => l.y + l.height)) - y));
  return k === 1 ? layers : layers.map((l) => ({ ...l, x: x + (l.x - x) * k, y: y + (l.y - y) * k, width: l.width * k, height: l.height * k,
    ...(l.fontSize ? { fontSize: l.fontSize * k } : {}), ...(l.letterSpacing ? { letterSpacing: l.letterSpacing * k } : {}), ...(l.cornerRadius ? { cornerRadius: l.cornerRadius * k } : {}) }));
};

// ---- layouts
const bold: LayoutDef = {
  id: 'bold', label: 'Bold promo',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, fg = c.scene ? '#FFFFFF' : contrastText(c.primary), m = S * 0.06;
    const bg = { type: 'radial' as const, color: shade(c.primary, 0.12), color2: shade(c.primary, -0.45) };
    if (c.landscape) {
      const col = W * 0.46;
      return { background: bg, layers: [
        ...logo(c, m, m, S * 0.11),
        ...(c.kicker ? [text(c, 'Offer', c.kicker, m, H * 0.26, col, S * 0.06, c.accent, { fontWeight: 'bold', uppercase: true, letterSpacing: 2 }, 1)] : []),
        text(c, 'Headline', c.headline, m, H * 0.38, col, S * 0.13, fg, { fontFamily: c.heading, fontWeight: 'bold', uppercase: c.upper(true) }),
        ...(c.caption ? [text(c, 'Product name', c.caption, m, H * 0.38 - S * 0.05 - (c.kicker ? S * 0.12 : 0), col, S * 0.04, fg, { fontWeight: 'bold' }, 1)] : []),
        ...button(c, m, H - m - S * 0.14, col * 0.6, S * 0.14, c.accent, 'left'),
        ...product(c, W * 0.5, H * 0.08, W * 0.46, H * 0.84),
        ...priceBadge(c, W * 0.47, H * 0.5, S * 0.42),
      ] };
    }
    const top = c.tall ? H * 0.1 : m;
    const head = text(c, 'Headline', c.headline, m, top + S * 0.22, W - 2 * m, S * 0.1, fg, { fontFamily: c.heading, fontWeight: 'bold', uppercase: c.upper(true), align: 'center' });
    const cap = c.caption ? [text(c, 'Product name', c.caption, m, head.y + head.height + S * 0.01, W - 2 * m, S * 0.04, fg, { fontWeight: 'bold', align: 'center' }, 1)] : [];
    const pTop = Math.max(H * (c.tall ? 0.33 : 0.38), head.y + head.height + S * (c.caption ? 0.07 : 0.03));
    const pBottom = H * (c.tall ? 0.75 : 0.78), btn = H - m - S * 0.1 - (c.tall ? H * 0.08 : 0);
    const tag = S * (H / W < 1.1 ? 0.26 : 0.32); // a square leaves the product less height
    return { background: bg, layers: [
      ...logo(c, m, top, S * 0.1),
      ...(c.kicker ? [text(c, 'Offer', c.kicker, m, top + S * 0.15, W - 2 * m, S * 0.045, c.accent, { fontWeight: 'bold', uppercase: true, letterSpacing: 3, align: 'center' }, 1)] : []),
      head, ...cap,
      ...product(c, W * 0.1, pTop, W * 0.8, pBottom - pTop),
      ...priceBadge(c, W - m - tag, Math.min(H * 0.62, btn - tag), tag),
      ...button(c, W / 2, btn, W * 0.5, S * 0.1, c.accent),
    ] };
  },
};

const clean: LayoutDef = {
  id: 'clean', label: 'Clean showcase',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.07, ink = '#151515';
    const bg = { type: 'solid' as const, color: '#F6F5F2' };
    const details = (x: number, y: number, w: number): Layer[] => {
      const head = text(c, 'Product name', c.headline, x, y, w, S * 0.075, ink, { fontFamily: c.heading, fontWeight: 'bold', uppercase: c.upper(false) });
      let yy = y + head.height + S * 0.025;
      const out: Layer[] = [head];
      const desc = c.sub || c.p?.description;
      if (desc) { const d = text(c, c.sub ? 'Subheadline' : 'Description', desc.slice(0, 110), x, yy, w, S * 0.032, '#555555', { lineHeight: 1.35 }, 3); out.push(d); yy += d.height + S * 0.03; }
      if (c.price) {
        out.push(text(c, 'Price', c.price, x, yy, w, S * 0.085, c.primary, { fontFamily: c.heading, fontWeight: 'bold' }, 1));
        if (c.was) out.push(text(c, 'Original price', `was ${c.was}`, x, yy + S * 0.1, w, S * 0.035, '#666666', {}, 1));
        yy += S * (c.was ? 0.16 : 0.11);
      }
      if (c.kicker) {
        const fs = Math.round(S * 0.03), pw = Math.min(w, c.kicker.length * fs * 0.62 + fs * 2);
        out.push(L({ type: 'shape', name: 'Offer pill', shape: 'rect', x, y: yy, width: pw, height: fs * 2, cornerRadius: fs, fill: c.accent }),
          L({ type: 'text', name: 'Offer', text: c.kicker, x, y: yy + fs * 0.5, width: pw, height: fs, fontSize: fs, fontWeight: 'bold', fill: contrastText(c.accent), align: 'center', fontFamily: c.body, lineHeight: 1 }));
        yy += fs * 2 + S * 0.04;
      }
      return shrinkTo([...out, ...button(c, x, yy, Math.min(w, S * 0.42), S * 0.095, c.primary, 'left')], H - m * 0.7);
    };
    // on a photo the panel goes behind the copy instead of the product, so the scene stays visible
    if (c.landscape) return { background: bg, layers: [
      L({ type: 'shape', name: 'Panel', shape: 'rect', x: c.scene ? W * 0.5 : 0, y: 0, width: W * 0.5, height: H, fill: c.scene ? bg.color : '#FFFFFF' }),
      ...product(c, W * 0.04, H * 0.08, W * 0.42, H * 0.84, false),
      ...details(W * 0.55, H * 0.12, W * 0.4),
      ...logo(c, W - m - S * 0.22, H - m - S * 0.1, S * 0.1),
    ] };
    return { background: bg, layers: [
      L({ type: 'shape', name: 'Panel', shape: 'rect', x: 0, y: c.scene ? H * 0.52 : 0, width: W, height: H * (c.scene ? 0.48 : 0.52), fill: c.scene ? bg.color : '#FFFFFF' }),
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
    const copy: Layer[] = [];
    const layers: Layer[] = [
      L({ type: 'shape', name: 'Colour block', shape: 'rect', x: block.x, y: block.y, width: block.w, height: block.h, fill: c.primary, fill2: shade(c.primary, -0.3), gradientAngle: 160 }),
      ...product(c, c.landscape ? W * 0.52 : W * 0.1, c.landscape ? H * 0.08 : H * 0.04, c.landscape ? W * 0.44 : W * 0.8, c.landscape ? H * 0.84 : H * 0.48),
    ];
    if (c.kicker) { const k = text(c, 'Offer', c.kicker, tx, y, tw, S * 0.04, c.accent, { fontWeight: 'bold', uppercase: true, letterSpacing: 2 }, 1); copy.push(k); y += k.height + S * 0.02; }
    const h = text(c, 'Headline', c.headline, tx, y, tw, S * 0.085, fg, { fontFamily: c.heading, fontWeight: 'bold', uppercase: c.upper(false) });
    copy.push(h); y += h.height + S * 0.03;
    if (c.sub && !c.landscape) { const sb = text(c, 'Subheadline', c.sub, tx, y, tw * 0.62, S * 0.032, fg, { lineHeight: 1.3, opacity: 0.85 }, 2); copy.push(sb); y += sb.height + S * 0.02; }
    else if (c.sub) { const sb = text(c, 'Subheadline', c.sub, tx, y, tw, S * 0.034, fg, { lineHeight: 1.3, opacity: 0.85 }, 3); copy.push(sb); y += sb.height + S * 0.03; }
    if (c.price) { copy.push(text(c, 'Price', c.price + (c.was ? `  ` : ''), tx, y, tw * 0.6, S * 0.08, fg, { fontFamily: c.heading, fontWeight: 'bold' }, 1)); if (c.was) copy.push(text(c, 'Original price', `was ${c.was}`, tx, y + S * 0.095, tw, S * 0.032, fg, {}, 1)); }
    layers.push(...shrinkTo(copy, H - m));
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
    const big = (c.kicker || 'Special offer').toUpperCase(), tag: C = { ...c, badge: c.badge === 'none' ? 'none' : 'ribbon' }; // only a ribbon fits this composition
    const stripeY = c.landscape ? H * 0.12 : H * (c.tall ? 0.12 : 0.07);
    const stripeH = S * 0.2;
    const layers: Layer[] = [
      L({ type: 'shape', name: 'Accent stripe', shape: 'rect', x: -W * 0.1, y: stripeY, width: W * 1.2, height: stripeH, rotation: -4, fill: c.accent }),
      text(c, 'Sale headline', big, m, stripeY + stripeH * 0.18, W - 2 * m, stripeH * 0.62, contrastText(c.accent), { fontFamily: c.heading, fontWeight: 'bold', align: 'center', rotation: -4 }, 1),
    ];
    if (c.landscape) {
      layers.push(...product(c, W * 0.06, H * 0.4, W * 0.42, H * 0.56),
        text(c, 'Product name', c.headline, W * 0.52, H * 0.44, W * 0.42, S * 0.075, '#FFFFFF', { fontFamily: c.heading, fontWeight: 'bold' }),
        ...priceBadge(tag, W * 0.52, H * 0.66, S * 0.26, 'ribbon', c.primary));
    } else {
      layers.push(...product(c, W * 0.1, stripeY + stripeH + H * 0.04, W * 0.8, H * (c.tall ? 0.36 : 0.38)),
        text(c, 'Product name', c.headline, m, H * (c.tall ? 0.7 : 0.72), W - 2 * m, S * 0.06, '#FFFFFF', { fontFamily: c.heading, fontWeight: 'bold', align: 'center' }),
        ...priceBadge(tag, m, H * (c.tall ? 0.77 : 0.79), S * 0.3, 'ribbon', c.primary));
    }
    layers.push(...logo(c, c.landscape ? m : W - m - S * 0.08 * 2.2, H - m - S * 0.08 - (c.tall ? H * 0.06 : 0), S * 0.08));
    return { background: bg, layers };
  },
};

const spotlight: LayoutDef = {
  id: 'spotlight', label: 'Spotlight',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.06, fg = '#FFFFFF';
    const bg = { type: 'radial' as const, color: shade(c.primary, -0.3), color2: '#050505' };
    const podium = (cx: number, cy: number, w: number): Layer[] => c.scene ? [] : [
      L({ type: 'shape', name: 'Glow', shape: 'ellipse', x: cx - w * 0.75, y: cy - w * 1.05, width: w * 1.5, height: w * 1.2, fill: c.primary, opacity: 0.35, shadowColor: c.primary, shadowBlur: S * 0.12, shadowOpacity: 1 }),
      L({ type: 'shape', name: 'Podium', shape: 'ellipse', x: cx - w / 2, y: cy - S * 0.045, width: w, height: S * 0.09, fill: shade(c.primary, 0.1), fill2: shade(c.primary, -0.65), gradientAngle: 90, shadowColor: '#000000', shadowBlur: S * 0.05, shadowOffsetY: S * 0.02, shadowOpacity: 0.6 }),
    ];
    if (c.landscape) {
      const col = W * 0.42; let y = H * 0.28;
      const h = text(c, 'Headline', c.headline, m, y, col, S * 0.1, fg, { fontFamily: c.heading, fontWeight: 'bold', uppercase: c.upper(false) });
      const layers: Layer[] = [...podium(W * 0.72, H * 0.84, W * 0.38), ...logo(c, m, m, S * 0.1), h]; y += h.height + S * 0.03;
      if (c.sub) { const sb = text(c, 'Subheadline', c.sub, m, y, col, S * 0.045, fg, { opacity: 0.8, lineHeight: 1.3 }, 3); layers.push(sb); }
      layers.push(...product(c, W * 0.52, H * 0.06, W * 0.4, H * 0.8), ...priceBadge(c, W * 0.86 - S * 0.1, H * 0.05, S * 0.28, 'circle'),
        ...button(c, m, H - m - S * 0.13, col * 0.6, S * 0.13, c.accent, 'left'));
      return { background: bg, layers };
    }
    const top = c.tall ? H * 0.1 : m, podY = H * (c.tall ? 0.72 : 0.77);
    let y = top + S * 0.12;
    const layers: Layer[] = [...podium(W / 2, podY, W * 0.6), ...logo(c, m, top, S * 0.08)];
    const h = text(c, 'Headline', c.headline, m, y, W - 2 * m, S * 0.075, fg, { fontFamily: c.heading, fontWeight: 'bold', align: 'center', uppercase: c.upper(false), letterSpacing: 1 });
    layers.push(h); y += h.height + S * 0.015;
    if (c.sub) { const sb = text(c, 'Subheadline', c.sub, m * 2, y, W - 4 * m, S * 0.032, fg, { opacity: 0.8, align: 'center', lineHeight: 1.3 }, 2); layers.push(sb); y += sb.height; }
    const pTop = Math.max(y + S * 0.03, H * 0.26);
    layers.push(...product(c, W * (c.price && c.badge !== 'none' ? 0.1 : 0.17), pTop, W * 0.66, podY - pTop + S * 0.02),
      ...priceBadge(c, W - m - S * 0.24, pTop + (podY - pTop) * 0.12, S * 0.24, 'circle'),
      ...button(c, W / 2, H - m - S * 0.09 - (c.tall ? H * 0.07 : 0), W * 0.42, S * 0.09, c.accent));
    return { background: bg, layers };
  },
};

const minimal: LayoutDef = {
  id: 'minimal', label: 'Minimal',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.08, dark = c.scene === true, ink = dark ? '#FFFFFF' : '#151515', soft = dark ? '#E8E8E8' : '#555555';
    const bg = { type: 'solid' as const, color: shade(c.primary, 0.94) };
    const copyW = c.landscape ? W * 0.42 : W - 2 * m;
    let y = c.landscape ? H * 0.22 : m + S * (c.tall ? 0.2 : 0.12);
    const layers: Layer[] = [...logo(c, m, c.tall ? H * 0.06 : m * 0.8, S * 0.07)];
    if (c.kicker) { const k = text(c, 'Offer', c.kicker, m, y, copyW, S * 0.03, dark || (c.scene && contrastText(c.primary) !== '#FFFFFF') ? ink : c.primary, { uppercase: true, letterSpacing: 4, fontWeight: 'bold' }, 1); layers.push(k); y += k.height + S * 0.02; }
    const h = text(c, 'Headline', c.headline, m, y, copyW * 0.9, S * 0.085, ink, { fontFamily: c.body, fontWeight: 'normal', uppercase: c.upper(false), letterSpacing: -1 });
    layers.push(h); y += h.height + S * 0.02;
    if (c.sub) { const sb = text(c, 'Subheadline', c.sub, m, y, copyW * 0.8, S * 0.03, soft, { lineHeight: 1.4 }, 2); layers.push(sb); y += sb.height; }
    const bottom = H - m - (c.tall ? H * 0.05 : 0);
    if (c.landscape) layers.push(...product(c, W * 0.5, H * 0.08, W * 0.44, H * 0.84, false));
    else layers.push(...product(c, W * 0.42, Math.max(y + S * 0.04, H * 0.36), W * 0.52, bottom - Math.max(y + S * 0.04, H * 0.36) - S * 0.02, false));
    if (c.caption) { const n = text(c, 'Product name', c.caption, m, 0, S * 0.32, S * 0.03, ink, { fontWeight: 'bold' }, 2); layers.push({ ...n, y: bottom - S * (c.price ? 0.18 : 0.08) - n.height }); }
    if (c.price) {
      layers.push(text(c, 'Price', c.price, m, bottom - S * 0.17, copyW * 0.5, S * 0.05, ink, { fontWeight: 'bold' }, 1));
      if (c.was) layers.push(text(c, 'Original price', `was ${c.was}`, m, bottom - S * 0.11, copyW * 0.5, S * 0.026, c.scene ? soft : '#666666', {}, 1));
    }
    layers.push(...button(c, m, bottom - S * 0.06, S * 0.3, S * 0.065, ink, 'left'));
    return { background: bg, layers };
  },
};

// ---- cinematic editorial: a magazine page with a large serif headline low on a dark picture
const editorial: LayoutDef = {
  id: 'editorial', label: 'Cinematic editorial',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.07, fg = '#FFFFFF', soft = '#E4DED4';
    const bg = { type: 'radial' as const, color: '#3A322B', color2: '#0B0A09' };
    const serif = c.b.brand.headingFont || 'Playfair Display', bottom = H - m - (c.tall ? H * 0.06 : 0), top = c.tall ? H * 0.08 : m;
    const w = c.landscape ? W * 0.42 : W - 2 * m, y0 = c.landscape ? H * 0.3 : bottom - S * (c.price ? 0.42 : 0.36);
    const head = text(c, 'Headline', c.headline, m, y0, w, S * (c.landscape ? 0.12 : 0.105), fg, { fontFamily: serif, uppercase: c.upper(false), letterSpacing: -1 });
    const copy = [head, ...(c.sub ? [text(c, 'Subheadline', c.sub, m, y0 + head.height + S * 0.015, w * 0.85, S * 0.032, soft, { lineHeight: 1.35, italic: true }, 2)] : [])];
    const row = bottom - S * 0.085, half = w * 0.56, fitted = shrinkTo(copy, row - S * 0.045);
    const drop = c.landscape ? 0 : row - S * 0.045 - Math.max(...fitted.map((l) => l.y + l.height)); // short copy rests on the rule
    return { background: bg, layers: [
      ...product(c, c.landscape ? W * 0.5 : W * 0.14, c.landscape ? H * 0.1 : top + S * 0.09, c.landscape ? W * 0.45 : W * 0.72, c.landscape ? H * 0.8 : y0 - top - S * 0.13),
      ...(c.caption || c.p ? [text(c, 'Product name', c.caption || c.p!.category || c.b.name, m, top, W * (c.landscape ? 0.42 : 0.6), S * 0.028, fg, { uppercase: true, letterSpacing: S * 0.004, fontWeight: 'bold' }, 1)] : []),
      ...logo(c, W - m - S * 0.17, top - S * 0.02, S * 0.08),
      ...fitted.map((l) => ({ ...l, y: l.y + drop })),
      L({ type: 'shape', name: 'Rule', shape: 'rect', x: m, y: row - S * 0.015, width: w, height: Math.max(1, S * 0.002), fill: c.accent }),
      ...(c.price ? [text(c, 'Price', c.price, m, row, half, S * 0.05, fg, { fontFamily: serif }, 1)] : []),
      ...(c.was || c.kicker ? [text(c, 'Offer', [c.was && `was ${c.was}`, c.kicker].filter(Boolean).join('  ·  '), m, row + S * (c.price ? 0.06 : 0.012), half, S * 0.025, soft, {}, 1)] : []),
      text(c, 'Call to action', `${c.cta}  →`, m + half, row + S * 0.012, w - half, S * 0.03, fg, { align: 'right', fontWeight: 'bold', uppercase: true, letterSpacing: S * 0.002 }, 1),
    ] };
  },
};

// ---- promo poster: the house style (metallic title, ribbon, selling-point icons, brush price, WhatsApp button)
const pop = (S: number): Partial<Layer> => ({ shadowColor: '#000000', shadowBlur: S * 0.012, shadowOffsetY: S * 0.005, shadowOpacity: 0.75 });
const promo: LayoutDef = {
  id: 'promo', label: 'Promo poster',
  build: (i) => {
    const c = ctx(i), { W, H, S } = c, m = S * 0.04, white = '#FFFFFF';
    const onAccent = contrastText(c.accent), lift = onAccent === white ? pop(S) : {}; // a black shadow only helps white letters
    const side = c.features.slice(0, 3), row = c.features.slice(3, 7);
    const bg = { type: 'radial' as const, color: shade(c.primary, 0.1), color2: shade(c.primary, -0.6) };
    const colW = Math.min(side.length ? W * 0.58 : W - 2 * m, S); // a wider ribbon would tilt into the title
    // soft shading at the top and bottom keeps the text readable over a busy photo scene
    const out: Layer[] = [
      L({ type: 'shape', name: 'Top shade', shape: 'rect', x: 0, y: 0, width: W, height: S * 0.45, fill: '#000000', fill2: 'transparent', gradientAngle: 180, opacity: 0.55 }),
      L({ type: 'shape', name: 'Bottom shade', shape: 'rect', x: 0, y: H - S * 0.4, width: W, height: S * 0.4, fill: 'transparent', fill2: '#000000', gradientAngle: 180, opacity: 0.75 }),
    ];

    // title block, top left
    const chrome: Partial<Layer> = { fill2: '#9AA1A8', gradientAngle: 180, fontFamily: c.heading, fontWeight: 'bold', italic: true,
      uppercase: c.upper(true), strokeColor: '#1A1A1A', strokeWidth: S * 0.005, lineHeight: 1, ...pop(S) };
    // one big line when it still reads large, else two
    const one = text(c, 'Headline', c.headline, m, m, colW, S * 0.15, white, chrome, 1);
    const title = (one.fontSize ?? 0) >= S * 0.09 ? one : text(c, 'Headline', c.headline, m, m, colW, S * 0.12, white, chrome, 2);
    out.push(title);
    let y = title.y + title.height + S * 0.015;
    if (c.ribbon) {
      const t = text(c, 'Subheadline', c.ribbon, m + S * 0.02, 0, colW - S * 0.04, S * 0.05, onAccent, { fontWeight: 'bold', italic: true, uppercase: true, align: 'center', rotation: -3, fontFamily: c.heading }, 1);
      const rh = t.height + S * 0.03;
      out.push(L({ type: 'shape', name: 'Ribbon', shape: 'rect', x: m * 0.5, y, width: colW, height: rh, rotation: -3, fill: c.accent, fill2: shade(c.accent, -0.35), gradientAngle: 180, ...pop(S) }),
        { ...t, y: y + (rh - t.height) / 2 });
      y += rh + S * 0.01;
    }
    if (c.script) {
      const t = text(c, 'Offer', c.script, m + S * 0.02, y, colW, S * 0.062, white, { fontFamily: 'Kaushan Script', rotation: -4, ...pop(S) }, 2);
      out.push(t, L({ type: 'shape', name: 'Swoosh', shape: 'line', x: m + S * 0.05, y: t.y + t.height + S * 0.01, width: colW * 0.55, height: S * 0.007, rotation: -4, fill: c.accent }));
      y = t.y + t.height + S * 0.03;
    }

    // selling points beside the title
    const x0 = W * 0.62, d = S * 0.085, pitch = S * 0.1;
    side.forEach((f, k) => {
      const cy = m + k * pitch, tx = x0 + d + S * 0.018, tw = W - m - tx;
      const t = text(c, 'Feature', f.title, tx, cy + d * 0.1, tw, S * 0.036, white, { fontWeight: 'bold', uppercase: true, fontFamily: c.heading, ...pop(S) }, 1);
      out.push(L({ type: 'shape', name: 'Feature circle', shape: 'ellipse', x: x0, y: cy, width: d, height: d, fill: white, strokeColor: c.accent, strokeWidth: S * 0.006, ...pop(S) }),
        L({ type: 'icon', name: 'Feature icon', icon: f.icon, x: x0 + d * 0.22, y: cy + d * 0.22, width: d * 0.56, height: d * 0.56, fill: c.accent, strokeWidth: 2.4 }), t,
        ...(f.sub ? [text(c, 'Feature detail', f.sub, tx, t.y + t.height + S * 0.004, tw, S * 0.026, white, pop(S), 1)] : []));
    });
    if (side.length < 3) out.push(...logo(c, W - m - S * 0.2, m + side.length * pitch, S * 0.09));

    // bottom: icon row, price brush, order button (sizes in S so tall formats give the product the extra room)
    const bottom = H - S * 0.14, ry = bottom - S * 0.155;
    if (row.length) {
      const cw = (W - 2 * m) / row.length, d2 = S * 0.062;
      row.forEach((f, k) => {
        const cx = m + cw * (k + 0.5);
        const t = text(c, 'Feature', f.title, cx - cw / 2 + S * 0.01, ry + d2 + S * 0.01, cw - S * 0.02, S * 0.026, white, { fontWeight: 'bold', uppercase: true, align: 'center', ...pop(S) }, 1);
        out.push(L({ type: 'shape', name: 'Feature circle', shape: 'ellipse', x: cx - d2 / 2, y: ry, width: d2, height: d2, fill: white, ...pop(S) }),
          L({ type: 'icon', name: 'Feature icon', icon: f.icon, x: cx - d2 * 0.28, y: ry + d2 * 0.22, width: d2 * 0.56, height: d2 * 0.56, fill: '#1A1A1A', strokeWidth: 2.4 }), t,
          ...(f.sub ? [text(c, 'Feature detail', f.sub, t.x, t.y + t.height + S * 0.004, t.width, S * 0.021, white, { align: 'center', ...pop(S) }, 1)] : []),
          ...(k ? [L({ type: 'shape', name: 'Divider', shape: 'rect', x: m + cw * k, y: ry + S * 0.01, width: Math.max(1, S * 0.002), height: S * 0.1, fill: white, opacity: 0.45 })] : []));
      });
    }
    const pTop = Math.max(y, side.length ? m + side.length * pitch : 0) + S * 0.01, pBottom = (row.length ? ry : bottom) - S * 0.02;
    out.splice(2, 0, ...product(c, W * 0.06, pTop, W * 0.88, Math.max(S * 0.2, pBottom - pTop)));

    if (c.price) {
      out.push(L({ type: 'shape', name: 'Price brush', shape: 'rect', x: -S * 0.02, y: bottom + S * 0.005, width: W * 0.5, height: S * 0.115, rotation: -3, fill: c.accent, fill2: shade(c.accent, -0.4), gradientAngle: 90, ...pop(S) }),
        text(c, 'Price label', c.was ? `WAS ${c.was}` : 'PRICE', S * 0.06, bottom + S * 0.008, W * 0.4, S * 0.032, onAccent, { fontWeight: 'bold', italic: true, rotation: -3, fontFamily: c.heading }, 1),
        text(c, 'Price', c.price.replace(/[.,]00$/, ''), S * 0.06, bottom + S * 0.04, W * 0.42, S * 0.075, onAccent, { fontWeight: 'bold', italic: true, rotation: -3, fontFamily: c.heading, ...lift }, 1));
    }
    const phone = c.b.phone?.trim(), green = '#25D366', dot = phone ? green : c.accent;
    const pw = c.price ? W - m - W * 0.52 : W * 0.6, ph = S * 0.09, px = c.price ? W * 0.52 : (W - pw) / 2, py = H - S * 0.125, cd = ph * 1.15;
    const tx = px + ph * 1.1, tw = px + pw - tx - S * 0.02;
    out.push(L({ type: 'shape', name: 'Order button', shape: 'rect', x: px, y: py, width: pw, height: ph, cornerRadius: ph / 2, fill: '#10301D', fill2: '#04120A', gradientAngle: 180, strokeColor: dot, strokeWidth: S * 0.005, ...pop(S) }),
      L({ type: 'shape', name: 'Order icon circle', shape: 'ellipse', x: px - ph * 0.2, y: py - ph * 0.075, width: cd, height: cd, fill: dot, strokeColor: white, strokeWidth: S * 0.004 }),
      L({ type: 'icon', name: 'Order icon', icon: phone ? 'chat' : 'cart', x: px - ph * 0.2 + cd * 0.22, y: py - ph * 0.075 + cd * 0.22, width: cd * 0.56, height: cd * 0.56, fill: white, strokeWidth: 2.4 }),
      ...(phone
        ? [text(c, 'Order line', `${c.cta} on WhatsApp`, tx, py + ph * 0.12, tw, S * 0.024, white, { fontWeight: 'bold', uppercase: true }, 1),
           text(c, 'Phone', phone, tx, py + ph * 0.42, tw, S * 0.048, white, { fontWeight: 'bold', fontFamily: c.heading }, 1)]
        : [text(c, 'Button text', c.cta, tx, py + ph * 0.3, tw, S * 0.04, white, { fontWeight: 'bold', uppercase: true }, 1)]));
    return { background: bg, layers: out };
  },
};

export const LAYOUTS: LayoutDef[] = [promo, bold, clean, split, sale, spotlight, minimal, editorial];

/** Background treatments drawn as editable layers behind the layout. */
function decorate(doc: Doc, c: C, style: Concept['background']): Doc {
  const { W, H, S } = c, big = Math.max(W, H), base = doc.background.color;
  const tone = contrastText(base);
  let background = doc.background;
  const behind: Layer[] = [];
  if (style === 'spotlight') background = tone === '#FFFFFF'
    ? { type: 'radial', color: shade(base, 0.25), color2: shade(base, -0.55) }
    : { type: 'radial', color: '#FFFFFF', color2: shade(c.primary, 0.75) };
  if (style === 'rays') behind.push(L({ type: 'shape', name: 'Sunburst', shape: 'star', points: 24, innerRatio: 0.04, x: W / 2 - big * 0.9, y: H * 0.5 - big * 0.9, width: big * 1.8, height: big * 1.8, fill: tone, opacity: 0.12 }));
  if (style === 'circles') behind.push(
    L({ type: 'shape', name: 'Circle', shape: 'ellipse', x: W - S * 0.45, y: -S * 0.25, width: S * 0.75, height: S * 0.75, fill: c.accent, opacity: 0.25 }),
    L({ type: 'shape', name: 'Circle', shape: 'ellipse', x: -S * 0.35, y: H - S * 0.5, width: S * 0.9, height: S * 0.9, fill: tone, opacity: 0.1 }),
    L({ type: 'shape', name: 'Circle', shape: 'ellipse', x: W * 0.06, y: H * 0.3, width: S * 0.12, height: S * 0.12, fill: c.accent, opacity: 0.4 }));
  if (style === 'diagonal') behind.push(L({ type: 'shape', name: 'Diagonal band', shape: 'rect', x: -big * 0.2, y: H * 0.62, width: big * 1.6, height: S * 0.32, rotation: -18, fill: tone, opacity: 0.12 }));
  return { background, layers: [...behind, ...doc.layers] };
}

/** Renders a concept into an editable document. */
export function buildConcept(i: LayoutInput & { concept: Concept }): Doc {
  const layout = LAYOUTS.find((l) => l.id === i.concept.layout) ?? bold;
  return decorate(layout.build(i), ctx(i), i.concept.background);
}

/** The area (fractions of the poster) where a concept's layout draws the product, so the image model can put it there; null without a product photo. */
export function productSlot(i: LayoutInput & { concept: Concept }) {
  const { W, H, photo } = ctx(i);
  const l = photo ? buildConcept({ ...i, scene: true }).layers.find((x) => x.name === 'Product photo') : null;
  if (!l) return null;
  const left = Math.max(0, l.x / W), top = Math.max(0, l.y / H);
  return { left, top, width: Math.min(1, (l.x + l.width) / W) - left, height: Math.min(1, (l.y + l.height) / H) - top };
}

export type SceneImage = { id: string; withProduct: boolean; light?: boolean; productBox?: Background['productBox'] };

/** A concept over an AI photo scene. When the scene already shows the product (withProduct), the layout leaves the photo out. */
export function buildScene(i: LayoutInput & { concept: Concept }, bg: SceneImage): Doc {
  const { W, H, S, landscape } = ctx(i), own = ['promo', 'clean', 'split'].includes(i.concept.layout); // these bring their own shading or panels
  const light = !!bg.light && i.concept.layout === 'minimal'; // dark copy on a bright scene
  const doc = buildConcept({ ...i, scene: light ? 'light' : true, concept: { ...i.concept, background: 'layout' },
    ...(bg.withProduct ? { productAssetId: null, product: i.product && { ...i.product, imageAssetId: null } } : {}) });
  const background = { type: 'solid' as const, color: '#111111', assetId: bg.id, overlay: light ? 0 : 0.12, productBox: bg.productBox };
  if (own) return { background, layers: doc.layers };
  // darken only the areas beside the product, and give the copy a shadow, so it reads on a bright photo
  const s = productSlot(i) ?? { left: 0.3, top: 0.3, width: 0.4, height: 0.4 };
  const shade = (x: number, y: number, width: number, height: number, gradientAngle: number) =>
    L({ type: 'shape', name: 'Text shade', shape: 'rect', x, y, width, height, fill: light ? '#FFFFFF' : '#000000', fill2: light ? '#FFFFFF00' : 'transparent', gradientAngle, opacity: 0.8 });
  const end = s.left + s.width, foot = s.top + s.height;
  const shades = !landscape ? [shade(0, 0, W, H * (s.top + 0.06), 180), shade(0, H * (foot - 0.06), W, H * (1.06 - foot), 0)]
    : s.left > 1 - end ? [shade(0, 0, W * (s.left + 0.06), H, 90)] : [shade(W * (end - 0.06), 0, W * (1.06 - end), H, 270)];
  return { background, layers: [...shades, ...doc.layers.map((l) => (!light && l.type === 'text' && !['Button text', 'Sale headline'].includes(l.name ?? '') ? { ...l, ...pop(S) } : l))] };
}

/** Free, local variations (no AI): rotate layouts, backgrounds, brand colour pairings and price-tag styles. */
export function quickConcepts(b: Business, p: Product | null, count: number): Concept[] {
  const colors = (b.brand.colors ?? []).map((x) => x.hex);
  const [c1, c2, c3] = [colors[0] ?? '#1E2A78', colors[1] ?? '#FFC400', colors[2] ?? '#111111'];
  const offer = p?.offer ?? '';
  type Plan = [string, Concept['background'], Concept['badge'], string, string, boolean];
  // Every quick variation uses the house promo style; they differ in colours and background treatment.
  const plans: Plan[] = [
    ['promo', 'layout', 'none', c1, '#E53935', true],
    ['promo', 'rays', 'none', c1, c2, true],
    ['promo', 'spotlight', 'none', '#111111', '#E53935', true],
    ['promo', 'circles', 'none', c1, c2, true],
    ['promo', 'diagonal', 'none', '#111111', c2, true],
    ['promo', 'layout', 'none', c3, c1, true],
  ];

  return plans.slice(0, count).map(([layout, background, badge, primary, accent, uppercase]) => ({
    name: `${LAYOUTS.find((l) => l.id === layout)!.label}${background !== 'layout' ? ` · ${background}` : ''}`,
    rationale: 'Brand layout variation (no AI).', layout, background, badge, primary, accent, uppercase,
    headline: p?.name || b.brand.tagline || b.name, subheadline: '', offer, cta: b.adPreferences.ctas?.[0] || 'Shop now',
  }));
}

export const blankDoc = (b: Business): Doc => ({ background: { type: 'solid', color: b.brand.colors?.[0]?.hex ?? '#FFFFFF' }, layers: [] });

/** Product photo + name + price tag, centred, for "add product" in the editor. */
export function productElements(i: LayoutInput, backgroundColor: string): Layer[] {
  const c = ctx(i), { W, H, S } = c;
  const name = text(c, 'Product name', c.headline, W * 0.1, H * 0.12, W * 0.8, S * 0.07, contrastText(backgroundColor), { fontFamily: c.heading, fontWeight: 'bold', align: 'center' });
  return [...product(c, W * 0.2, H * 0.28, W * 0.6, H * 0.45), name, ...priceBadge(c, W * 0.62, H * 0.62, S * 0.26)];
}
