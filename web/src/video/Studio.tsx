import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Business, type Me } from '../api.ts';
import { Page, useActiveBusiness, useLoad } from '../ui.tsx';
import { fmtDur } from '../Media.tsx';
import { AutoEdit } from './AutoEdit.tsx';
import { blankVideo, docDuration, FORMATS, type VideoDoc } from '../../../shared/timeline.ts';

export type Video = { id: string; businessId: string; name: string; version: number; document: VideoDoc; createdAt: string; updatedAt: string };

/** Video Studio: the video projects of the business selected in the top bar. */
export function VideoStudio({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const business = useLoad<Business>(bizId ? `/businesses/${bizId}` : null);
  const videos = useLoad<Video[]>(bizId ? `/businesses/${bizId}/videos` : null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [format, setFormat] = useState<string>(FORMATS[0].id);
  const nav = useNavigate();
  const canWrite = me.permissions.includes('business:write');

  if (!bizId || business.error) return <Page title="Video Studio"><div className="card empty">Choose a business in the top bar to see its videos, or <Link to="/businesses">open one from the list</Link>.</div></Page>;
  if (!business.data) return <div className="muted">Loading…</div>;
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); videos.reload(); } catch (e) { alert((e as Error).message); } };
  const create = async () => {
    const f = FORMATS.find((x) => x.id === format)!;
    try {
      const v = await api<Video>('POST', `/businesses/${bizId}/videos`, { name: name.trim() || `${business.data!.name} video`, document: blankVideo(f.width, f.height) });
      nav(`/studio/video/${v.id}`);
    } catch (e) { alert((e as Error).message); }
  };

  return (
    <Page title="Video Studio" subtitle={`${business.data.name} · multi-track video ads, rendered on your server with FFmpeg.`}
      actions={canWrite && !creating && <button className="btn primary" onClick={() => setCreating(true)}>+ New video</button>}>
      {creating && <div className="card">
        <div className="form-grid">
          <label>Name<input value={name} maxLength={120} placeholder={`${business.data.name} video`} onChange={(e) => setName(e.target.value)} autoFocus /></label>
          <label>Format<select value={format} onChange={(e) => setFormat(e.target.value)}>{FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label} · {f.width}×{f.height}</option>)}</select></label>
        </div>
        <div className="row"><button className="btn primary" onClick={create}>Create and open editor</button><button className="btn" onClick={() => setCreating(false)}>Cancel</button></div>
        <p className="muted small">Clips come from the <Link to="/assets">Media Library</Link>; product photos and logos from the business profile. The format can be changed later.</p>
      </div>}
      <AutoEdit business={business.data} canWrite={canWrite} onCreated={videos.reload} />
      <h2>Videos</h2>
      {videos.data?.length === 0 && !creating && <div className="card empty">No videos yet for {business.data.name}.</div>}
      <div className="design-grid">
        {videos.data?.map((v) => {
          const first = v.document.tracks.flatMap((t) => t.clips).find((c) => c.type === 'video');
          return (
            <div key={v.id} className="card design-card">
              <Link to={`/studio/video/${v.id}`} className="design-thumb">{first?.type === 'video' ? <img src={`/api/media/${first.mediaId}/file?variant=poster`} alt="" /> : <span className="muted">Empty</span>}</Link>
              <div className="design-meta">
                <Link to={`/studio/video/${v.id}`}><b>{v.name}</b></Link>
                <small className="muted">{v.document.width}×{v.document.height} · {fmtDur(docDuration(v.document))} · {new Date(v.updatedAt).toLocaleDateString()}</small>
                {canWrite && <div className="row">
                  <button className="btn ghost tiny" onClick={() => act(() => api('POST', `/videos/${v.id}/duplicate`))}>Duplicate</button>
                  <button className="btn ghost tiny danger" onClick={() => confirm(`Delete “${v.name}” and its renders?`) && act(() => api('DELETE', `/videos/${v.id}`))}>Delete</button>
                </div>}
              </div>
            </div>
          );
        })}
      </div>
    </Page>
  );
}
