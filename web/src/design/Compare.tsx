import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type Konva from 'konva';
import type { Doc } from './types.ts';
import { DesignPreview, downloadDesign } from './render.tsx';

export type CompareItem = { key: string; name: string; note?: ReactNode; doc: Doc; width: number; height: number; actions?: ReactNode };

/** Two or more designs next to each other, as large as the window allows and all at the same height or width. */
export function Compare({ items, onClose }: { items: CompareItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  // On a phone the designs keep a readable size and scroll sideways.
  const column = Math.max(240, (window.innerWidth - 80) / items.length - 24), height = window.innerHeight * 0.66;
  return (
    <dialog ref={ref} className="compare" aria-label="Compare designs" onClose={onClose}>
      <div className="row"><h2>Compare</h2><button className="btn push" onClick={() => ref.current?.close()}>Close</button></div>
      <div className="compare-row" tabIndex={0} role="group" aria-label="Designs">
        {items.map(({ key, ...it }) => <Sheet key={key} {...it} size={Math.min(column / it.width, height / it.height) * Math.max(it.width, it.height)} />)}
      </div>
    </dialog>
  );
}

function Sheet({ name, note, doc, width, height, actions, size }: Omit<CompareItem, 'key'> & { size: number }) {
  const stage: RefObject<Konva.Stage | null> = useRef(null);
  return (
    <figure>
      <DesignPreview doc={doc} width={width} height={height} maxSize={size} stageRef={stage} />
      <figcaption><b>{name}</b>{note}</figcaption>
      <div className="row wrap">{actions}<button className="btn" onClick={() => downloadDesign(stage.current!, width, height, 'png', name)}>Download PNG</button></div>
    </figure>
  );
}
