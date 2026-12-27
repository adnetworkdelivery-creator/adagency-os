import { useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import { api, type Asset, type Business, type Concept, type Product } from '../api.ts';
import { useLoad } from '../ui.tsx';
import type { Doc } from './types.ts';
import { buildConcept, buildScene, productSlot, type SceneImage } from './layouts.ts';
import { DesignPreview } from './render.tsx';
import { QualityReport, useDesignCheck } from './QualityReport.tsx';
import type { Integrations } from './Studio.tsx';
import { Compare } from './Compare.tsx';
import { remember } from './History.tsx';
import { DIRECTIONS, directionConcepts } from '../../../shared/directions.ts';

type Input = Parameters<typeof buildConcept>[0];
const build = (input: Input, scene?: SceneImage) => (scene ? buildScene(input, scene) : buildConcept(input));

/** One design with its automatic checks. */
function ConceptCard({ input, scene, checking, disabled, onOpen }: { input: Input; scene?: SceneImage; checking: boolean; disabled: boolean; onOpen: () => void }) {
  const stage = useRef<Konva.Stage>(null), { width, height, business, product = null, concept, productAssetId } = input;
  const doc = useMemo(() => build(input, scene), [width, height, business, product, concept, productAssetId, scene]);
  const report = useDesignCheck(stage, doc, width, height, product, business);
  return <>
    <button className="layout-card" disabled={disabled} onClick={onOpen} aria-label={`Save all and edit ${concept.name}`}>
      <div className="layout-thumb"><DesignPreview doc={doc} width={width} height={height} maxSize={300} stageRef={stage} /></div>
      <span>{concept.name}</span>
    </button>
    <small className="muted">{concept.rationale}</small>
    {checking && <QualityReport report={report} />}
  </>;
}

type Card = { concept: Concept; scene?: SceneImage; status: 'drawing' | 'ready'; error?: string };

/** Three different designs of one product. Each scene is drawn, retried and redrawn on its own, so one never affects the others. */
export function ThreeConcepts({ business, product, W, H, busy, onSave }: {
  business: Business; product: Product | null; W: number; H: number; busy: boolean; onSave: (items: { doc: Doc; label: string }[], open?: number) => void;
}) {
  const integ = useLoad<Integrations>('/integrations').data;
  const [instruction, setInstruction] = useState('');
  const [headline, setHeadline] = useState('');
  const [cards, setCards] = useState<Card[]>([]);
  const [cutoutId, setCutoutId] = useState<string | null>(null);
  const [working, setWorking] = useState('');
  const [note, setNote] = useState('');
  const [comparing, setComparing] = useState(false);
  const canDraw = !!integ?.imageGen.configured;
  const input = (concept: Concept, cut = cutoutId) => ({ width: W, height: H, business, product, concept, productAssetId: cut });
  const patch = (i: number, p: Partial<Card>) => setCards((cs) => cs.map((c, k) => (k === i ? { ...c, ...p } : c)));

  const draw = async (i: number, concept: Concept, cut = cutoutId) => {
    patch(i, { status: 'drawing', error: undefined });
    try {
      const scene = await api<Asset & SceneImage>('POST', `/businesses/${business.id}/creative/background`, {
        productId: product?.id ?? null, instruction, width: W, height: H, direction: concept.direction, scene: concept.scene, slot: productSlot(input(concept, cut)) ?? undefined });
      patch(i, { status: 'ready', scene });
      return scene;
    } catch (e) { patch(i, { status: 'ready', error: (e as Error).message }); }
  };

  const keep = async (list: { concept: Concept; scene?: SceneImage }[], cut = cutoutId) => {
    const failed = await remember(business.id, { productId: product?.id ?? null, brief: instruction, width: W, height: H, items: list.map((c) => ({ doc: build(input(c.concept, cut), c.scene), label: c.concept.name })) });
    if (failed) setNote((n) => n + failed);
  };
  const redraw = async (i: number, concept: Concept) => { const scene = await draw(i, concept); if (scene) await keep([{ concept, scene }]); };

  const run = async (fresh = false) => {
    setNote(''); setCards([]);
    let cut = cutoutId;
    const notes: string[] = [];
    if (integ?.cutout.available && product?.imageAssetId && !cut) {
      setWorking('Removing the photo background…');
      try { cut = (await api<{ id: string }>('POST', `/assets/${product.imageAssetId}/cutout`)).id; setCutoutId(cut); } catch (e) { notes.push(`Photo background kept: ${(e as Error).message}`); }
    }
    let list: Concept[] = directionConcepts(null, { product, business: business.name, tagline: business.brand.tagline, colours: (business.brand.colors ?? []).map((c) => c.hex), ctas: business.adPreferences.ctas, instruction });
    if (integ?.ai.configured) {
      setWorking('Planning three concepts… a free local AI model can take a few minutes.');
      try {
        const r = await api<{ concepts: Concept[]; cached: boolean; costUsd: number; model: string }>('POST', `/businesses/${business.id}/creative/concepts`, { productId: product?.id ?? null, instruction, width: W, height: H, count: 3, directions: true, fresh });
        list = r.concepts;
        notes.push(r.cached ? 'Same brief as before: plan loaded from the cache.' : r.costUsd ? `Planned by ${r.model} for $${r.costUsd.toFixed(3)}.` : `Planned by ${r.model}, free.`);
      } catch (e) { notes.push(`Built-in briefs used: ${(e as Error).message}`); }
    } else notes.push('Built-in briefs used, because no AI writer is set up on the server.');
    if (!canDraw) notes.push('No photo scenes: they need a free Cloudflare account on the server.');
    if (headline.trim()) list = list.map((c) => ({ ...c, headline: headline.trim() }));
    setCards(list.map((concept) => ({ concept, status: canDraw ? 'drawing' : 'ready' })));
    setNote(notes.join(' '));
    setWorking('');
    const scenes = canDraw ? await Promise.all(list.map((c, i) => draw(i, c, cut))) : [];
    await keep(list.map((concept, i) => ({ concept, scene: scenes[i] })), cut);
  };

  const drawing = cards.some((c) => c.status === 'drawing'), locked = !!working || drawing || busy;
  const items = () => cards.map((c) => ({ doc: build(input(c.concept), c.scene), label: c.concept.name }));

  return (
    <div className="variations">
      <label>What is this poster for? <small className="muted">(optional)</small>
        <textarea value={instruction} onChange={(e) => setInstruction(e.target.value)} maxLength={600} rows={2} placeholder="e.g. Weekend promotion for young families" /></label>
      <label>Your own headline <small className="muted">(optional, used word for word on all three)</small>
        <input value={headline} onChange={(e) => setHeadline(e.target.value)} maxLength={80} /></label>
      <div className="row wrap">
        <button className="btn primary" disabled={locked || !integ} onClick={() => run(cards.length > 0)}>{cards.length ? 'Create three new concepts' : 'Create three concepts'}</button>
        {!cards.length && !working && <span className="muted small">{DIRECTIONS.map((d) => d.label).join(' · ')}</span>}
      </div>
      {working && <p className="muted" role="status"><span className="spinner" /> {working}</p>}
      {note && <p className="muted small" role="status">{note}</p>}
      {cards.length > 0 && <>
        <div className="layout-grid">
          {cards.map((c, i) => (
            <div key={c.concept.direction} className="concept-card wide">
              <ConceptCard input={input(c.concept)} scene={c.scene} checking={c.status === 'ready'} disabled={locked} onOpen={() => onSave(items(), i)} />
              <div role="status">{c.status === 'drawing' ? <small><span className="spinner" /> Drawing the scene…</small> : c.error && <small className="error-text">{c.error}</small>}</div>
              {canDraw && <button className="btn tiny" disabled={c.status === 'drawing' || !!working || busy} onClick={() => redraw(i, c.concept)}>{c.error && !c.scene ? 'Try again' : 'New scene'}</button>}
            </div>
          ))}
        </div>
        <div className="row wrap"><button className="btn primary" onClick={() => setComparing(true)}>Compare side by side</button>
          <button className="btn" disabled={locked} onClick={() => onSave(items())}>Save all three as designs</button>
          <span className="muted small">Click a design to save all three and edit that one.</span></div>
      </>}
      {comparing && <Compare onClose={() => setComparing(false)} items={cards.map((c, i) => ({
        key: c.concept.direction ?? String(i), name: c.concept.name, doc: build(input(c.concept), c.scene), width: W, height: H,
        note: c.status === 'drawing' ? <small role="status"><span className="spinner" /> Drawing the scene…</small> : c.error ? <small className="error-text">{c.error}</small> : <small className="muted">{c.concept.headline}</small>,
        actions: <>
          <button className="btn primary" disabled={locked} onClick={() => onSave([items()[i]], 0)}>Choose and edit</button>
          {canDraw && <button className="btn" disabled={c.status === 'drawing' || !!working || busy} onClick={() => redraw(i, c.concept)}>New scene</button>}
        </> }))} />}
    </div>
  );
}
