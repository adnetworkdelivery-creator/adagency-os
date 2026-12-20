import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, type Business, type Me } from './api.ts';
import { Page, useActiveBusiness, useLoad } from './ui.tsx';

export type Media = {
  id: string; businessId: string; kind: 'video' | 'audio'; purpose: Purpose; title: string; filename: string; mime: string; sizeBytes: number;
  status: 'processing' | 'ready' | 'failed'; error: string | null; duration: number; width: number | null; height: number | null; fps: number | null;
  hasAudio: boolean; probe: { container?: string; videoCodec?: string | null; audioCodec?: string | null }; scenes: number[] | null;
  hasPoster: boolean; hasProxy: boolean; licence: Licence | null; licenceNote: string | null; createdAt: string; peaks?: number[] | null; bpm: number | null;
};
type Purpose = 'clip' | 'product_demo' | 'testimonial' | 'music' | 'voiceover' | 'sound_effect' | 'other';
type Licence = 'own' | 'licensed' | 'royalty_free';

const PURPOSES: Record<Purpose, string> = { clip: 'Video clip', product_demo: 'Product demo', testimonial: 'Customer testimonial', music: 'Background music', voiceover: 'Voice recording', sound_effect: 'Sound effect', other: 'Other' };
const FOR_KIND = { video: ['clip', 'product_demo', 'testimonial', 'other'], audio: ['music', 'voiceover', 'sound_effect', 'other'] } as Record<'video' | 'audio', Purpose[]>;
const LICENCES: Record<Licence, string> = { own: 'I created it / I own it', licensed: 'Licensed (paid or with permission)', royalty_free: 'Royalty-free' };
const needsLicence = (p: Purpose) => p === 'music' || p === 'sound_effect';
const fileUrl = (id: string, variant = 'original') => `/api/media/${id}/file?variant=${variant}`;
export const fmtDur = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtSize = (b: number) => (b > 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b > 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`);

/** Media Library: the raw footage, music and voice recordings of the business selected in the top bar. */
export function MediaLibrary({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const media = useLoad<Media[]>(bizId ? `/businesses/${bizId}/media` : null);
  const [filter, setFilter] = useState<'all' | 'video' | 'audio'>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const canWrite = me.permissions.includes('business:write');
  const processing = media.data?.some((m) => m.status === 'processing');

  useEffect(() => { // follow processing jobs until they finish
    if (!processing) return;
    const t = setInterval(media.reload, 3000);
    return () => clearInterval(t);
  }, [processing, media.reload]);

  if (!bizId || business.error) return <Page title="Media Library"><div className="card empty">Choose a business in the top bar to see its media, or <Link to="/businesses">open one from the list</Link>.</div></Page>;
  if (!business.data || !media.data) return <div className="muted">Loading…</div>;
  const items = media.data.filter((m) => filter === 'all' || m.kind === filter);
  const total = media.data.reduce((n, m) => n + m.sizeBytes, 0);

  return (
    <Page title="Media Library" subtitle={<>{business.data.name} · {media.data.length} files · {fmtSize(total)}. Logos and product photos are managed on the business's Brand and Products tabs.</>}>
      {canWrite && <Uploader businessId={bizId} onUploaded={media.reload} />}
      <div className="toolbar">
        {(['all', 'video', 'audio'] as const).map((f) => <button key={f} className={`btn ${filter === f ? 'primary' : ''}`} onClick={() => setFilter(f)}>{f === 'all' ? 'All' : f === 'video' ? 'Video' : 'Audio'}</button>)}
      </div>
      {items.length === 0
        ? <div className="card empty">{media.data.length ? 'Nothing in this filter.' : canWrite ? 'No media yet. Upload clips, product demos, testimonials, music or voice recordings above.' : 'No media yet.'}</div>
        : <div className="media-grid">{items.map((m) => <MediaCard key={m.id} m={m} onOpen={() => setOpenId(m.id)} />)}</div>}
      {openId && <MediaDetail id={openId} canWrite={canWrite} onClose={() => setOpenId(null)} onChanged={media.reload} />}
    </Page>
  );
}

function MediaCard({ m, onOpen }: { m: Media; onOpen: () => void }) {
  return (
    <button className="media-card" onClick={onOpen} title={m.filename}>
      <div className="media-thumb">
        {m.hasPoster ? <img src={fileUrl(m.id, 'poster')} alt="" /> : <span className="media-icon">{m.kind === 'video' ? '▶' : '♪'}</span>}
        <span className="media-dur">{fmtDur(m.duration)}</span>
        {m.status !== 'ready' && <span className={`media-status ${m.status}`}>{m.status === 'processing' ? 'Processing…' : 'Failed'}</span>}
      </div>
      <strong>{m.title}</strong>
      <span className="muted small">{PURPOSES[m.purpose]} · {m.kind === 'video' ? `${m.width}×${m.height}` : 'Audio'} · {fmtSize(m.sizeBytes)}</span>
    </button>
  );
}

// ---------------------------------------------------------------- upload
type Pending = { key: string; file: File; kind: 'video' | 'audio'; purpose: Purpose; licence: Licence | ''; note: string; progress: number | null; error: string };

function uploadWithProgress(url: string, file: File, onProgress: (p: number) => void) {
  return new Promise<Media>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    form.append('file', file);
    xhr.open('POST', url);
    xhr.setRequestHeader('x-requested-with', 'fetch');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data: any = null; try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status === 201) resolve(data); else reject(new ApiError(xhr.status, data?.error ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network error during upload'));
    xhr.send(form);
  });
}

function Uploader({ businessId, onUploaded }: { businessId: string; onUploaded: () => void }) {
  const [pending, setPending] = useState<Pending[]>([]);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const update = (key: string, patch: Partial<Pending>) => setPending((ps) => ps.map((p) => (p.key === key ? { ...p, ...patch } : p)));

  const add = (files: FileList | null) => {
    if (!files) return;
    setPending((ps) => [...ps, ...[...files].map((file) => {
      // A guess for the form only; the server decides from the file's real content.
      const kind: 'video' | 'audio' = file.type.startsWith('audio/') ? 'audio' : 'video';
      return { key: `${file.name}-${file.size}-${Math.random()}`, file, kind, purpose: kind === 'video' ? 'clip' as Purpose : 'voiceover' as Purpose, licence: '' as const, note: '', progress: null, error: '' };
    })]);
  };
  const onDrop = (e: DragEvent) => { e.preventDefault(); setDrag(false); add(e.dataTransfer.files); };

  const uploadAll = async () => {
    setBusy(true);
    for (const p of pending.filter((x) => x.progress === null || x.error)) {
      if (needsLicence(p.purpose) && !p.licence) { update(p.key, { error: 'Choose how this audio is licensed' }); continue; }
      update(p.key, { progress: 0, error: '' });
      const q = new URLSearchParams({ purpose: p.purpose, ...(needsLicence(p.purpose) ? { licence: p.licence, licenceNote: p.note } : {}) });
      try {
        await uploadWithProgress(`/api/businesses/${businessId}/media?${q}`, p.file, (progress) => update(p.key, { progress }));
        setPending((ps) => ps.filter((x) => x.key !== p.key));
        onUploaded();
      } catch (e) { update(p.key, { error: (e as Error).message }); }
    }
    setBusy(false);
  };

  return (
    <div className="card">
      <div className={`dropzone ${drag ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop} onClick={() => input.current?.click()}>
        <strong>Drop video or audio files here</strong> or click to choose
        <span className="muted small">MP4, MOV, WebM, MKV, AVI · MP3, WAV, M4A, AAC, OGG, FLAC · up to 2 GB and 30 minutes each</span>
        <input ref={input} type="file" multiple accept="video/*,audio/*,.mkv,.mov" hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
      </div>
      {pending.length > 0 && <>
        <table className="table upload-table">
          <tbody>{pending.map((p) => (
            <tr key={p.key}>
              <td><strong>{p.file.name}</strong><div className="muted small">{fmtSize(p.file.size)}</div>{p.error && <div className="error small">{p.error}</div>}</td>
              <td>
                <select aria-label={`Purpose of ${p.file.name}`} value={p.purpose} disabled={p.progress !== null && !p.error} onChange={(e) => update(p.key, { purpose: e.target.value as Purpose })}>
                  {(['video', 'audio'] as const).map((k) => <optgroup key={k} label={k === 'video' ? 'Video' : 'Audio'}>{FOR_KIND[k].map((x) => <option key={`${k}-${x}`} value={x}>{PURPOSES[x]}</option>)}</optgroup>)}
                </select>
                {needsLicence(p.purpose) && <div className="licence">
                  <select aria-label={`Licence of ${p.file.name}`} value={p.licence} onChange={(e) => update(p.key, { licence: e.target.value as Licence })}>
                    <option value="">Licence — required…</option>
                    {Object.entries(LICENCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                  <input placeholder="Source or licence details (optional)" maxLength={300} value={p.note} onChange={(e) => update(p.key, { note: e.target.value })} />
                </div>}
              </td>
              <td className="progress-cell">{p.progress !== null && !p.error
                ? <><progress value={p.progress} max={1} /><span className="muted small">{p.progress < 1 ? `${Math.round(p.progress * 100)}%` : 'Checking file…'}</span></>
                : <button className="btn" onClick={() => setPending((ps) => ps.filter((x) => x.key !== p.key))}>Remove</button>}</td>
            </tr>))}
          </tbody>
        </table>
        <p className="muted small">Only upload music and sound effects you own or are licensed to use. Ad platforms remove ads with unlicensed audio.</p>
        <button className="btn primary" disabled={busy} onClick={uploadAll}>{busy ? 'Uploading…' : `Upload ${pending.length} file${pending.length > 1 ? 's' : ''}`}</button>
      </>}
    </div>
  );
}

// ---------------------------------------------------------------- detail
function Waveform({ peaks, onSeek }: { peaks: number[]; onSeek?: (fraction: number) => void }) {
  const w = peaks.length;
  const max = Math.max(0.01, ...peaks); // scaled to the loudest moment so quiet recordings stay readable
  const d = peaks.map((p, i) => `M${i} ${50 - (p / max) * 48}V${50 + (p / max) * 48}`).join('');
  return (
    <svg className="waveform" viewBox={`0 0 ${w} 100`} preserveAspectRatio="none" role="img" aria-label="Audio waveform"
      onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onSeek?.((e.clientX - r.left) / r.width); }}>
      <path d={d} />
    </svg>
  );
}

function MediaDetail({ id, canWrite, onClose, onChanged }: { id: string; canWrite: boolean; onClose: () => void; onChanged: () => void }) {
  const m = useLoad<Media>(`/media/${id}`);
  const player = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [form, setForm] = useState<{ title: string; purpose: Purpose; licence: Licence | ''; note: string } | null>(null);
  const [msg, setMsg] = useState('');

  useEffect(() => { if (m.data) setForm({ title: m.data.title, purpose: m.data.purpose, licence: m.data.licence ?? '', note: m.data.licenceNote ?? '' }); }, [m.data]);
  useEffect(() => { // keep the panel current while processing
    if (m.data?.status !== 'processing') return;
    const t = setInterval(m.reload, 3000);
    return () => clearInterval(t);
  }, [m.data?.status, m.reload]);
  useEffect(() => { const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', esc); return () => removeEventListener('keydown', esc); }, [onClose]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setMsg('');
    try { await fn(); setMsg(done); m.reload(); onChanged(); } catch (e) { setMsg((e as Error).message); }
  };
  const seek = (t: number) => { if (player.current) { player.current.currentTime = t; player.current.play().catch(() => {}); } };

  const d = m.data;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal media-detail" role="dialog" aria-modal="true" aria-label={d?.title ?? 'Media'} onClick={(e) => e.stopPropagation()}>
        <button className="btn close" onClick={onClose} aria-label="Close">✕</button>
        {!d ? <div className="muted">{m.error ?? 'Loading…'}</div> : <>
          <h2>{d.title}</h2>
          {d.kind === 'video'
            ? d.hasProxy ? <video ref={player} src={fileUrl(d.id, 'proxy')} poster={d.hasPoster ? fileUrl(d.id, 'poster') : undefined} controls preload="metadata" />
              : <div className="card empty">{d.status === 'failed' ? d.error : 'Preparing the preview… this takes about as long as the clip for long videos.'}</div>
            : <audio ref={player} src={fileUrl(d.id)} controls preload="metadata" />}
          {d.peaks && d.peaks.length > 0 && <Waveform peaks={d.peaks} onSeek={(f) => seek(f * d.duration)} />}
          {d.scenes && <div className="scenes">
            <span className="muted small">{d.scenes.length ? 'Scene changes:' : 'No hard cuts detected (one continuous shot).'}</span>
            {d.scenes.slice(0, 60).map((s) => <button key={s} className="btn chip" onClick={() => seek(s)}>{fmtDur(s)}</button>)}
          </div>}
          <dl className="meta">
            <dt>Duration</dt><dd>{fmtDur(d.duration)}</dd>
            {d.kind === 'video' && <><dt>Resolution</dt><dd>{d.width}×{d.height}{d.fps ? ` · ${d.fps} fps` : ''}</dd></>}
            <dt>Format</dt><dd>{[d.probe.videoCodec, d.probe.audioCodec].filter(Boolean).join(' / ') || '—'} · {fmtSize(d.sizeBytes)}</dd>
            <dt>Original file</dt><dd><a href={fileUrl(d.id)} download={d.filename}>{d.filename}</a></dd>
            {d.licence && <><dt>Licence</dt><dd>{LICENCES[d.licence]}{d.licenceNote ? ` — ${d.licenceNote}` : ''}</dd></>}
          </dl>
          {d.status === 'failed' && <div className="error">{d.error} {canWrite && <button className="btn" onClick={() => act(() => api('POST', `/media/${d.id}/retry`), 'Processing again…')}>Process again</button>}</div>}
          {canWrite && form && <form className="media-edit" onSubmit={(e) => { e.preventDefault(); act(() => api('PATCH', `/media/${d.id}`, { title: form.title, purpose: form.purpose, licence: form.licence || null, licenceNote: form.note || null }), 'Saved'); }}>
            <label>Title<input value={form.title} maxLength={120} required onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
            <label>Used as<select value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value as Purpose })}>{FOR_KIND[d.kind].map((x) => <option key={x} value={x}>{PURPOSES[x]}</option>)}</select></label>
            {(needsLicence(form.purpose) || d.kind === 'audio') && <label>Licence<select value={form.licence} onChange={(e) => setForm({ ...form, licence: e.target.value as Licence })}>
              <option value="">{needsLicence(form.purpose) ? 'Required…' : 'Not stated'}</option>{Object.entries(LICENCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>}
            {form.licence && <label>Licence details<input value={form.note} maxLength={300} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>}
            <div className="row">
              <button className="btn primary">Save</button>
              <button type="button" className="btn danger" onClick={() => confirm(`Delete "${d.title}"? This cannot be undone.`) && act(() => api('DELETE', `/media/${d.id}`), 'Deleted').then(onClose)}>Delete</button>
              {msg && <span className="muted small">{msg}</span>}
            </div>
          </form>}
        </>}
      </div>
    </div>
  );
}
