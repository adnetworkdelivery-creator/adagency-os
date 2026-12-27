import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import type { Doc } from './types.ts';
import { DesignPreview } from './render.tsx';
import { Compare } from './Compare.tsx';

type Item = { name: string; document: Doc };
type Generation = { id: string; productId: string | null; productName: string | null; brief: string; width: number; height: number; items: Item[]; createdBy: string | null; createdAt: string };
const PAGE = 10; // the server's page size

/** Keeps a finished set in the business's history. Returns a note only when that failed. */
export const remember = (businessId: string, set: { productId: string | null; brief: string; width: number; height: number; items: { doc: Doc; label: string }[] }) =>
  api('POST', `/businesses/${businessId}/generations`, { ...set, items: set.items.map((i) => ({ name: i.label, document: i.doc })) })
    .then(() => '', (e: Error) => ` Not kept in History: ${e.message}`);

/** Everything the studio made for this business, newest first. */
export function History({ businessId, onSave }: { businessId: string; onSave: (g: { name: string; width: number; height: number; document: Doc; productId: string | null }) => void }) {
  const [list, setList] = useState<Generation[]>([]);
  const [state, setState] = useState<'loading' | 'more' | 'end'>('loading');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Generation | null>(null);
  const load = async (before?: string) => {
    setState('loading'); setError('');
    try {
      const page = await api<Generation[]>('GET', `/businesses/${businessId}/generations${before ? `?before=${encodeURIComponent(before)}` : ''}`);
      setList((l) => (before ? [...l, ...page] : page));
      setState(page.length < PAGE ? 'end' : 'more');
    } catch (e) { setError((e as Error).message); setState('more'); }
  };
  useEffect(() => { load(); }, [businessId]);
  const save = (g: Generation, it: Item) => onSave({ name: `${g.productName ?? 'Poster'} · ${it.name}`.slice(0, 120), width: g.width, height: g.height, document: it.document, productId: g.productId });

  return <>
    <p className="muted">Every set the studio made, exactly as it was made. Check the price and offer before you reuse an older poster.</p>
    {error && <div className="error" role="alert">{error}</div>}
    {!list.length && state === 'end' && <div className="card empty">Nothing here yet. Posters you create are kept here, even if you don't save them.</div>}
    {list.map((g) => (
      <article key={g.id} className="card">
        <div className="row wrap">
          <div><b>{g.productName ?? 'No product'}</b> <span className="muted">{new Date(g.createdAt).toLocaleString()}{g.createdBy && `, ${g.createdBy}`}, {g.width}×{g.height}</span>{g.brief && <div>{g.brief}</div>}</div>
          {g.items.length > 1 && <button className="btn push" onClick={() => setOpen(g)}>Compare</button>}
        </div>
        <div className="layout-grid">
          {g.items.map((it, i) => (
            <button key={i} className="layout-card" onClick={() => save(g, it)} aria-label={`Save ${it.name} as a design and edit it`}>
              <div className="layout-thumb"><DesignPreview doc={it.document} width={g.width} height={g.height} maxSize={180} /></div>
              <span>{it.name}</span>
            </button>
          ))}
        </div>
      </article>
    ))}
    {state === 'loading' ? <p className="muted" role="status">Loading…</p> : state === 'more' && <button className="btn" onClick={() => load(list.at(-1)?.createdAt)}>{list.length ? 'Show older' : 'Try again'}</button>}
    {open && <Compare onClose={() => setOpen(null)} items={open.items.map((it, i) => ({ key: String(i), name: it.name, doc: it.document, width: open.width, height: open.height,
      actions: <button className="btn primary" onClick={() => save(open, it)}>Save and edit</button> }))} />}
  </>;
}
