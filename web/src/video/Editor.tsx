import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, type Asset, type Business, type Me } from '../api.ts';
import { FONTS, useLoad } from '../ui.tsx';
import { fmtDur, type Media } from '../Media.tsx';
import { Preview } from './preview.ts';
import { AudioTools } from './AudioTools.tsx';
import { AdaptDialog, PlacementChecks, SafeZone, SafeZonePicker, safeOf } from '../Platforms.tsx';
import { adaptVideo, unionSafe } from '../../../shared/platforms.ts';
import type { Video } from './Studio.tsx';
import { clipEnd, clipLength, docDuration, FORMATS, MAX_DURATION, type AudioClip, type Box, type Clip, type TextClip, type Track, type VideoDoc, type VisualClip } from '../../../shared/timeline.ts';

type Render = { id: string; status: 'queued' | 'rendering' | 'ready' | 'failed'; progress: number; error: string | null; duration: number; width: number; height: number; sizeBytes: number | null; createdAt: string };

const uid = () => `c${Math.random().toString(36).slice(2, 10)}`;
const round = (n: number) => Math.round(n * 1000) / 1000;
const isVisual = (c: Clip): c is VisualClip => c.type === 'video' || c.type === 'image';
const BOXES: Record<string, Box> = {
  Full: { x: 0, y: 0, w: 1, h: 1 }, 'Left half': { x: 0, y: 0, w: 0.5, h: 1 }, 'Right half': { x: 0.5, y: 0, w: 0.5, h: 1 },
  'Top half': { x: 0, y: 0, w: 1, h: 0.5 }, 'Bottom half': { x: 0, y: 0.5, w: 1, h: 0.5 },
  'Picture in picture': { x: 0.6, y: 0.62, w: 0.36, h: 0.34 }, 'Logo corner': { x: 0.74, y: 0.03, w: 0.23, h: 0.13 },
};
const visualDefaults = { speed: 1, volume: 1, fit: 'cover' as const, box: BOXES.Full, zoom: 1, panX: 0, panY: 0, brightness: 0, contrast: 1, saturation: 1, transition: { type: 'none' as const, duration: 0.5 } };

export function VideoEditor({ me }: { me: Me }) {
  const { id } = useParams();
  const video = useLoad<Video>(`/videos/${id}`);
  if (video.error) return <div className="card empty">{video.error} <Link to="/studio/video">Back to videos</Link></div>;
  if (!video.data) return <div className="muted">Loading…</div>;
  return <EditorBody key={video.data.id} video={video.data} canWrite={me.permissions.includes('business:write')} />;
}

function EditorBody({ video, canWrite }: { video: Video; canWrite: boolean }) {
  const [doc, setDoc] = useState<VideoDoc>(video.document);
  const [name, setName] = useState(video.name);
  const [selected, setSelected] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [pps, setPps] = useState(40); // timeline pixels per second
  const [adapting, setAdapting] = useState(false);
  const [renderCopies, setRenderCopies] = useState(true);
  const [safeId, setSafeId] = useState('');
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'unsaved' | string>('saved');
  const docRef = useRef(doc); docRef.current = doc;
  const version = useRef(video.version);
  const hist = useRef<{ past: VideoDoc[]; future: VideoDoc[]; key?: string; at: number }>({ past: [], future: [], at: 0 });
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<Preview | null>(null);

  const business = useLoad<Business>(`/businesses/${video.businessId}`).data;
  const mediaLoad = useLoad<Media[]>(`/businesses/${video.businessId}/media`);
  const mediaList = mediaLoad.data ?? [];
  const assets = (useLoad<Asset[]>(`/businesses/${video.businessId}/assets`).data ?? []);
  const media = useMemo(() => new Map(mediaList.map((m) => [m.id, m])), [mediaList]);
  const duration = docDuration(doc);

  // ---------- history + autosave
  const commit = useCallback((next: VideoDoc, opts: { key?: string; before?: VideoDoc } = {}) => {
    const h = hist.current, now = Date.now();
    const coalesce = opts.key && h.key === opts.key && now - h.at < 800;
    if (!coalesce) { h.past.push(opts.before ?? docRef.current); if (h.past.length > 100) h.past.shift(); }
    h.future = []; h.key = opts.key; h.at = now;
    setDoc(next);
  }, []);
  const undo = () => { const h = hist.current; const prev = h.past.pop(); if (prev) { h.future.push(docRef.current); h.key = undefined; setDoc(prev); } };
  const redo = () => { const h = hist.current; const next = h.future.pop(); if (next) { h.past.push(docRef.current); h.key = undefined; setDoc(next); } };

  const first = useRef(true);
  const save = useCallback(async () => {
    setSaveState('saving');
    try {
      const r = await api<Video>('PUT', `/videos/${video.id}`, { version: version.current, name: name.trim() || video.name, document: docRef.current });
      version.current = r.version; setSaveState('saved'); return true;
    } catch (e) {
      setSaveState(e instanceof ApiError && e.status === 409 ? 'Changed elsewhere — reload the page' : `Not saved: ${(e as Error).message}`);
      return false;
    }
  }, [video.id, video.name, name]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!canWrite) return;
    setSaveState('unsaved');
    const t = setTimeout(save, 800);
    return () => clearTimeout(t);
  }, [doc, name, canWrite, save]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (saveState !== 'saved') e.preventDefault(); };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [saveState]);

  // ---------- preview
  useEffect(() => {
    const p = new Preview(canvas.current!, () => docRef.current);
    p.onTime = (t, pl) => { setTime(t); setPlaying(pl); };
    preview.current = p;
    p.seek(0);
    return () => p.dispose();
  }, []);
  const fit = Math.min(640 / doc.width, 400 / doc.height);
  const cw = Math.round(doc.width * fit), ch = Math.round(doc.height * fit);
  useEffect(() => { preview.current?.sync(); preview.current?.draw(); }, [doc, cw, ch]);
  const fonts = [...new Set(doc.tracks.flatMap((t) => t.clips.flatMap((c) => (c.type === 'text' ? [c.font] : []))))].join('|');
  useEffect(() => {
    for (const family of fonts.split('|').filter(Boolean)) {
      const id = `gf-${family}`;
      if (!document.getElementById(id)) document.head.appendChild(Object.assign(document.createElement('link'), { id, rel: 'stylesheet', href: `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@400;700&display=swap` }));
      document.fonts.load(`700 20px "${family}"`).then(() => preview.current?.redraw(), () => {});
    }
  }, [fonts]);
  const seek = (t: number) => preview.current?.seek(Math.min(Math.max(0, t), Math.max(duration, 0)));
  const toggle = () => (preview.current?.playing ? preview.current.pause() : preview.current?.play());

  // ---------- clip operations
  const find = (cid: string | null) => {
    for (const [ti, t] of doc.tracks.entries()) { const ci = t.clips.findIndex((c) => c.id === cid); if (ci >= 0) return { ti, ci, track: t, clip: t.clips[ci] }; }
    return null;
  };
  const sel = find(selected);
  const withTracks = (fn: (tracks: Track[]) => void, base = doc) => { const tracks = structuredClone(base.tracks); fn(tracks); return { ...base, tracks }; };
  const updateClip = (cid: string, patch: Partial<Clip>, key?: string) =>
    commit(withTracks((tracks) => { for (const t of tracks) t.clips = t.clips.map((c) => (c.id === cid ? ({ ...c, ...patch } as Clip) : c)); }), { key: key && `${cid}:${key}` });
  const trackEnd = (t: Track) => Math.max(0, ...t.clips.map(clipEnd));
  const firstTrack = (kind: Track['kind'], index = 0) => doc.tracks.filter((t) => t.kind === kind)[index] ?? doc.tracks.find((t) => t.kind === kind);
  const addClip = (trackId: string | undefined, clip: Clip, kind: Track['kind']) => {
    let tid = trackId;
    const next = withTracks((tracks) => {
      if (!tid) { tid = uid(); tracks.push({ id: tid, kind, muted: false, hidden: false, clips: [] }); }
      tracks.find((t) => t.id === tid)!.clips.push(clip);
    });
    commit(next); setSelected(clip.id);
  };
  const addMedia = (m: Media) => {
    if (m.kind === 'video') {
      const t = firstTrack('video');
      addClip(t?.id, { id: uid(), type: 'video', mediaId: m.id, start: t ? trackEnd(t) : 0, in: 0, out: round(m.duration), ...visualDefaults }, 'video');
    } else {
      const t = firstTrack('audio');
      addClip(t?.id, { id: uid(), type: 'audio', mediaId: m.id, start: m.purpose === 'music' ? 0 : round(time), in: 0, out: round(Math.min(m.duration, MAX_DURATION)), volume: m.purpose === 'music' ? 0.6 : 1, fadeIn: 0, fadeOut: m.purpose === 'music' ? 1 : 0 }, 'audio');
    }
  };
  const addImage = (a: Asset, overlay: boolean) => {
    const t = firstTrack('video', overlay ? 1 : 0);
    const len = overlay ? Math.max(1, round(duration - time)) : 3;
    addClip(t?.id, { id: uid(), type: 'image', assetId: a.id, start: overlay ? round(time) : t ? trackEnd(t) : 0, in: 0, out: len, ...visualDefaults,
      ...(overlay ? { fit: 'contain' as const, box: BOXES['Logo corner'] } : { zoom: 1.05 }) }, 'video');
  };
  const addText = () => {
    const brand = business?.brand;
    addClip(firstTrack('text')?.id, { id: uid(), type: 'text', start: round(time), duration: 3, text: business?.name ?? 'Your text', font: brand?.headingFont || 'Montserrat', bold: true, size: 72,
      color: '#FFFFFF', background: brand?.colors?.[0]?.hex ? `${brand.colors[0].hex}E6` : null, x: 0.5, y: 0.82, align: 'center', animation: 'slide-up' }, 'text');
  };
  const removeSelected = () => { if (!sel) return; commit(withTracks((tracks) => { tracks[sel.ti].clips.splice(sel.ci, 1); })); setSelected(null); };
  const duplicateSelected = () => {
    if (!sel) return;
    const copy = { ...structuredClone(sel.clip), id: uid(), start: round(clipEnd(sel.clip)) };
    commit(withTracks((tracks) => { tracks[sel.ti].clips.push(copy); })); setSelected(copy.id);
  };
  const splitSelected = () => {
    const target = sel && time > sel.clip.start + 0.05 && time < clipEnd(sel.clip) - 0.05 ? sel
      : doc.tracks.flatMap((track, ti) => track.clips.map((clip, ci) => ({ ti, ci, track, clip }))).find((x) => time > x.clip.start + 0.05 && time < clipEnd(x.clip) - 0.05);
    if (!target) return;
    const c = target.clip, t = round(time);
    let a: Clip, b: Clip;
    if (c.type === 'text') { a = { ...c, duration: round(t - c.start) }; b = { ...c, id: uid(), start: t, duration: round(clipEnd(c) - t) }; }
    else {
      const cut = round(c.in + (t - c.start) * (c.type === 'audio' ? 1 : c.speed));
      a = { ...c, out: cut, ...(c.type === 'audio' ? { fadeOut: 0 } : {}) } as Clip;
      b = { ...c, id: uid(), start: t, in: c.type === 'image' ? 0 : cut, out: c.type === 'image' ? round(c.out - (cut - c.in)) : c.out, ...(c.type === 'audio' ? { fadeIn: 0 } : { transition: { type: 'none', duration: 0.5 } }) } as Clip;
    }
    commit(withTracks((tracks) => { tracks[target.ti].clips.splice(target.ci, 1, a, b); })); setSelected(b.id);
  };

  // ---------- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === ' ') { e.preventDefault(); toggle(); }
      else if (!canWrite) return;
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
      else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelected(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); }
      else if (e.key.toLowerCase() === 's' && !mod) splitSelected();
      else if (e.key === 'ArrowLeft') seek(time - 1 / doc.fps);
      else if (e.key === 'ArrowRight') seek(time + 1 / doc.fps);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  // ---------- renders
  const renders = useLoad<Render[]>(`/videos/${video.id}/renders`);
  const rendering = renders.data?.some((r) => r.status === 'queued' || r.status === 'rendering');
  useEffect(() => { if (!rendering) return; const t = setInterval(renders.reload, 2000); return () => clearInterval(t); }, [rendering, renders.reload]);
  const startRender = async () => {
    if (saveState !== 'saved' && !(await save())) return;
    try { await api('POST', `/videos/${video.id}/render`); renders.reload(); } catch (e) { alert((e as Error).message); }
  };

  const label = (c: Clip) => c.type === 'text' ? c.text.split('\n')[0] : c.type === 'image' ? assets.find((a) => a.id === c.assetId)?.filename ?? 'Image' : media.get(c.mediaId!)?.title ?? 'Missing media';

  return (
    <div className="video-editor">
      {adapting && <AdaptDialog kind="video" width={doc.width} height={doc.height} onClose={() => setAdapting(false)}
        extra={<label className="row small"><input type="checkbox" checked={renderCopies} onChange={(e) => setRenderCopies(e.target.checked)} /> Render each copy to MP4 now</label>}
        onAdapt={async (g) => {
          const v = await api<{ id: string }>('POST', `/businesses/${video.businessId}/videos`, { name: `${name} · ${g.map((p) => p.label).join(', ')}`.slice(0, 120), document: adaptVideo(doc, g[0].width, g[0].height, unionSafe(g)) });
          if (renderCopies) await api('POST', `/videos/${v.id}/render`);
          const tooLong = g.filter((p) => p.maxSeconds && duration > p.maxSeconds + 0.5).map((p) => p.label);
          return { href: `/studio/video/${v.id}`, warning: tooLong.length ? `longer than recommended for ${tooLong.join(', ')}` : undefined };
        }} />}
      <div className="ve-head">
        <Link to="/studio/video" className="btn">← Videos</Link>
        <input className="ve-name" value={name} maxLength={120} disabled={!canWrite} onChange={(e) => setName(e.target.value)} aria-label="Video name" />
        <span className="muted small">{canWrite ? (saveState === 'saved' ? 'All changes saved' : saveState === 'saving' ? 'Saving…' : saveState === 'unsaved' ? 'Unsaved changes' : saveState) : 'Read only'}</span>
        {canWrite && <>
          <button className="btn" onClick={undo} disabled={!hist.current.past.length} title="Undo (Ctrl+Z)">↶</button>
          <button className="btn" onClick={redo} disabled={!hist.current.future.length} title="Redo (Ctrl+Shift+Z)">↷</button>
          <button className="btn" onClick={() => setAdapting(true)} disabled={!duration}>Adapt to platforms</button>
          <button className="btn primary" onClick={startRender} disabled={!duration || rendering}>{rendering ? 'Rendering…' : 'Render MP4'}</button>
        </>}
      </div>

      <div className="ve-main">
        {canWrite && <aside className="ve-bin card">
          <h3>Media</h3>
          <button className="btn wide" onClick={addText}>+ Text / caption</button>
          {mediaList.length === 0 && <p className="muted small">Upload clips and music in the <Link to="/assets">Media Library</Link>.</p>}
          {mediaList.filter((m) => m.status !== 'failed').map((m) => (
            <button key={m.id} className="bin-item" onClick={() => addMedia(m)} title={`Add ${m.title}`} disabled={m.status !== 'ready'}>
              {m.hasPoster ? <img src={`/api/media/${m.id}/file?variant=poster`} alt="" /> : <span className="bin-icon">{m.kind === 'video' ? '▶' : '♪'}</span>}
              <span><b>{m.title}</b><small className="muted">{m.status === 'ready' ? `${fmtDur(m.duration)} · ${m.purpose.replace('_', ' ')}` : 'Processing…'}</small></span>
            </button>
          ))}
          {assets.length > 0 && <h3>Images</h3>}
          {assets.map((a) => (
            <div key={a.id} className="bin-item">
              <img src={`/api/assets/${a.id}/file`} alt="" />
              <span><b>{a.filename}</b><span className="row"><button className="btn tiny" onClick={() => addImage(a, false)}>+ Slide</button><button className="btn tiny" onClick={() => addImage(a, true)}>+ Overlay</button></span></span>
            </div>
          ))}
        </aside>}

        <div className="ve-stage">
          <div className="ve-canvas" style={{ width: cw, height: ch }}>
            <canvas ref={canvas} width={cw} height={ch} style={{ width: cw, height: ch }} onClick={toggle} aria-label="Video preview" />
            {safeOf(safeId) && <SafeZone safe={safeOf(safeId)!} />}
          </div>
          <div className="ve-transport">
            <button className="btn" onClick={() => seek(0)} aria-label="Go to start">⏮</button>
            <button className="btn primary" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>{playing ? '❚❚' : '▶'}</button>
            <span className="mono">{fmtTime(time)} / {fmtTime(duration)}</span>
            <span className="muted small">{doc.width}×{doc.height}</span>
            <SafeZonePicker width={doc.width} height={doc.height} value={safeId} onChange={setSafeId} />
          </div>
        </div>

        <aside className="ve-inspector card">
          <RenderList renders={renders.data ?? []} onDelete={async (r) => { await api('DELETE', `/renders/${r.id}`).catch((e) => alert(e.message)); renders.reload(); }} canWrite={canWrite} />
          {sel ? <Inspector clip={sel.clip} media={sel.clip.type !== 'text' && sel.clip.type !== 'image' ? media.get(sel.clip.mediaId!) : undefined}
            disabled={!canWrite} onChange={(patch, key) => updateClip(sel.clip.id, patch, key)} onDelete={removeSelected} onDuplicate={duplicateSelected} onSplit={splitSelected} />
            : <>
              <ProjectPanel doc={doc} disabled={!canWrite} onChange={(patch, key) => commit({ ...doc, ...patch }, { key })} />
              {canWrite && <AudioTools doc={doc} commit={commit} businessId={video.businessId} time={time} media={mediaList} reloadMedia={mediaLoad.reload} font={business?.brand?.bodyFont || business?.brand?.headingFont || 'Inter'} />}
            </>}
        </aside>
      </div>

      <Timeline doc={doc} time={time} pps={pps} setPps={setPps} selected={selected} setSelected={setSelected} label={label} media={media} disabled={!canWrite}
        seek={(t) => { preview.current?.pause(); seek(t); }} commit={commit} setDoc={setDoc}
        onSplit={splitSelected} onDelete={removeSelected} onDuplicate={duplicateSelected}
        addTrack={(kind) => commit(withTracks((tracks) => { kind === 'audio' ? tracks.push({ id: uid(), kind, muted: false, hidden: false, clips: [] }) : tracks.splice(tracks.filter((t) => t.kind !== 'audio').length, 0, { id: uid(), kind, muted: false, hidden: false, clips: [] }); }))}
        toggleTrack={(tid, field) => commit(withTracks((tracks) => { const t = tracks.find((x) => x.id === tid)!; t[field] = !t[field]; }))}
        removeTrack={(tid) => commit(withTracks((tracks) => { const i = tracks.findIndex((x) => x.id === tid); if (!tracks[i].clips.length) tracks.splice(i, 1); }))} />
    </div>
  );
}

const fmtTime = (s: number) => `${fmtDur(s)}.${String(Math.floor((s % 1) * 10))}`;

// ---------------------------------------------------------------- timeline
type Drag = { mode: 'move' | 'trim-l' | 'trim-r'; id: string; x0: number; base: VideoDoc; clip: Clip; moved: boolean; last?: VideoDoc };

function Timeline({ doc, time, pps, setPps, selected, setSelected, label, media, disabled, seek, commit, setDoc, onSplit, onDelete, onDuplicate, addTrack, toggleTrack, removeTrack }: {
  doc: VideoDoc; time: number; pps: number; setPps: (n: number) => void; selected: string | null; setSelected: (id: string | null) => void;
  label: (c: Clip) => string; media: Map<string, Media>; disabled: boolean; seek: (t: number) => void;
  commit: (d: VideoDoc, o?: { before?: VideoDoc }) => void; setDoc: (d: VideoDoc) => void;
  onSplit: () => void; onDelete: () => void; onDuplicate: () => void; addTrack: (k: Track['kind']) => void;
  toggleTrack: (id: string, f: 'muted' | 'hidden') => void; removeTrack: (id: string) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const lanes = useRef<HTMLDivElement>(null);
  const duration = docDuration(doc);
  const width = Math.max(duration + 10, 30) * pps;
  // Visual tracks listed top layer first, like other editors; audio below.
  const order = [...doc.tracks.filter((t) => t.kind !== 'audio').reverse(), ...doc.tracks.filter((t) => t.kind === 'audio')];

  const snap = (t: number, ignore: string) => {
    const pts = [0, time, ...doc.tracks.flatMap((tr) => tr.clips.filter((c) => c.id !== ignore).flatMap((c) => [c.start, clipEnd(c)]))];
    const best = pts.reduce((b, p) => (Math.abs(p - t) < Math.abs(b - t) ? p : b), Infinity);
    return Math.abs(best - t) * pps < 8 ? best : t;
  };

  const onMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dt = (e.clientX - d.x0) / pps;
    if (Math.abs(e.clientX - d.x0) > 2) d.moved = true;
    if (!d.moved) return;
    const c = d.clip, len = clipLength(c), speed = c.type === 'video' ? c.speed : 1;
    let next: Clip = c;
    if (d.mode === 'move') {
      let start = Math.max(0, c.start + dt);
      const s1 = snap(start, c.id), s2 = snap(start + len, c.id) - len;
      start = Math.abs(s1 - start) <= Math.abs(s2 - start) ? s1 : s2;
      next = { ...c, start: round(Math.max(0, start)) };
    } else if (c.type === 'text' || c.type === 'image') {
      // Text and still images: the edges set start and length directly.
      const end = clipEnd(c);
      if (d.mode === 'trim-l') { const s = Math.min(snap(Math.max(0, c.start + dt), c.id), end - 0.1); next = c.type === 'text' ? { ...c, start: round(s), duration: round(end - s) } : { ...c, start: round(s), out: round(end - s) }; }
      else { const e2 = Math.max(snap(end + dt, c.id), c.start + 0.1); next = c.type === 'text' ? { ...c, duration: round(e2 - c.start) } : { ...c, out: round(e2 - c.start) }; }
    } else {
      const srcLen = media.get(c.mediaId!)?.duration ?? c.out;
      if (d.mode === 'trim-l') {
        const newIn = Math.min(Math.max(0, c.in + dt * speed, c.in - c.start * speed), c.out - 0.1 * speed);
        next = { ...c, in: round(newIn), start: round(c.start + (newIn - c.in) / speed) };
      } else next = { ...c, out: round(Math.min(srcLen, Math.max(c.in + 0.1 * speed, c.out + dt * speed))) };
    }
    // Moving between tracks of the same kind.
    let target: string | undefined;
    if (d.mode === 'move') {
      const row = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-track]');
      const tr = row && d.base.tracks.find((t) => t.id === row.dataset.track);
      if (tr && (tr.kind === 'video' ? isVisual(c) : tr.kind === c.type)) target = tr.id;
    }
    const tracks = d.base.tracks.map((t) => ({ ...t, clips: t.clips.filter((x) => x.id !== c.id) }));
    const home = target ?? d.base.tracks.find((t) => t.clips.some((x) => x.id === c.id))!.id;
    tracks.find((t) => t.id === home)!.clips.push(next);
    d.last = { ...d.base, tracks };
    setDoc(d.last);
  };
  const onUp = () => {
    removeEventListener('pointermove', onMove); removeEventListener('pointerup', onUp);
    const d = drag.current; drag.current = null;
    // One undo step per drag: the pre-drag document is the undo point.
    if (d?.last) commit(d.last, { before: d.base });
  };
  const startDrag = (e: RPointerEvent, c: Clip, mode: Drag['mode']) => {
    e.stopPropagation();
    setSelected(c.id);
    if (disabled) return;
    drag.current = { mode, id: c.id, x0: e.clientX, base: doc, clip: c, moved: false };
    addEventListener('pointermove', onMove); addEventListener('pointerup', onUp);
  };
  const scrub = (e: RPointerEvent<HTMLDivElement>) => {
    const r = lanes.current!.getBoundingClientRect();
    const at = (x: number) => seek((x - r.left + lanes.current!.scrollLeft) / pps);
    at(e.clientX);
    const mv = (ev: PointerEvent) => at(ev.clientX);
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  };
  const step = pps >= 60 ? 1 : pps >= 20 ? 5 : 10;

  return (
    <div className="ve-timeline card">
      <div className="ve-tools">
        {!disabled && <>
          <button className="btn tiny" onClick={onSplit} title="Split at playhead (S)">Split</button>
          <button className="btn tiny" onClick={onDuplicate} disabled={!selected} title="Duplicate (Ctrl+D)">Duplicate</button>
          <button className="btn tiny danger" onClick={onDelete} disabled={!selected} title="Delete (Del)">Delete</button>
          <span className="sep" />
          <button className="btn tiny" onClick={() => addTrack('video')}>+ Video track</button>
          <button className="btn tiny" onClick={() => addTrack('text')}>+ Text track</button>
          <button className="btn tiny" onClick={() => addTrack('audio')}>+ Audio track</button>
        </>}
        <span className="sep" />
        <button className="btn tiny" onClick={() => setPps(Math.max(5, pps / 1.5))} aria-label="Zoom out">−</button>
        <button className="btn tiny" onClick={() => setPps(Math.min(300, pps * 1.5))} aria-label="Zoom in">+</button>
        <span className="muted small">Space play · S split · Del delete · Ctrl+Z undo · drag clips and their edges</span>
      </div>
      <div className="ve-tl-body">
        <div className="ve-labels">
          <div className="ve-ruler-pad" />
          {order.map((t) => (
            <div key={t.id} className="ve-label">
              <b>{t.kind === 'video' ? 'Video' : t.kind === 'text' ? 'Text' : 'Audio'}</b>
              {t.kind !== 'text' && <button className={`btn tiny ${t.muted ? 'on' : ''}`} onClick={() => toggleTrack(t.id, 'muted')} title="Mute" disabled={disabled}>{t.muted ? '🔇' : '🔊'}</button>}
              {t.kind !== 'audio' && <button className={`btn tiny ${t.hidden ? 'on' : ''}`} onClick={() => toggleTrack(t.id, 'hidden')} title="Hide" disabled={disabled}>{t.hidden ? '◌' : '◉'}</button>}
              {!t.clips.length && !disabled && <button className="btn tiny" onClick={() => removeTrack(t.id)} title="Remove empty track">✕</button>}
            </div>
          ))}
        </div>
        <div className="ve-lanes" ref={lanes}>
          <div style={{ width, position: 'relative' }}>
            <div className="ve-ruler" onPointerDown={scrub}>
              {Array.from({ length: Math.ceil(width / pps / step) + 1 }, (_, i) => <span key={i} style={{ left: i * step * pps }}>{fmtDur(i * step)}</span>)}
            </div>
            {order.map((t) => (
              <div key={t.id} className={`ve-lane ${t.kind}`} data-track={t.id} onPointerDown={(e) => { if (e.target === e.currentTarget) { setSelected(null); scrub(e); } }}>
                {t.clips.map((c) => {
                  const m = c.type === 'video' ? media.get(c.mediaId!) : undefined;
                  return (
                    <div key={c.id} className={`ve-clip ${c.type} ${c.id === selected ? 'sel' : ''} ${t.hidden || t.muted ? 'dim' : ''}`}
                      style={{ left: c.start * pps, width: Math.max(4, clipLength(c) * pps), backgroundImage: m?.hasPoster ? `url(/api/media/${m.id}/file?variant=poster)` : undefined }}
                      onPointerDown={(e) => startDrag(e, c, 'move')} title={label(c)}>
                      {!disabled && <span className="h l" onPointerDown={(e) => startDrag(e, c, 'trim-l')} />}
                      <span className="ve-clip-label">{isVisual(c) && c.transition.type !== 'none' ? '◇ ' : ''}{label(c)}</span>
                      {!disabled && <span className="h r" onPointerDown={(e) => startDrag(e, c, 'trim-r')} />}
                    </div>
                  );
                })}
              </div>
            ))}
            <div className="ve-playhead" style={{ left: time * pps }} />
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- inspector
const Num = ({ label, value, min, max, step = 0.1, onChange, disabled, suffix }: { label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; disabled?: boolean; suffix?: string }) => (
  <label className="ve-num"><span>{label}{suffix && ` (${suffix})`}</span>
    <span className="row"><input type="range" min={min} max={max} step={step} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} />
      <input type="number" min={min} max={max} step={step} value={round(value)} disabled={disabled} onChange={(e) => e.target.value !== '' && onChange(Math.min(max, Math.max(min, Number(e.target.value))))} /></span>
  </label>
);
const Section = ({ title, children }: { title: string; children: ReactNode }) => <div className="ve-section"><h4>{title}</h4>{children}</div>;

function Inspector({ clip: c, media, disabled, onChange, onDelete, onDuplicate, onSplit }: {
  clip: Clip; media?: Media; disabled: boolean; onChange: (patch: Partial<Clip>, key?: string) => void; onDelete: () => void; onDuplicate: () => void; onSplit: () => void;
}) {
  const set = (k: string) => (v: unknown) => onChange({ [k]: v } as Partial<Clip>, k);
  const timing = <Section title="Timing">
    <Num label="Start" suffix="s" value={c.start} min={0} max={MAX_DURATION} onChange={set('start')} disabled={disabled} />
    {c.type === 'text' ? <Num label="Duration" suffix="s" value={c.duration} min={0.1} max={60} onChange={set('duration')} disabled={disabled} />
      : c.type === 'image' ? <Num label="Duration" suffix="s" value={c.out} min={0.1} max={60} onChange={set('out')} disabled={disabled} />
        : <>
          <Num label="Trim start" suffix="s" value={c.in} min={0} max={c.out - 0.1} step={0.05} onChange={set('in')} disabled={disabled} />
          <Num label="Trim end" suffix="s" value={c.out} min={c.in + 0.1} max={media?.duration ?? c.out} step={0.05} onChange={set('out')} disabled={disabled} />
        </>}
  </Section>;

  return (
    <div className="ve-insp">
      <h3>{c.type === 'text' ? 'Text' : c.type === 'image' ? 'Image' : c.type === 'video' ? 'Video clip' : 'Audio'}</h3>
      {!disabled && <div className="row"><button className="btn tiny" onClick={onSplit}>Split</button><button className="btn tiny" onClick={onDuplicate}>Duplicate</button><button className="btn tiny danger" onClick={onDelete}>Delete</button></div>}
      {c.type === 'text' && <>
        <textarea value={c.text} maxLength={500} rows={3} disabled={disabled} onChange={(e) => e.target.value && set('text')(e.target.value)} aria-label="Text" />
        <div className="grid-2c">
          <label>Font<input list="ve-fonts" value={c.font} disabled={disabled} onChange={(e) => /^[A-Za-z0-9 ]{1,60}$/.test(e.target.value) && set('font')(e.target.value)} /></label>
          <label>Colour<input type="color" value={c.color} disabled={disabled} onChange={(e) => set('color')(e.target.value.toUpperCase())} /></label>
          <label className="inline"><input type="checkbox" checked={c.bold} disabled={disabled} onChange={(e) => set('bold')(e.target.checked)} /> Bold</label>
          <label className="inline"><input type="checkbox" checked={!!c.background} disabled={disabled} onChange={(e) => set('background')(e.target.checked ? '#000000B3' : null)} /> Background</label>
          {c.background && <label>Background<input type="color" value={c.background.slice(0, 7)} disabled={disabled} onChange={(e) => set('background')(e.target.value.toUpperCase() + (c.background!.slice(7) || ''))} /></label>}
          <label>Align<select value={c.align} disabled={disabled} onChange={(e) => set('align')(e.target.value)}><option value="left">Left</option><option value="center">Centre</option><option value="right">Right</option></select></label>
          <label>Animation<select value={c.animation} disabled={disabled} onChange={(e) => set('animation')(e.target.value)}><option value="none">None</option><option value="fade">Fade</option><option value="slide-up">Slide up</option><option value="pop">Pop</option></select></label>
        </div>
        <datalist id="ve-fonts">{FONTS.map((f) => <option key={f} value={f} />)}</datalist>
        <Num label="Size" value={c.size} min={8} max={400} step={1} onChange={set('size')} disabled={disabled} />
        <div className="row">{[['Top', 0.12], ['Middle', 0.5], ['Bottom', 0.85]].map(([l, y]) => <button key={l as string} className="btn tiny" disabled={disabled} onClick={() => onChange({ y: y as number, x: 0.5, align: 'center' } as Partial<TextClip>)}>{l}</button>)}</div>
        <Num label="Horizontal" value={c.x} min={0} max={1} step={0.01} onChange={set('x')} disabled={disabled} />
        <Num label="Vertical" value={c.y} min={0} max={1} step={0.01} onChange={set('y')} disabled={disabled} />
      </>}
      {timing}
      {c.type === 'video' && <Section title="Speed & sound">
        <Num label="Speed" suffix="×" value={c.speed} min={0.25} max={4} step={0.05} onChange={set('speed')} disabled={disabled} />
        <Num label="Volume" value={c.volume} min={0} max={2} step={0.05} onChange={set('volume')} disabled={disabled} />
      </Section>}
      {c.type === 'audio' && <Section title="Sound">
        <Num label="Volume" value={c.volume} min={0} max={2} step={0.05} onChange={set('volume')} disabled={disabled} />
        <Num label="Fade in" suffix="s" value={c.fadeIn} min={0} max={10} onChange={set('fadeIn')} disabled={disabled} />
        <Num label="Fade out" suffix="s" value={c.fadeOut} min={0} max={10} onChange={set('fadeOut')} disabled={disabled} />
      </Section>}
      {(c.type === 'video' || c.type === 'image') && <>
        <Section title="Frame">
          <label>Position<select value={Object.entries(BOXES).find(([, b]) => JSON.stringify(b) === JSON.stringify(c.box))?.[0] ?? ''} disabled={disabled} onChange={(e) => onChange({ box: BOXES[e.target.value] })}>
            <option value="" disabled>Custom</option>{Object.keys(BOXES).map((k) => <option key={k}>{k}</option>)}</select></label>
          <label>Fit<select value={c.fit} disabled={disabled} onChange={(e) => set('fit')(e.target.value)}><option value="cover">Fill the frame (crop)</option><option value="contain">Show all (no crop)</option></select></label>
          <Num label="Zoom / crop" value={c.zoom} min={1} max={4} step={0.01} onChange={set('zoom')} disabled={disabled} />
          {c.fit === 'cover' && <><Num label="Pan horizontal" value={c.panX} min={-1} max={1} step={0.01} onChange={set('panX')} disabled={disabled} />
            <Num label="Pan vertical" value={c.panY} min={-1} max={1} step={0.01} onChange={set('panY')} disabled={disabled} /></>}
        </Section>
        <Section title="Colour">
          <Num label="Brightness" value={c.brightness} min={-0.5} max={0.5} step={0.01} onChange={set('brightness')} disabled={disabled} />
          <Num label="Contrast" value={c.contrast} min={0.5} max={1.5} step={0.01} onChange={set('contrast')} disabled={disabled} />
          <Num label="Saturation" value={c.saturation} min={0} max={2} step={0.01} onChange={set('saturation')} disabled={disabled} />
        </Section>
        <Section title="Transition in">
          <select value={c.transition.type} disabled={disabled} onChange={(e) => onChange({ transition: { ...c.transition, type: e.target.value as VisualClip['transition']['type'] } })}>
            <option value="none">Cut</option><option value="fade">Cross-fade</option><option value="slide">Slide in</option><option value="dip">Fade from black</option>
          </select>
          {c.transition.type !== 'none' && <Num label="Length" suffix="s" value={c.transition.duration} min={0.1} max={3} step={0.05} onChange={(v) => onChange({ transition: { ...c.transition, duration: v } }, 'tdur')} disabled={disabled} />}
          <p className="muted small">Cross-fade and slide blend over the clip that ends where this one starts on the same track.</p>
        </Section>
      </>}
    </div>
  );
}

function ProjectPanel({ doc, disabled, onChange }: { doc: VideoDoc; disabled: boolean; onChange: (patch: Partial<VideoDoc>, key?: string) => void }) {
  const fmt = FORMATS.find((f) => f.width === doc.width && f.height === doc.height)?.id ?? '';
  return (
    <div className="ve-insp">
      <h3>Video</h3>
      <label>Format<select value={fmt} disabled={disabled} onChange={(e) => { const f = FORMATS.find((x) => x.id === e.target.value)!; onChange({ width: f.width, height: f.height }); }}>
        {!fmt && <option value="">{doc.width}×{doc.height}</option>}{FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}</select></label>
      <div className="grid-2c">
        <label>Background<input type="color" value={doc.background.slice(0, 7)} disabled={disabled} onChange={(e) => onChange({ background: e.target.value.toUpperCase() }, 'bg')} /></label>
        <label>Frame rate<select value={doc.fps} disabled={disabled} onChange={(e) => onChange({ fps: Number(e.target.value) })}>{[24, 25, 30, 60].map((f) => <option key={f} value={f}>{f} fps</option>)}</select></label>
      </div>
      <p className="muted small">Select a clip on the timeline to edit it. Positions are relative, so changing the format keeps the layout.</p>
    </div>
  );
}

function RenderList({ renders, onDelete, canWrite }: { renders: Render[]; onDelete: (r: Render) => void; canWrite: boolean }) {
  if (!renders.length) return null;
  return (
    <div className="ve-section ve-renders"><h4>Renders</h4>
      {renders.map((r) => (
        <div key={r.id} className="ve-render">
          <span>{new Date(r.createdAt).toLocaleString()} · {r.width}×{r.height} · {fmtDur(r.duration)}</span>
          {r.status === 'ready' && <PlacementChecks r={r} />}
          {r.status === 'ready' ? <span className="row"><a className="btn tiny" href={`/api/renders/${r.id}/file`} target="_blank" rel="noreferrer">Play</a><a className="btn tiny" href={`/api/renders/${r.id}/file`} download>Download MP4</a>{canWrite && <button className="btn tiny ghost" onClick={() => onDelete(r)}>Delete</button>}</span>
            : r.status === 'failed' ? <span className="error small">{r.error} {canWrite && <button className="btn tiny ghost" onClick={() => onDelete(r)}>Remove</button>}</span>
              : <span className="row"><progress value={r.progress} max={1} /><span className="muted small">{r.status === 'queued' ? 'Waiting…' : `${Math.round(r.progress * 100)}%`}</span></span>}
        </div>
      ))}
    </div>
  );
}
