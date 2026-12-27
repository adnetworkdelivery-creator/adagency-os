import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import Konva from 'konva';
import { Stage, Layer as KLayer, Group, Rect, Text, Image as KImage, Ellipse, Star, Line, Path } from 'react-konva';
import type { Doc, Layer, Background } from './types.ts';
import { ICONS } from './icons.ts';
import { assetUrl } from '../ui.tsx';

// ---------------------------------------------------------------- loading
const images = new Map<string, Promise<HTMLImageElement>>();
export function loadImage(src: string) {
  if (!images.has(src)) images.set(src, new Promise((resolve, reject) => {
    const img = new window.Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  }));
  return images.get(src)!;
}
export function useAssetImage(assetId?: string | null) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    setImg(null);
    if (!assetId) return;
    let live = true;
    loadImage(assetUrl(assetId)!).then((i) => live && setImg(i), () => {});
    return () => { live = false; };
  }, [assetId]);
  return img;
}

const fontLinks = new Map<string, Promise<void>>();
function ensureFont(family: string) {
  if (!fontLinks.has(family)) fontLinks.set(family, new Promise<void>((resolve) => {
    const href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:ital,wght@0,400;0,700;1,400;1,700&display=block`;
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
    link.onload = link.onerror = () => resolve();
    document.head.appendChild(link);
  }).then(() => Promise.all(['400', '700'].map((w) => document.fonts.load(`${w} 40px "${family}"`).catch(() => null))).then(() => {})));
  return fontLinks.get(family)!;
}
/** Loads Google Fonts; returns a counter that changes when fonts arrive so text can be re-measured. */
export function useFonts(families: string[]) {
  const [epoch, setEpoch] = useState(0);
  const key = families.join('|');
  useEffect(() => {
    let live = true;
    Promise.all(families.map(ensureFont)).then(() => live && setEpoch((e) => e + 1));
    const bump = () => live && setEpoch((e) => e + 1);
    document.fonts.addEventListener('loadingdone', bump);
    return () => { live = false; document.fonts.removeEventListener('loadingdone', bump); };
  }, [key]);
  return epoch;
}

// ---------------------------------------------------------------- helpers
function gradient(w: number, h: number, angle: number, c1: string, c2: string) {
  // gradient line spans exactly the box along its direction (CSS linear-gradient), so it starts and ends at the edges
  const a = ((angle - 90) * Math.PI) / 180, r = Math.abs((w / 2) * Math.cos(a)) + Math.abs((h / 2) * Math.sin(a));
  const [cx, cy, dx, dy] = [w / 2, h / 2, Math.cos(a) * r, Math.sin(a) * r];
  return { fillLinearGradientStartPoint: { x: cx - dx, y: cy - dy }, fillLinearGradientEndPoint: { x: cx + dx, y: cy + dy }, fillLinearGradientColorStops: [0, c1, 1, c2] };
}
const fillProps = (l: Layer, w: number, h: number) => (l.fill2 && l.fill ? gradient(w, h, l.gradientAngle ?? 180, l.fill, l.fill2) : { fill: l.fill ?? '#cccccc' });
const shadowProps = (l: Layer) => (l.shadowBlur || l.shadowOffsetX || l.shadowOffsetY
  ? { shadowColor: l.shadowColor ?? '#000000', shadowBlur: l.shadowBlur ?? 0, shadowOffsetX: l.shadowOffsetX ?? 0, shadowOffsetY: l.shadowOffsetY ?? 0, shadowOpacity: l.shadowOpacity ?? 0.5 }
  : {});
const strokeProps = (l: Layer) => (l.strokeWidth && l.strokeColor ? { stroke: l.strokeColor, strokeWidth: l.strokeWidth } : {});
export const fontStyle = (l: Layer) => `${l.italic ? 'italic ' : ''}${l.fontWeight === 'bold' ? 'bold' : 'normal'}`;
const hit = (w: number, h: number) => <Rect width={w} height={h} fill="rgba(0,0,0,0)" />;

/** Source rectangle for "cover" with zoom and pan (cropX/cropY 0..1). */
export function coverCrop(iw: number, ih: number, w: number, h: number, zoom = 1, px = 0.5, py = 0.5) {
  let cw = iw, ch = iw / (w / h);
  if (ch > ih) { ch = ih; cw = ih * (w / h); }
  cw /= zoom; ch /= zoom;
  return { x: (iw - cw) * px, y: (ih - ch) * py, width: cw, height: ch };
}

// ---------------------------------------------------------------- layer renderers
function ImageLayer({ l }: { l: Layer }) {
  const img = useAssetImage(l.assetId);
  const ref = useRef<Konva.Image>(null);
  const filtered = !!(l.brightness || l.contrast || l.saturation);
  useEffect(() => {
    const node = ref.current;
    if (!node || !img) return;
    if (filtered) {
      node.filters([Konva.Filters.Brighten, Konva.Filters.Contrast, Konva.Filters.HSL]);
      node.cache({ pixelRatio: 3 }); // sharp enough for 3× export
    } else { node.filters([]); node.clearCache(); }
    node.getLayer()?.batchDraw();
  }, [img, filtered, l.brightness, l.contrast, l.saturation, l.width, l.height, l.cropZoom, l.cropX, l.cropY, l.fit, l.cornerRadius]);

  if (!img) return <Rect width={l.width} height={l.height} fill="#8884" stroke="#8888" dash={[12, 8]} />;
  const flip = l.flipX ? { scaleX: -1, offsetX: 0 } : {};
  const common = { ref, image: img, ...shadowProps(l), cornerRadius: l.cornerRadius, brightness: l.brightness ?? 0, contrast: l.contrast ?? 0, saturation: l.saturation ?? 0 };
  if (l.fit === 'contain') {
    const s = Math.min(l.width / img.width, l.height / img.height), dw = img.width * s, dh = img.height * s;
    return <>{hit(l.width, l.height)}<KImage {...common} {...flip} x={(l.width - dw) / 2 + (l.flipX ? dw : 0)} y={(l.height - dh) / 2} width={dw} height={dh} /></>;
  }
  return <KImage {...common} {...flip} x={l.flipX ? l.width : 0} width={l.width} height={l.height} crop={coverCrop(img.width, img.height, l.width, l.height, l.cropZoom, l.cropX, l.cropY)} />;
}

function ShapeLayer({ l }: { l: Layer }) {
  const { width: w, height: h } = l;
  const p = { ...fillProps(l, w, h), ...strokeProps(l), ...shadowProps(l) };
  switch (l.shape) {
    case 'ellipse': return <Ellipse x={w / 2} y={h / 2} radiusX={w / 2} radiusY={h / 2} {...p} />;
    case 'triangle': return <Line points={[w / 2, 0, w, h, 0, h]} closed {...p} />;
    case 'star': return <>{hit(w, h)}<Star x={w / 2} y={h / 2} numPoints={l.points ?? 5} outerRadius={w / 2} innerRadius={(w / 2) * (l.innerRatio ?? 0.4)} scaleY={h / w} {...p} /></>;
    case 'line': return <>{hit(w, h)}<Line points={[0, h / 2, w, h / 2]} stroke={l.fill ?? '#ffffff'} strokeWidth={Math.max(1, l.strokeWidth || h)} lineCap="round" {...shadowProps(l)} /></>;
    default: return <Rect width={w} height={h} cornerRadius={l.cornerRadius} {...p} />;
  }
}

function IconLayer({ l }: { l: Layer }) {
  const icon = ICONS[l.icon ?? 'star'] ?? ICONS.star;
  const color = l.fill ?? '#ffffff';
  return <>{hit(l.width, l.height)}<Path data={icon.d} scaleX={l.width / 24} scaleY={l.height / 24} stroke={color} strokeWidth={l.strokeWidth || 2} fill={l.filled && icon.fillable ? color : undefined} lineCap="round" lineJoin="round" {...shadowProps(l)} /></>;
}

function BadgeLayer({ l, epoch }: { l: Layer; epoch: number }) {
  const { width: w, height: h } = l;
  const p = { ...fillProps(l, w, h), ...strokeProps(l), ...shadowProps(l) };
  // Round badges narrow towards the top and bottom, so keep text inside the middle.
  const textW = l.shape === 'ribbon' ? w - h * 0.35 : l.shape === 'rounded' ? w * 0.86 : w * 0.72;
  const textX = l.shape === 'ribbon' ? h * 0.1 : (w - textW) / 2;
  const main = l.main ?? '';
  const fitW = (t: string | undefined, max: number) => (t ? Math.min(max, textW / Math.max(1, t.length * 0.56)) : 0);
  const [ts, bs] = [fitW(l.top, h * 0.13), fitW(l.bottom, h * 0.12)];
  const ms = Math.min(h * (l.top || l.bottom ? 0.3 : 0.42), textW / Math.max(1, main.length * 0.56));
  const gap = h * 0.03, total = ts + ms + bs + gap * ((l.top ? 1 : 0) + (l.bottom ? 1 : 0));
  let y = (h - total) / 2;
  const line = (text: string | undefined, size: number, bold: boolean, strike = false) => {
    if (!text) return null;
    const node = <Text key={`${text}-${epoch}`} text={text} x={textX} y={y} width={textW} align="center" fontSize={size} fontFamily={l.fontFamily ?? 'Inter'}
      fontStyle={bold ? 'bold' : 'normal'} fill={l.textColor ?? '#111111'} textDecoration={strike ? 'line-through' : ''} wrap="none" ellipsis />;
    y += size + gap;
    return node;
  };
  const shape = {
    circle: <Ellipse x={w / 2} y={h / 2} radiusX={w / 2} radiusY={h / 2} {...p} />,
    burst: <Star x={w / 2} y={h / 2} numPoints={18} outerRadius={w / 2} innerRadius={w * 0.43} scaleY={h / w} {...p} />,
    ribbon: <Line points={[0, 0, w, 0, w - h * 0.3, h / 2, w, h, 0, h]} closed {...p} />,
    rounded: <Rect width={w} height={h} cornerRadius={l.cornerRadius ?? h * 0.18} {...p} />,
  }[(l.shape as 'circle') ?? 'circle'] ?? <Rect width={w} height={h} {...p} />;
  return <>{hit(w, h)}{shape}{line(l.top, ts, false)}{line(main, ms, true)}{line(l.bottom, bs, false, l.strikeBottom)}</>;
}

export function LayerContent({ l, epoch }: { l: Layer; epoch: number }) {
  switch (l.type) {
    case 'text':
      return <Text key={epoch} text={l.uppercase ? (l.text ?? '').toUpperCase() : l.text ?? ''} width={l.width} fontSize={l.fontSize ?? 48}
        fontFamily={l.fontFamily ?? 'Inter'} fontStyle={fontStyle(l)} {...(l.fill2 ? fillProps(l, l.width, l.height) : { fill: l.fill ?? '#ffffff' })} align={l.align ?? 'left'}
        lineHeight={l.lineHeight ?? 1.1} letterSpacing={l.letterSpacing ?? 0} {...strokeProps(l)} fillAfterStrokeEnabled {...shadowProps(l)} />;
    case 'image': return <ImageLayer l={l} />;
    case 'icon': return <IconLayer l={l} />;
    case 'badge': return <BadgeLayer l={l} epoch={epoch} />;
    default: return <ShapeLayer l={l} />;
  }
}

function BackgroundNode({ bg, width, height, onClick }: { bg: Background; width: number; height: number; onClick?: () => void }) {
  const img = useAssetImage(bg.assetId);
  const fill = bg.type === 'linear' && bg.color2 ? gradient(width, height, bg.angle ?? 180, bg.color, bg.color2)
    : bg.type === 'radial' && bg.color2 ? { fillRadialGradientStartPoint: { x: width / 2, y: height / 2 }, fillRadialGradientEndPoint: { x: width / 2, y: height / 2 }, fillRadialGradientStartRadius: 0, fillRadialGradientEndRadius: Math.max(width, height) * 0.75, fillRadialGradientColorStops: [0, bg.color, 1, bg.color2] }
    : { fill: bg.color };
  return (
    <Group onMouseDown={onClick} onTouchStart={onClick} name="background">
      <Rect width={width} height={height} {...fill} />
      {img && <KImage image={img} width={width} height={height} crop={coverCrop(img.width, img.height, width, height)} />}
      {img && !!bg.overlay && <Rect width={width} height={height} fill="#000000" opacity={bg.overlay} />}
    </Group>
  );
}

// ---------------------------------------------------------------- stage
type StageProps = {
  doc: Doc; width: number; height: number; scale: number; stageRef?: RefObject<Konva.Stage | null>;
  epoch: number; editable?: boolean; selected?: string[];
  onBackground?: () => void; onLayerDown?: (id: string, e: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => void;
  onLayerChange?: (id: string, patch: Partial<Layer>) => void; onLayerDblClick?: (id: string) => void;
  onDragMove?: (e: Konva.KonvaEventObject<DragEvent>) => void; children?: ReactNode;
};

export function DesignStage({ doc, width, height, scale, stageRef, epoch, editable, onBackground, onLayerDown, onLayerChange, onLayerDblClick, onDragMove, children }: StageProps) {
  return (
    <Stage ref={stageRef} width={Math.round(width * scale)} height={Math.round(height * scale)} scaleX={scale} scaleY={scale} listening={!!editable}>
      <KLayer>
        <BackgroundNode bg={doc.background} width={width} height={height} onClick={onBackground} />
        {doc.layers.map((l) => (
          <Group key={l.id} id={l.id} name="layer" x={l.x} y={l.y} rotation={l.rotation ?? 0} opacity={l.opacity ?? 1} visible={l.visible !== false}
            draggable={editable && !l.locked} listening={editable && l.visible !== false}
            onMouseDown={(e) => onLayerDown?.(l.id, e)} onTouchStart={(e) => onLayerDown?.(l.id, e)}
            onDblClick={() => onLayerDblClick?.(l.id)} onDblTap={() => onLayerDblClick?.(l.id)} onDragMove={onDragMove}
            onDragEnd={(e) => onLayerChange?.(l.id, { x: Math.round(e.target.x()), y: Math.round(e.target.y()) })}>
            <LayerContent l={l} epoch={epoch} />
          </Group>
        ))}
        {children}
      </KLayer>
    </Stage>
  );
}

/** Read-only render, used for template previews. */
export function DesignPreview({ doc, width, height, maxSize, stageRef }: { doc: Doc; width: number; height: number; maxSize: number; stageRef?: RefObject<Konva.Stage | null> }) {
  const epoch = useFonts([...new Set(doc.layers.map((l) => l.fontFamily).filter((f): f is string => !!f))]);
  return <DesignStage doc={doc} width={width} height={height} scale={maxSize / Math.max(width, height)} epoch={epoch} stageRef={stageRef} />;
}

// ---------------------------------------------------------------- export
/** Renders the stage without editor overlays (selection box, guides). */
export function snapshot(stage: Konva.Stage, opts: Parameters<Konva.Stage['toDataURL']>[0]) {
  const ui = stage.find('.ui');
  ui.forEach((n) => n.hide());
  try { return stage.toDataURL(opts); } finally { ui.forEach((n) => n.show()); }
}

/** The design at exactly W×H (times `mult`); scaling the on-screen canvas up can be a pixel off. */
export function fullSize(stage: Konva.Stage, W: number, H: number, mult: number, opts: { mimeType: string; quality: number }) {
  const size = stage.size(), scale = stage.scaleX();
  stage.size({ width: W, height: H }); stage.scale({ x: 1, y: 1 });
  try { return snapshot(stage, { ...opts, pixelRatio: mult }); } finally { stage.size(size); stage.scale({ x: scale, y: scale }); stage.draw(); }
}

export async function downloadDesign(stage: Konva.Stage, W: number, H: number, type: 'png' | 'jpeg', name: string, mult = 1) {
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(r));
  const href = fullSize(stage, W, H, mult, { mimeType: `image/${type}`, quality: 0.95 });
  const file = (name || 'design').replace(/[^\w\- ]/g, '').replace(/\s+/g, ' ').trim();
  Object.assign(document.createElement('a'), { href, download: `${file}-${W * mult}x${H * mult}.${type === 'jpeg' ? 'jpg' : 'png'}` }).click();
}
