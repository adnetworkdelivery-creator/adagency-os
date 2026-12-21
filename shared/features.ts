// Selling points shown as icon rows on the promo poster ("EASY TO FLY · Beginner friendly").
// Used by the layout engine (web) and the AI art director's sanitizer (server).

export const FEATURE_ICONS = ['smile', 'shield', 'rotate', 'sun', 'zap', 'wifi', 'battery', 'truck', 'gift', 'award', 'tag', 'clock', 'heart', 'star', 'check', 'thumbsup'] as const;
export type FeatureIcon = (typeof FEATURE_ICONS)[number];
export type Feature = { icon: FeatureIcon; title: string; sub: string };

const KEYWORDS: [RegExp, FeatureIcon][] = [
  [/easy|beginner|simple|kid|child/i, 'smile'],
  [/wifi|wi-fi|signal|ghz|remote|wireless|bluetooth|connect/i, 'wifi'],
  [/durab|strong|tough|last|protect|warrant|guarantee|safe|secure/i, 'shield'],
  [/360|flip|stunt|rotat|spin|turn/i, 'rotate'],
  [/led|light|bright|night|glow/i, 'sun'],
  [/batter|recharg|charg|usb|power|playtime/i, 'battery'],
  [/gyro|stable|smooth|fast|speed|quick|turbo/i, 'zap'],
  [/deliver|shipping|ship/i, 'truck'],
  [/gift|present|christmas|birthday/i, 'gift'],
  [/quality|premium|best|original|genuine|award/i, 'award'],
  [/price|discount|offer|deal|save/i, 'tag'],
  [/hour|minute|time|day/i, 'clock'],
  [/love|favou?rite/i, 'heart'],
];
export const featureIcon = (text: string): FeatureIcon => KEYWORDS.find(([re]) => re.test(text))?.[1] ?? 'check';

/**
 * Reads selling points from a product description written one per line (or separated by • ; |),
 * each "Title - short detail" or "Title: detail". A plain sentence is not a feature list.
 */
export function parseFeatures(description: string | null | undefined, max = 7): Feature[] {
  const items = (description ?? '').split(/\r?\n|•|;|\|/).map((x) => x.replace(/^[\s\-*✓✔·]+/, '').trim()).filter((x) => x.length >= 3 && x.length <= 80);
  if (items.length < 2) return [];
  return items.slice(0, max).map((x) => {
    const [title, ...rest] = x.split(/\s[-–—]\s|:\s*/);
    return { icon: featureIcon(x), title: title.trim().slice(0, 24), sub: rest.join(' ').trim().slice(0, 32) };
  });
}
