import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type Business, type Product } from '../api.ts';
import { useLoad } from '../ui.tsx';
import { fmtDur, type Media } from '../Media.tsx';
import { AUTO_STYLES, docDuration, FORMATS, rankMusic, type VideoDoc } from '../../../shared/timeline.ts';

type StyleId = keyof typeof AUTO_STYLES;
type Version = { videoId: string; style: StyleId; name: string; rationale: string;
  video: { id: string; name: string; document: VideoDoc; renderId: string | null; renderStatus: string | null; renderProgress: number | null } };
type Production = { id: string; request: { name: string; styles: StyleId[]; duration: number; format: string; useAi: boolean }; status: 'queued' | 'working' | 'ready' | 'failed';
  stage: string | null; error: string | null; notes: string[]; versions: Version[]; planner: 'ai' | 'rules' | null; costUsd: number; createdAt: string };

/** AI automatic editing: footage + a short brief in, several editable versions out, compared side by side. */
export function AutoEdit({ business, canWrite, onCreated }: { business: Business; canWrite: boolean; onCreated: () => void }) {
  const productions = useLoad<Production[]>(`/businesses/${business.id}/productions`);
  const [open, setOpen] = useState(false);
  const busy = productions.data?.some((p) => p.status === 'queued' || p.status === 'working' || p.versions.some((v) => v.video.renderStatus === 'queued' || v.video.renderStatus === 'rendering'));
  useEffect(() => { if (!busy) return; const t = setInterval(productions.reload, 2500); return () => clearInterval(t); }, [busy, productions.reload]);
  const finished = productions.data?.filter((p) => p.status === 'ready').length;
  useEffect(() => { if (finished) onCreated(); }, [finished]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { alert((e as Error).message); } productions.reload(); };
  return (
    <section className="auto-edit">
      <div className="row between">
        <h2>AI auto-edit</h2>
        {canWrite && !open && <button className="btn primary" onClick={() => setOpen(true)}>✨ Auto-edit footage</button>}
      </div>
      {open && <AutoEditForm business={business} onClose={() => setOpen(false)} onStarted={() => { setOpen(false); productions.reload(); }} />}
      {productions.data?.map((p) => (
        <div key={p.id} className="card production">
          <div className="row between">
            <div><b>{p.request.name}</b> <span className="muted small">· {new Date(p.createdAt).toLocaleString()} · {p.request.duration} s · {FORMATS.find((f) => f.id === p.request.format)?.label.split(' (')[0]}</span></div>
            {p.status === 'ready' && <span className="muted small">{p.planner === 'ai' ? `Planned by AI · $${p.costUsd.toFixed(3)}` : 'Built-in editing rules · free'}</span>}
          </div>
          {(p.status === 'queued' || p.status === 'working') && <p className="muted"><span className="spinner" /> {p.stage ?? 'Waiting for the editor…'}</p>}
          {p.status === 'failed' && <p className="error">{p.error}</p>}
          {p.notes.map((n) => <p key={n} className="muted small">ⓘ {n}</p>)}
          {p.versions.length > 0 && <>
            <div className="versions">
              {p.versions.map((v) => {
                const d = v.video.document;
                const first = d.tracks[0]?.clips.find((c) => c.type === 'video');
                const ready = v.video.renderStatus === 'ready';
                return (
                  <div key={v.videoId} className="version">
                    <div className="version-media" style={{ aspectRatio: `${d.width} / ${d.height}` }}>
                      {ready ? <video src={`/api/renders/${v.video.renderId}/file`} controls preload="metadata" />
                        : first?.type === 'video' ? <img src={`/api/media/${first.mediaId}/file?variant=poster`} alt="" /> : null}
                      {(v.video.renderStatus === 'queued' || v.video.renderStatus === 'rendering') &&
                        <span className="version-badge">Rendering {Math.round((v.video.renderProgress ?? 0) * 100)}%</span>}
                    </div>
                    <b>{v.name}</b>
                    <small className="muted">{AUTO_STYLES[v.style]} · {fmtDur(docDuration(d))} · {d.tracks[0].clips.length} shots</small>
                    {v.rationale && <small>{v.rationale}</small>}
                    {v.video.renderStatus === 'failed' && <small className="error">Render failed; open it to check the clips.</small>}
                    <div className="row">
                      <Link className="btn tiny" to={`/studio/video/${v.videoId}`}>{canWrite ? 'Edit' : 'Open'}</Link>
                      {canWrite && !ready && v.video.renderStatus !== 'queued' && v.video.renderStatus !== 'rendering' &&
                        <button className="btn tiny" onClick={() => act(() => api('POST', `/videos/${v.videoId}/render`))}>Render</button>}
                      {ready && <a className="btn tiny" href={`/api/renders/${v.video.renderId}/file`} download>Download</a>}
                      {canWrite && <button className="btn tiny ghost danger" onClick={() => confirm(`Delete the “${v.name}” version?`) && act(() => api('DELETE', `/videos/${v.videoId}`))}>Delete</button>}
                    </div>
                  </div>
                );
              })}
            </div>
            {canWrite && p.versions.some((v) => !v.video.renderStatus || v.video.renderStatus === 'failed') &&
              <button className="btn" onClick={() => act(() => Promise.all(p.versions.filter((v) => !v.video.renderStatus || v.video.renderStatus === 'failed').map((v) => api('POST', `/videos/${v.videoId}/render`))))}>Render all versions to compare</button>}
          </>}
        </div>
      ))}
    </section>
  );
}

function AutoEditForm({ business, onClose, onStarted }: { business: Business; onClose: () => void; onStarted: () => void }) {
  const media = useLoad<Media[]>(`/businesses/${business.id}/media`).data;
  const products = useLoad<Product[]>(`/businesses/${business.id}/products`).data;
  const aiOn = !!useLoad<{ ai: { configured: boolean } }>('/integrations').data?.ai.configured;
  const clips = media?.filter((m) => m.kind === 'video' && m.status === 'ready') ?? [];
  const audio = media?.filter((m) => m.kind === 'audio' && m.status === 'ready' && m.hasAudio && m.purpose !== 'sound_effect') ?? [];
  const [f, setF] = useState({ name: `${business.name} ad`, instruction: '', duration: 30, format: 'story', musicId: '', productId: '', cta: '', useAi: true });
  const [picked, setPicked] = useState<string[] | null>(null);
  const [styles, setStyles] = useState<StyleId[]>(['fast', 'premium', 'social']);
  const [error, setError] = useState('');
  const chosen = picked ?? clips.map((m) => m.id);
  // Music tracks ranked for the first style's tempo and the length; the best is preselected.
  const ranked = rankMusic(audio.filter((m) => m.purpose === 'music'), styles[0] ?? 'fast', Number(f.duration));
  const rank = new Map(ranked.map((r, i) => [r.id, { ...r, best: i === 0 }]));
  const music = f.musicId || ranked[0]?.id || '';
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const submit = async () => {
    setError('');
    try {
      await api('POST', `/businesses/${business.id}/productions`, { name: f.name.trim() || 'Ad', instruction: f.instruction, duration: Number(f.duration), format: f.format,
        mediaIds: chosen, musicId: music === 'none' ? null : music || null, productId: f.productId || null, styles, useAi: aiOn && f.useAi, ...(f.cta.trim() ? { cta: f.cta.trim() } : {}) });
      onStarted();
    } catch (e) { setError((e as Error).message); }
  };

  if (!media) return <div className="card muted">Loading media…</div>;
  if (!clips.length) return <div className="card">Upload some video clips in the <Link to="/assets">Media Library</Link> first. <button className="btn tiny" onClick={onClose}>Close</button></div>;
  return (
    <div className="card auto-form">
      {error && <p className="error">{error}</p>}
      <label>What should the ad do?<textarea rows={2} maxLength={600} value={f.instruction} onChange={set('instruction')}
        placeholder="e.g. Create a professional 30-second Facebook and Instagram ad. Make it attractive, modern and sales-focused." /></label>
      <div className="form-grid">
        <label>Name<input value={f.name} maxLength={80} onChange={set('name')} /></label>
        <label>Format<select value={f.format} onChange={set('format')}>{FORMATS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
        <label>Length (seconds)<input type="number" min={6} max={120} value={f.duration} onChange={set('duration')} /></label>
        <label>Product (name, price and offer are shown as stated)<select value={f.productId} onChange={set('productId')}>
          <option value="">None</option>{products?.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>Music (cuts follow its beat)<select value={music || 'none'} onChange={set('musicId')}>
          <option value="none">No music (keep the clips' own sound)</option>{[...audio].sort((a, b) => (rank.get(b.id)?.score ?? -1) - (rank.get(a.id)?.score ?? -1)).map((m) => <option key={m.id} value={m.id}>{rank.get(m.id)?.best ? '★ ' : ''}{m.title}{m.licence ? '' : ' (no licence recorded)'}</option>)}</select>
          {rank.get(music) && <small className="muted">{rank.get(music)!.best ? 'Recommended for ' : 'For '}{AUTO_STYLES[styles[0] ?? 'fast']}: {rank.get(music)!.why}</small>}</label>
        <label>Call to action<input value={f.cta} maxLength={24} onChange={set('cta')} placeholder={business.adPreferences.ctas?.[0] ?? 'Shop now'} /></label>
      </div>
      <fieldset>
        <legend>Clips to use</legend>
        <div className="clip-pick">
          {clips.map((m) => (
            <label key={m.id} className={`clip-option ${chosen.includes(m.id) ? 'on' : ''}`}>
              <input type="checkbox" checked={chosen.includes(m.id)} onChange={(e) => setPicked(e.target.checked ? [...chosen, m.id] : chosen.filter((x) => x !== m.id))} />
              {m.hasPoster && <img src={`/api/media/${m.id}/file?variant=poster`} alt="" />}
              <span>{m.title}<small className="muted"> {fmtDur(m.duration)} · {m.purpose.replace('_', ' ')}</small></span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Versions to make</legend>
        <div className="style-pick">
          {(Object.keys(AUTO_STYLES) as StyleId[]).map((s) => (
            <label key={s} className="check"><input type="checkbox" checked={styles.includes(s)} onChange={(e) => setStyles(e.target.checked ? [...styles, s] : styles.filter((x) => x !== s))} />{AUTO_STYLES[s]}</label>
          ))}
        </div>
      </fieldset>
      <label className="check"><input type="checkbox" checked={aiOn && f.useAi} disabled={!aiOn} onChange={(e) => setF({ ...f, useAi: e.target.checked })} />
        {aiOn ? 'Let AI choose the best shots and write the copy (Anthropic API, about $0.05–0.15 per production)' : 'AI is not configured: the built-in editing rules will be used (free). Set ANTHROPIC_API_KEY to enable AI planning.'}</label>
      <div className="row">
        <button className="btn primary" disabled={!chosen.length || !styles.length} onClick={submit}>Create {styles.length} version{styles.length === 1 ? '' : 's'}</button>
        <button className="btn" onClick={onClose}>Cancel</button>
      </div>
      <p className="muted small">Footage is analysed on your server (free). Every version opens in the timeline editor, so you can change any edit.</p>
    </div>
  );
}
