// The three poster directions. Each has its own layout, colours, scene and light, so the designs differ even without an AI model.
// Used by the studio (web) and the creative director and image prompts (server).

export const DIRECTION_IDS = ['minimalist', 'commercial', 'editorial'] as const;
export type DirectionId = (typeof DIRECTION_IDS)[number];
export type Direction = { id: DirectionId; label: string; summary: string; layout: string; badge: 'burst' | 'none'; uppercase: boolean; scene: string; look: string };

export const DIRECTIONS: Direction[] = [
  { id: 'minimalist', label: 'Premium Minimalist', summary: 'Calm, bright and spacious', layout: 'minimal', badge: 'none', uppercase: false,
    scene: 'A pale stone surface against a plain, seamless off-white wall, nothing else in the frame',
    look: 'Premium minimalist still life. Soft diffused daylight from one side, gentle long shadow, palette of off-white, cream and pale grey, very bright, large empty areas, eye-level camera, 85mm lens' },
  { id: 'commercial', label: 'Bold Commercial', summary: 'Bright, energetic and price-led', layout: 'bold', badge: 'burst', uppercase: true,
    scene: 'A glossy studio stage with simple bold geometric shapes behind the product',
    look: 'High-impact retail advertising. Punchy studio strobe light with crisp highlights, saturated colours, strong contrast, clean reflections on the floor, slightly low hero angle, 35mm lens' },
  { id: 'editorial', label: 'Cinematic Editorial', summary: 'Moody, dramatic, magazine style', layout: 'editorial', badge: 'none', uppercase: false,
    scene: 'A believable real-life setting where the product is used, at dusk',
    look: 'Cinematic magazine photograph. Low-key light from a single warm source with a cool rim light, deep shadows, light haze, dark teal and amber grading, wide environmental framing, 50mm anamorphic lens, subtle film grain' },
];

export type DirectionConcept = {
  direction: DirectionId; scene: string; name: string; rationale: string; layout: string; background: 'layout';
  headline: string; subheadline: string; offer: string; cta: string; primary: string; accent: string; badge: 'burst' | 'none'; uppercase: boolean; features: [];
};
type Facts = { product?: { name: string; description?: string; category?: string; offer?: string } | null; business: string; tagline?: string; colours: string[]; ctas?: string[]; instruction?: string };

const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
const numbers = (t: string) => t.match(/\d+(?:[.,]\d+)?/g) ?? [];
export const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** True when `a` can be made into `b` with one or two typing slips. */
export function nearly(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) row = row.reduce<number[]>((next, up, j) => [...next, j ? Math.min(up + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) : i], []);
  return row[b.length] <= (b.length > 5 ? 2 : 1);
}

/**
 * One concept per direction. `raw` is untrusted model output ({ minimalist: { headline, subheadline, scene, rationale }, … }) or null for the
 * built-in briefs. The offer is always the saved one, and copy with an invented number or a misspelt product name is replaced.
 */
export function directionConcepts(raw: unknown, f: Facts): DirectionConcept[] {
  const p = f.product, source = [p?.name, p?.description, p?.category, p?.offer, f.instruction, f.tagline, f.business].join(' ');
  const known = new Set(numbers(source)), vocabulary = new Set(words(source)), nameWords = words(p?.name ?? '').filter((w) => w.length > 4);
  const faithful = (t: string) => numbers(t).every((n) => known.has(n)) && !words(t).some((w) => !vocabulary.has(w) && nameWords.some((n) => nearly(w, n)));
  const [c1, c2] = [f.colours[0] ?? '#1E2A78', f.colours[1] ?? '#FFC400'];
  return DIRECTIONS.map((d) => {
    const r = ((raw ?? {}) as Record<string, unknown>)[d.id] as Record<string, unknown> | undefined;
    const headline = clip(r?.headline, 80), subheadline = clip(r?.subheadline, 140);
    return {
      direction: d.id, name: d.label, rationale: clip(r?.rationale, 240) || d.summary, scene: clip(r?.scene, 300) || d.scene,
      layout: d.layout, background: 'layout', badge: d.badge, uppercase: d.uppercase, features: [],
      headline: headline && faithful(headline) ? headline : p?.name || f.tagline || f.business, subheadline: faithful(subheadline) ? subheadline : '',
      offer: p?.offer ?? '', cta: f.ctas?.[0] || 'Shop now', primary: d.id === 'editorial' ? '#14110F' : c1, accent: c2,
    };
  });
}
