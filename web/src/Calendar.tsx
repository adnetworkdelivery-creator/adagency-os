import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, type Me } from './api.ts';
import { A_STATUS, local, NoBusiness, type Creatives, type MetaAsset } from './Campaigns.tsx';
import { Page, useActiveBusiness, useLoad } from './ui.tsx';

// Facebook and Instagram posts: request one, then follow it on the calendar. Nothing goes out without an approval (server/posts.ts).

export type Post = { id: string; status: string; name: string; account: string; channel: 'page' | 'instagram'; caption: string; designId: string; runAt: string | null; at: string; error: string | null; note: string | null; link: string | null };
type MetaStatus = { configured: boolean; assets: MetaAsset[]; connection: { status: string; scopes: string[] } | null };
const LABEL: Record<string, string> = { ...A_STATUS, approved: 'Approved, waiting to go out', executing: 'Sending now', done: 'Published', cancelled: 'Withdrawn' };
const TONE: Record<string, string> = { done: 'pill-ok', approved: 'pill-ok', pending: 'pill-warn', failed: 'pill-warn' };
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function CalendarPage({ me }: { me: Me }) {
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  return bizId ? <Calendar key={bizId} me={me} bizId={bizId} /> : <NoBusiness title="Calendar" />;
}

function Calendar({ me, bizId }: { me: Me; bizId: string }) {
  const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [openId, setOpenId] = useState<string | null>(null);
  const [params] = useSearchParams();
  const [draft, setDraft] = useState<{ designId: string; caption: string } | null>(params.get('design') ? { designId: params.get('design')!, caption: '' } : null);
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const canWrite = me.permissions.includes('business:write');
  // Weeks start on Monday; the grid covers whole weeks around the month.
  const y = month.getFullYear(), mo = month.getMonth(), lead = (month.getDay() + 6) % 7, days = new Date(y, mo + 1, 0).getDate();
  const cells = Array.from({ length: Math.ceil((lead + days) / 7) * 7 }, (_, i) => new Date(y, mo, 1 - lead + i));
  const to = new Date(y, mo, 1 - lead + cells.length);
  const posts = useLoad<Post[]>(`/businesses/${bizId}/posts?from=${cells[0].toISOString()}&to=${to.toISOString()}`);
  const open = posts.data?.find((p) => p.id === openId);
  const today = new Date().toDateString();

  return (
    <Page title="Calendar" subtitle="Facebook and Instagram posts for this business. Each one goes out only after an admin approves it."
      actions={canWrite && !draft && <button className="btn primary" onClick={() => { setDraft({ designId: '', caption: '' }); setMsg({}); }}>+ New post</button>}>
      {msg.err && <div className="error" role="alert">{msg.err}</div>}
      {msg.ok && <div className="notice" role="status">{msg.ok} <Link to="/approvals">Open Approvals</Link></div>}
      {posts.error && <div className="error">{posts.error}</div>}
      {canWrite && draft && <Composer key={draft.designId + draft.caption} bizId={bizId} initial={draft} close={() => setDraft(null)}
        done={(n) => { setDraft(null); setMsg({ ok: `${n === 1 ? 'The post is' : `${n} posts are`} waiting for approval.` }); posts.reload(); }} />}

      {open && <div className="card cal-detail">
        <img src={`/api/approvals/${open.id}/image`} alt={`Picture of ${open.name}`} />
        <div>
          <div className="row wrap"><b>{open.name}</b><span className={`pill ${TONE[open.status] ?? ''}`}>{LABEL[open.status]}</span><button className="btn ghost tiny push" onClick={() => setOpenId(null)}>Close</button></div>
          <p className="muted small">{open.account} · {open.runAt || !['pending', 'approved'].includes(open.status) ? new Date(open.at).toLocaleString() : 'As soon as it is approved'}</p>
          <p className="cal-caption">{open.caption || <span className="muted">No caption</span>}</p>
          {open.status === 'failed' && <p className="error-text small">{open.error}</p>}
          {open.note && <p className="muted small">{open.note}</p>}
          <div className="row wrap">
            {open.link && <a className="btn" href={open.link} target="_blank" rel="noreferrer">See the post</a>}
            {open.status === 'pending' && <Link className="btn" to="/approvals">Review in Approvals</Link>}
            {canWrite && <button className="btn" onClick={() => { setDraft({ designId: open.designId, caption: open.caption }); scrollTo(0, 0); }}>Use again</button>}
            {canWrite && ['pending', 'approved'].includes(open.status) && <button className="btn ghost danger" onClick={() => confirm('Withdraw this post? It will not go out.')
              && api('POST', `/approvals/${open.id}/cancel`).then(() => setMsg({}), (e) => setMsg({ err: e.message })).then(posts.reload)}>Withdraw</button>}
          </div>
        </div>
      </div>}

      <div className="card">
        <div className="row wrap cal-nav">
          <button className="btn tiny" aria-label="Previous month" onClick={() => setMonth(new Date(y, mo - 1, 1))}>‹</button>
          <b aria-live="polite">{month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</b>
          <button className="btn tiny" aria-label="Next month" onClick={() => setMonth(new Date(y, mo + 1, 1))}>›</button>
          <button className="btn ghost tiny push" onClick={() => posts.reload()}>Refresh</button>
        </div>
        <div className="cal">
          {cells.slice(0, 7).map((d) => <div key={d.getDay()} className="cal-head">{d.toLocaleDateString(undefined, { weekday: 'short' })}</div>)}
          {cells.map((d) => {
            const list = posts.data?.filter((p) => new Date(p.at).toDateString() === d.toDateString()) ?? [];
            return <div key={d.toDateString()} className={`cal-day${d.getMonth() !== mo ? ' off' : ''}${d.toDateString() === today ? ' today' : ''}${list.length ? '' : ' empty-day'}`}>
              <small>{d.getDate()}<span className="cal-long"> {d.toLocaleDateString(undefined, { weekday: 'long' })}</span></small>
              {list.map((p) => <button key={p.id} className={`cal-post cal-${p.status}`} aria-pressed={p.id === openId} title={`${LABEL[p.status]} · ${p.account}`} onClick={() => { setOpenId(p.id); setMsg({}); }}>
                <span>{time(p.at)} {p.channel === 'page' ? 'Facebook' : 'Instagram'}</span><b>{p.name}</b><span>{LABEL[p.status]}</span></button>)}
            </div>;
          })}
        </div>
        {posts.data?.length === 0 && <p className="muted small">No posts this month.</p>}
      </div>
    </Page>
  );
}

function Composer({ bizId, initial, close, done }: { bizId: string; initial: { designId: string; caption: string }; close: () => void; done: (n: number) => void }) {
  const creatives = useLoad<Creatives>(`/businesses/${bizId}/campaign-creatives`).data;
  const meta = useLoad<MetaStatus>(`/businesses/${bizId}/meta`).data;
  const [designId, setDesignId] = useState(initial.designId);
  const [caption, setCaption] = useState(initial.caption);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [when, setWhen] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!creatives || !meta) return <div className="card muted">Loading…</div>;
  const accounts = meta.assets.filter((a) => a.type !== 'ad_account' && a.linked && a.available);
  if (meta.connection?.status !== 'active' || !accounts.length) return <div className="card">
    <b>{meta.connection?.status !== 'active' ? 'This business is not connected to Meta yet.' : 'No Facebook Page or Instagram account is chosen for this business.'}</b>
    <p className="muted small">{!meta.configured && 'The server also needs a Meta app first; the page below explains how. '}You can post once a Page or Instagram account is connected and ticked.</p>
    <div className="row"><Link className="btn primary" to="/meta">Go to Meta Ads Manager</Link><button className="btn ghost" onClick={close}>Cancel</button></div></div>;
  const sel = picked ?? accounts.map((a) => a.id);
  const d = creatives.designs.find((x) => x.id === designId), usable = d?.ready && !d.stale;
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api<{ ids: string[] }>('POST', `/businesses/${bizId}/posts`, { designId, accounts: sel, caption, scheduledAt: when ? new Date(when).toISOString() : null });
      done(r.ids.length);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <form className="card cal-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div>
        <h3>New post</h3>
        <label>Design<select required value={designId} onChange={(e) => setDesignId(e.target.value)}><option value="">Choose…</option>
          {creatives.designs.map((x) => <option key={x.id} value={x.id}>{x.name} · {x.width}×{x.height}</option>)}</select></label>
        {d && !usable && <p className="warn-text small">{d.ready ? 'This design was edited after its picture was saved.' : 'This design has no saved picture yet.'} <Link to={`/studio/design/${d.id}?ads=1&back=/calendar?design=${d.id}`}>Open it and click “Save for ads”</Link></p>}
        <fieldset className="plain"><legend>Post to</legend>{accounts.map((a) => <label key={a.id} className="check"><input type="checkbox" checked={sel.includes(a.id)}
          onChange={(e) => setPicked(e.target.checked ? [...sel, a.id] : sel.filter((x) => x !== a.id))} />{a.name} <small className="muted">{a.type === 'page' ? 'Facebook Page' : 'Instagram'}</small></label>)}</fieldset>
        <label>Caption <small className="muted">{[...caption].length}/2200 for Instagram</small><textarea rows={6} maxLength={5000} value={caption} onChange={(e) => setCaption(e.target.value)} /></label>
        <label>When <small className="muted">your local time; leave empty to post as soon as it is approved</small><input type="datetime-local" value={when} min={local(new Date().toISOString())} onChange={(e) => setWhen(e.target.value)} /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="row"><button className="btn primary" disabled={busy || !usable || !sel.length}>{busy ? 'Sending…' : 'Send for approval'}</button><button type="button" className="btn ghost" onClick={close}>Cancel</button></div>
      </div>
      <figure className="cal-preview">{d ? <img src={d.ready ? `/api/designs/${d.id}/ad-image` : d.thumbnail ?? undefined} alt={`Picture of ${d.name}`} /> : <div className="camp-preview-empty">Choose a design</div>}
        <figcaption className="muted small">The picture and caption are locked when you send this. Later edits to the design do not change the post.</figcaption></figure>
    </form>
  );
}
