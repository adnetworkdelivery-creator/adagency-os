// Mirrors server/designs.ts documentSchema. Coordinates are design pixels; every layer is a box (x, y, width, height).
export type Background = { type: 'solid' | 'linear' | 'radial'; color: string; color2?: string; angle?: number; assetId?: string | null; overlay?: number;
  /** Where an AI photo shows the product, as fractions of that photo. */ productBox?: { left: number; top: number; width: number; height: number } };

export type Layer = {
  id: string; type: 'text' | 'image' | 'shape' | 'icon' | 'badge'; name?: string;
  x: number; y: number; width: number; height: number; rotation?: number; opacity?: number; visible?: boolean; locked?: boolean;
  shadowColor?: string; shadowBlur?: number; shadowOffsetX?: number; shadowOffsetY?: number; shadowOpacity?: number;
  fill?: string; strokeColor?: string; strokeWidth?: number; cornerRadius?: number; fontFamily?: string;
  // text
  text?: string; fontSize?: number; fontWeight?: 'normal' | 'bold'; italic?: boolean; align?: 'left' | 'center' | 'right';
  lineHeight?: number; letterSpacing?: number; uppercase?: boolean;
  // image
  assetId?: string; fit?: 'cover' | 'contain'; cropZoom?: number; cropX?: number; cropY?: number;
  brightness?: number; contrast?: number; saturation?: number; flipX?: boolean;
  // shape / badge
  shape?: 'rect' | 'ellipse' | 'triangle' | 'star' | 'line' | 'circle' | 'burst' | 'rounded' | 'ribbon';
  fill2?: string; gradientAngle?: number; points?: number; innerRatio?: number;
  // icon
  icon?: string; filled?: boolean;
  // badge
  textColor?: string; top?: string; main?: string; bottom?: string; strikeBottom?: boolean;
};

export type Doc = { background: Background; layers: Layer[] };

export type Design = { id: string; businessId: string; productId: string | null; name: string; width: number; height: number; version: number; document: Doc; thumbnail?: string; updatedAt: string };

export const FORMATS = [
  { id: 'square', label: 'Facebook / Instagram feed (1:1)', width: 1080, height: 1080 },
  { id: 'portrait', label: 'Feed portrait (4:5)', width: 1080, height: 1350 },
  { id: 'story', label: 'Stories / Reels / TikTok (9:16)', width: 1080, height: 1920 },
  { id: 'landscape', label: 'Link ad / website banner (1.91:1)', width: 1200, height: 628 },
  { id: 'wide', label: 'Full HD banner (16:9)', width: 1920, height: 1080 },
  { id: 'hero', label: 'Website hero banner (wide)', width: 1920, height: 700 },
  { id: 'a4', label: 'A4 print poster (300 dpi)', width: 2480, height: 3508 },
] as const;

export const newId = () => Math.random().toString(36).slice(2, 10);

/** Black or white, whichever reads better on `hex` (WCAG relative luminance). */
export function contrastText(hex: string) {
  const c = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(c.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#111111' : '#FFFFFF';
}

/** All font families a document uses (so they can be loaded before drawing). */
export const docFonts = (doc: Doc) => [...new Set(doc.layers.map((l) => l.fontFamily).filter((f): f is string => !!f))];
