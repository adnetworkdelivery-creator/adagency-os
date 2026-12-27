import { lazy, Suspense, useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { NavLink, Route, Routes, Link, useNavigate, useLocation } from 'react-router-dom';
import { api, ApiError, type Me, type Role } from './api.ts';
import { MODULES } from './modules.ts';
import type { Design } from './design/types.ts';
import type { Post } from './Calendar.tsx';
import { Page, Forbidden, useLoad, useActiveBusiness } from './ui.tsx';
import { BusinessList, BusinessDetail, ActiveProducts } from './Businesses.tsx';
// The design studio (Konva) loads only when opened.
const DesignStudio = lazy(() => import('./design/Studio.tsx').then((m) => ({ default: m.DesignStudio })));
const DesignPreview = lazy(() => import('./design/render.tsx').then((m) => ({ default: m.DesignPreview })));
const MediaLibrary = lazy(() => import('./Media.tsx').then((m) => ({ default: m.MediaLibrary })));
const VideoStudio = lazy(() => import('./video/Studio.tsx').then((m) => ({ default: m.VideoStudio })));
const VideoEditor = lazy(() => import('./video/Editor.tsx').then((m) => ({ default: m.VideoEditor })));
const DesignEditor = lazy(() => import('./design/Editor.tsx').then((m) => ({ default: m.DesignEditor })));
const AgentPage = lazy(() => import('./Strategist.tsx').then((m) => ({ default: m.AgentPage })));
const MetaPage = lazy(() => import('./Meta.tsx').then((m) => ({ default: m.MetaPage })));
const CampaignsPage = lazy(() => import('./Campaigns.tsx').then((m) => ({ default: m.CampaignsPage })));
const CampaignEditor = lazy(() => import('./Campaigns.tsx').then((m) => ({ default: m.CampaignEditor })));
const ApprovalsPage = lazy(() => import('./Campaigns.tsx').then((m) => ({ default: m.ApprovalsPage })));
const CalendarPage = lazy(() => import('./Calendar.tsx').then((m) => ({ default: m.CalendarPage })));
const AnalyticsPage = lazy(() => import('./Analytics.tsx').then((m) => ({ default: m.AnalyticsPage })));
const StrategistPage = lazy(() => import('./Strategist.tsx').then((m) => ({ default: m.StrategistPage })));
import type { Business } from './api.ts';

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [notice, setNotice] = useState('');
  const { pathname } = useLocation(), nav = useNavigate();
  const refresh = useCallback(() => api<Me>('GET', '/me').then(setMe, (e) => (e instanceof ApiError && e.status === 401 ? setMe(null) : Promise.reject(e))), []);
  useEffect(() => { refresh(); }, [refresh]);

  if (pathname === '/reset') return <ResetPage onDone={() => { setNotice('Your password is changed. Sign in with the new one.'); setMe(null); nav('/', { replace: true }); }} />;
  if (pathname === '/join') return <JoinPage onDone={() => refresh().then(() => nav('/', { replace: true }))} />;
  if (me === undefined) return <div className="center muted">Loading…</div>;
  if (me === null) return <AuthPage notice={notice} onDone={() => { setNotice(''); refresh(); }} />;
  return <Shell me={me} refresh={refresh} />;
}

/** Three posters fanned out: the three concepts every product gets. */
const Logo = () => (
  <div className="logo"><svg viewBox="1 5 30 21" aria-hidden><rect x="5" y="9" width="11" height="15" rx="1.5" fill="#1fb2e0" transform="rotate(-12 10.5 24)" />
    <rect x="16" y="9" width="11" height="15" rx="1.5" fill="#ffc933" transform="rotate(12 21.5 24)" /><rect x="10.5" y="7" width="11" height="15" rx="1.5" fill="#e6338f" /></svg>
    <span>AD Network<br />Social Studio</span></div>
);

// ---------------------------------------------------------------- auth
const AuthLayout = ({ children }: { children: ReactNode }) => (
  <div className="auth">
    <div className="auth-brand">
      <Logo />
      <h1>One product photo, three posters to choose from.</h1>
      <p>Pick the one you like, edit anything on it, and schedule it to Facebook and Instagram. Each client's work stays separate.</p>
    </div>
    {children}
  </div>
);

/** Opened from the one-time link; the token is after the # in the address. */
function ResetPage({ onDone }: { onDone: () => void }) {
  const [token] = useState(() => location.hash.slice(1));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { history.replaceState(history.state, '', '/reset'); }, []); // keep the token out of the browser history
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    if (f.password !== f.again) return setError('The two passwords are not the same.');
    setError(''); setBusy(true);
    try { await api('POST', '/auth/reset', { token, password: f.password }); onDone(); } catch (err) { setError((err as Error).message); setBusy(false); }
  };
  return (
    <AuthLayout>
      <form className="card auth-card" onSubmit={submit}>
        <h2>Choose a new password</h2>
        {token ? <>
          <label>New password<input name="password" type="password" required minLength={10} maxLength={200} autoComplete="new-password" autoFocus /><small className="muted">At least 10 characters.</small></label>
          <label>New password again<input name="again" type="password" required autoComplete="new-password" /></label>
          <p className="muted small">This signs you out on every device.</p>
        </> : <p>Open the full link from your email again, or ask for a new one.</p>}
        {error && <div className="error" role="alert">{error}</div>}
        {token && <button className="btn primary" disabled={busy}>{busy ? 'Please wait…' : 'Change password'}</button>}
        <a className="btn link" href="/">Back to sign in</a>
      </form>
    </AuthLayout>
  );
}

/** Opened from an invitation link; the token is after the # in the address. */
function JoinPage({ onDone }: { onDone: () => void }) {
  const [token] = useState(() => location.hash.slice(1));
  const [invite, setInvite] = useState<{ email: string; role: Role; workspace: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    history.replaceState(history.state, '', '/join'); // keep the token out of the browser history
    api('POST', '/auth/invitation', { token }).then(setInvite, (e) => setError(token ? e.message : 'Open the full invitation link again, or ask for a new one.'));
  }, [token]);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(''); setBusy(true);
    try { await api('POST', '/auth/join', { token, ...Object.fromEntries(new FormData(e.currentTarget)) }); onDone(); } catch (err) { setError((err as Error).message); setBusy(false); }
  };
  return (
    <AuthLayout>
      <form className="card auth-card" onSubmit={submit}>
        <h2>{invite ? `Join ${invite.workspace}` : 'Your invitation'}</h2>
        {invite && <>
          <p className="muted small">You will sign in as {invite.email}, with the role {invite.role}.</p>
          <input type="hidden" autoComplete="username" value={invite.email} />
          <label>Your name<input name="name" required maxLength={120} autoComplete="name" autoFocus /></label>
          <label>Choose a password<input name="password" type="password" required minLength={10} maxLength={200} autoComplete="new-password" /><small className="muted">At least 10 characters.</small></label>
        </>}
        {!invite && !error && <p className="muted">Checking the link…</p>}
        {error && <div className="error" role="alert">{error}</div>}
        {invite && <button className="btn primary" disabled={busy}>{busy ? 'Please wait…' : 'Create account'}</button>}
        <a className="btn link" href="/">Back to sign in</a>
      </form>
    </AuthLayout>
  );
}

function AuthPage({ onDone, notice }: { onDone: () => void; notice: string }) {
  const [mode, setMode] = useState<'login' | 'register' | 'forgot'>('login');
  const [sentTo, setSentTo] = useState('');
  const registration = useLoad<{ open: boolean }>('/auth/registration').data;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(''); setBusy(true);
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      await api('POST', `/auth/${mode}`, f);
      if (mode === 'forgot') setSentTo(f.email); else onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  const go = (m: typeof mode) => { setMode(m); setError(''); setSentTo(''); };
  return (
    <AuthLayout>
      <form className="card auth-card" onSubmit={submit}>
        <h2>{{ login: 'Sign in', register: 'Create your workspace', forgot: 'Reset your password' }[mode]}</h2>
        {notice && mode === 'login' && <div className="notice" role="status">{notice}</div>}
        {sentTo ? <p role="status">If {sentTo} has an account, a link is on its way. It works for 1 hour. Check the spam folder if you don't see it.</p> : <>
          {mode === 'register' && <>
            <label>Your name<input name="name" required maxLength={120} autoComplete="name" /></label>
            <label>Agency / workspace name<input name="workspaceName" required maxLength={120} /></label>
          </>}
          <label>Email<input name="email" type="email" required autoComplete="email" /></label>
          {mode !== 'forgot' && <label>Password<input name="password" type="password" required minLength={mode === 'register' ? 10 : 1} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
            {mode === 'register' && <small className="muted">At least 10 characters.</small>}
          </label>}
          {error && <div className="error" role="alert">{error}</div>}
          <button className="btn primary" disabled={busy}>{busy ? 'Please wait…' : { login: 'Sign in', register: 'Create account', forgot: 'Email me a link' }[mode]}</button>
        </>}
        {mode === 'login' && <button type="button" className="btn link" onClick={() => go('forgot')}>Forgot password?</button>}
        {mode === 'login' && registration?.open === false && <p className="muted small">New here? Ask your workspace admin for an invitation.</p>}
        {(mode !== 'login' || registration?.open) && <button type="button" className="btn link" onClick={() => go(mode === 'login' ? 'register' : 'login')}>
          {{ login: 'New here? Create an account', register: 'Have an account? Sign in', forgot: 'Back to sign in' }[mode]}
        </button>}
      </form>
    </AuthLayout>
  );
}

// ---------------------------------------------------------------- shell
function Shell({ me, refresh }: { me: Me; refresh: () => void }) {
  const can = (p: string) => me.permissions.includes(p);
  const { pathname } = useLocation();
  const [navOpen, setNavOpen] = useState(false); // phones only
  useEffect(() => setNavOpen(false), [pathname]);
  // Client members only get the pages that concern their own businesses.
  const modules = me.activeWorkspace?.role === 'client' ? MODULES.filter((m) => CLIENT_PATHS.includes(m.path)) : MODULES;
  const groups = [...new Set(modules.map((m) => m.group))];

  return (
    <div className="shell">
      <aside className="sidebar">
        <Logo />
        <button className="btn nav-toggle" aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}>Menu</button>
        <nav aria-label="Main" className={navOpen ? 'open' : ''}>
          {groups.map((g) => (
            <div key={g} className="nav-group">
              <div className="nav-label">{g}</div>
              {modules.filter((m) => m.group === g).map((m) => (
                <NavLink key={m.path} to={m.path} end className="nav-item">
                  <span className="nav-icon" aria-hidden>{m.icon}</span>{m.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <div className="main">
        <TopBar me={me} refresh={refresh} />
        <main className={`content ${/^\/studio\/(design|video)\/./.test(pathname) ? 'wide' : ''}`}>
          {!me.activeWorkspace ? <NoWorkspace me={me} refresh={refresh} /> : (
            <Suspense fallback={<div className="muted">Loading…</div>}><Routes>
              <Route path="/" element={<Dashboard me={me} />} />
              <Route path="/activity" element={can('audit:read') ? <Activity /> : <Forbidden />} />
              <Route path="/integrations" element={can('workspace:read') ? <Integrations /> : <Forbidden />} />
              <Route path="/settings" element={can('workspace:read') ? <Settings me={me} refresh={refresh} /> : <Forbidden />} />
              <Route path="/businesses" element={<BusinessList me={me} />} />
              <Route path="/businesses/:id/:tab?" element={<BusinessDetail me={me} />} />
              <Route path="/products" element={<ActiveProducts me={me} />} />
              <Route path="/studio/design" element={<DesignStudio me={me} />} />
              <Route path="/studio/design/:id" element={<DesignEditor me={me} />} />
              <Route path="/studio/video" element={<VideoStudio me={me} />} />
              <Route path="/studio/video/:id" element={<VideoEditor me={me} />} />
              <Route path="/assets" element={<MediaLibrary me={me} />} />
              <Route path="/agent" element={<AgentPage me={me} />} />
              <Route path="/strategist" element={<StrategistPage me={me} />} />
              <Route path="/meta" element={<MetaPage me={me} />} />
              <Route path="/calendar" element={<CalendarPage me={me} />} />
              <Route path="/analytics" element={<AnalyticsPage me={me} />} />
              <Route path="/campaigns" element={<CampaignsPage me={me} />} />
              <Route path="/campaigns/:id" element={<CampaignEditor me={me} />} />
              <Route path="/approvals" element={<ApprovalsPage me={me} />} />
              <Route path="*" element={<Page title="Not found"><p className="muted">This page does not exist.</p></Page>} />
            </Routes></Suspense>
          )}
        </main>
      </div>
    </div>
  );
}

function TopBar({ me, refresh }: { me: Me; refresh: () => void }) {
  const switchTo = async (orgId: string) => {
    if (orgId === '__new') {
      const name = prompt('Name of the new workspace');
      if (name?.trim()) { await api('POST', '/workspaces', { name }); refresh(); }
      return;
    }
    await api('POST', '/workspaces/switch', { orgId });
    refresh();
  };
  const logout = async () => { await api('POST', '/auth/logout'); location.href = '/'; };

  return (
    <header className="topbar">
      <label className="ws-switch">
        <span className="muted">Workspace</span>
        <select value={me.activeWorkspace?.id ?? ''} onChange={(e) => switchTo(e.target.value)}>
          {!me.activeWorkspace && <option value="">— none —</option>}
          {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          {me.canCreateWorkspace && <option value="__new">+ New workspace…</option>}
        </select>
      </label>
      {me.activeWorkspace && <BusinessSwitch orgId={me.activeWorkspace.id} />}
      <div className="topbar-right">
        {me.activeWorkspace && <span className={`role role-${me.activeWorkspace.role}`}>{me.activeWorkspace.role}</span>}
        <span>{me.user.name}</span>
        <button className="btn ghost" onClick={logout}>Sign out</button>
      </div>
    </header>
  );
}

const CLIENT_PATHS = ['/', '/businesses', '/products', '/studio/design', '/studio/video', '/assets', '/analytics'];

/** The business everything else works on; remembered per workspace. */
function BusinessSwitch({ orgId }: { orgId: string }) {
  const list = useLoad<Business[]>('/businesses');
  const [active, setActive] = useActiveBusiness(orgId);
  const nav = useNavigate();
  const known = list.data?.some((b) => b.id === active);
  useEffect(() => { if (active && list.data && !known) list.reload(); }, [active]); // a business created since the list loaded
  return (
    <label className="ws-switch">
      <span className="muted">Business</span>
      <select value={known ? active! : ''} onFocus={() => list.reload()} onChange={(e) => {
        if (e.target.value === '__new') return nav('/businesses');
        setActive(e.target.value || null);
        if (location.pathname.startsWith('/businesses/')) nav(`/businesses/${e.target.value}`);
      }}>
        <option value="">— Select business —</option>
        {list.data?.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        <option value="__new">Manage businesses…</option>
      </select>
    </label>
  );
}

// ---------------------------------------------------------------- pages
type Integrations = { ffmpeg: { available: boolean; detail: string | null }; meta: { configured: boolean; activeConnections: number }; ai: { configured: boolean; model: string }; cutout: { available: boolean }; imageGen: { configured: boolean }; mail: { configured: boolean }; aiMonthUsd: number };
type AuditEntry = { id: number; action: string; target: string | null; meta: object; created_at: string; user_name: string | null };

function Dashboard({ me }: { me: Me }) {
  const staff = me.permissions.includes('workspace:read');
  const canWrite = me.permissions.includes('business:write');
  const [bizId] = useActiveBusiness(me.activeWorkspace!.id);
  const integ = useLoad<Integrations>(staff ? '/integrations' : null);
  const businesses = useLoad<Business[]>('/businesses');
  const biz = businesses.data?.find((b) => b.id === bizId);
  const designs = useLoad<Design[]>(biz ? `/businesses/${biz.id}/designs` : null);
  const [range] = useState(() => [-30, 90].map((d) => new Date(Date.now() + d * 864e5).toISOString())); // unscheduled posts are dated when they were requested
  const posts = useLoad<Post[]>(biz && staff ? `/businesses/${biz.id}/posts?from=${range[0]}&to=${range[1]}` : null);
  const coming = posts.data?.filter((p) => p.status === 'pending' || p.status === 'approved').sort((a, b) => (a.runAt ?? '').localeCompare(b.runAt ?? ''));

  return (
    <Page title={biz ? biz.name : `Welcome, ${me.user.name.split(' ')[0]}`}
      subtitle={biz ? 'Make a poster, approve it, and it goes out on time.' : businesses.data?.length ? 'Choose a business in the top bar to start.' : 'Add a business with its logo, colours and products to start.'}
      actions={canWrite && (biz ? <Link className="btn primary" to="/studio/design?new">New poster</Link> : businesses.data?.length === 0 && <Link className="btn primary" to="/businesses">Add a business</Link>)}>
      {businesses.error && <div className="error">{businesses.error}</div>}
      {biz && <>
        <div className="section-head"><h2>Latest designs</h2><Link to="/studio/design">See all</Link></div>
        {designs.error && <div className="error">{designs.error}</div>}
        {designs.data?.length === 0 && <div className="card empty">No designs yet for {biz.name}.{canWrite && ' Click “New poster” to get three to choose from.'}</div>}
        <div className="wall">
          {designs.data?.slice(0, 5).map((d) => (
            <Link key={d.id} to={`/studio/design/${d.id}`}>
              {d.thumbnail ? <img src={d.thumbnail} alt="" /> : <Suspense fallback={null}><DesignPreview doc={d.document} width={d.width} height={d.height} maxSize={210} /></Suspense>}
              <span>{d.name}</span>
            </Link>
          ))}
        </div>
        {staff && <>
          <div className="section-head"><h2>Coming up</h2><Link to="/calendar">Open calendar</Link></div>
          <div className="card">
            {posts.error && <div className="error">{posts.error}</div>}
            {coming?.length === 0 && <span className="muted">No posts are waiting or scheduled.</span>}
            <ul className="activity">{coming?.slice(0, 5).map((p) => <li key={p.id}><b>{p.name}</b> on {p.account}, {p.runAt ? when(p.runAt) : 'as soon as it is approved'}
              {p.status === 'pending' && <> <Link to="/approvals">Waiting for approval</Link></>}</li>)}</ul>
          </div></>}
      </>}
      <div className="grid-2 section-title">
        {staff && <div className="card">
          <h3>Set-up</h3>
          {integ.error && <div className="error">{integ.error}</div>}
          {integ.data && <ul className="status-list">
            <Status ok={integ.data.imageGen.configured} label="AI photo scenes" detail={integ.data.imageGen.configured ? 'Key added (free daily allowance)' : 'Needs a free Cloudflare account on the server'} />
            <Status ok={integ.data.ai.configured} label="AI writer" detail={integ.data.ai.configured ? 'Configured' : 'Not set up. Built-in briefs are used instead'} />
            <Status ok={integ.data.cutout.available} label="Photo background removal" detail={integ.data.cutout.available ? 'Installed' : 'Run npm run models on the server'} />
            <Status ok={integ.data.meta.activeConnections > 0} label="Facebook and Instagram" detail={!integ.data.meta.configured ? 'Meta app not configured on the server' : `${integ.data.meta.activeConnections} business${integ.data.meta.activeConnections === 1 ? '' : 'es'} with a verified connection`} />
            <Status ok={integ.data.ffmpeg.available} label="Video rendering" detail={integ.data.ffmpeg.available ? 'Installed' : 'FFmpeg is not installed on the server'} />
          </ul>}
        </div>}
        {me.permissions.includes('audit:read') && <RecentActivity />}
      </div>
    </Page>
  );
}

const Status = ({ ok, label, detail }: { ok: boolean; label: string; detail: string }) => (
  <li><span className={`dot ${ok ? 'ok' : 'off'}`} aria-label={ok ? 'ready' : 'not ready'} /> <div><div>{label}</div><small className="muted">{detail}</small></div></li>
);

function RecentActivity() {
  const { data } = useLoad<AuditEntry[]>('/audit');
  return (
    <div className="card">
      <h3>Recent activity <Link to="/activity" className="small-link">View all</Link></h3>
      <ul className="activity">{data?.slice(0, 6).map((e) => <li key={e.id}><b>{e.user_name ?? 'System'}</b> {describe(e)} <small className="muted">{when(e.created_at)}</small></li>)}</ul>
    </div>
  );
}

const describe = (e: AuditEntry) => `${e.action.replace('.', ' ').replace('_', ' ')}${e.target ? ` · ${e.target}` : ''}`;
const when = (iso: string) => new Date(iso).toLocaleString();

function Activity() {
  const { data, error } = useLoad<AuditEntry[]>('/audit');
  return (
    <Page title="Activity log" subtitle="Last 100 actions in this workspace. Entries cannot be edited.">
      {error && <div className="error">{error}</div>}
      <table className="table"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
        <tbody>{data?.map((e) => <tr key={e.id}><td>{when(e.created_at)}</td><td>{e.user_name ?? 'System'}</td><td><code>{e.action}</code></td><td>{e.target}</td><td><code>{Object.keys(e.meta).length ? JSON.stringify(e.meta) : ''}</code></td></tr>)}</tbody>
      </table>
    </Page>
  );
}

function Integrations() {
  const { data, error } = useLoad<Integrations>('/integrations');
  return (
    <Page title="Integrations" subtitle="Nothing is shown as connected until the server has verified it.">
      {error && <div className="error">{error}</div>}
      {data && <div className="card"><ul className="status-list">
        <Status ok={data.ffmpeg.available} label="FFmpeg (local video rendering, free)" detail={data.ffmpeg.detail ?? 'Not installed'} />
        <Status ok={data.ai.configured} label="AI art director"
          detail={data.ai.configured ? `${data.ai.model} · this month $${data.aiMonthUsd.toFixed(2)} (from our request log; local models are free)` : 'Not configured. Set OLLAMA_URL (free, local) or ANTHROPIC_API_KEY (pay per use) on the server.'} />
        <Status ok={data.cutout.available} label="Background removal (local ISNet model, free)" detail={data.cutout.available ? 'Installed, runs on this server' : 'Model not downloaded. Run npm run models on the server (≈180 MB).'} />
        <Status ok={data.meta.configured} label="Meta Marketing API (official, OAuth)" detail={data.meta.configured ? `Meta app configured · ${data.meta.activeConnections} business${data.meta.activeConnections === 1 ? '' : 'es'} with a verified connection (connect each in Meta Ads Manager)` : 'Not configured. Set META_APP_ID, META_APP_SECRET, PUBLIC_URL and TOKEN_ENCRYPTION_KEY (see docs/META_SETUP.md).'} />
        <Status ok={data.mail.configured} label="Email for password resets (SMTP, free with Gmail)" detail={data.mail.configured ? 'Settings added. Use “Forgot password?” to test it' : 'Not configured. Set SMTP_USER, SMTP_PASS and PUBLIC_URL (see docs/DEPLOY.md). Until then, npm run reset-link on the server makes a link.'} />
      </ul></div>}
    </Page>
  );
}

type Member = { id: string; email: string; name: string; role: Role };
const ROLES: Role[] = ['client', 'viewer', 'editor', 'admin', 'owner'];

function Settings({ me, refresh }: { me: Me; refresh: () => void }) {
  const members = useLoad<Member[]>('/workspace/members');
  const canManage = me.permissions.includes('members:manage');
  const canRename = me.permissions.includes('workspace:update');
  const [link, setLink] = useState<{ url: string; email: string; emailed: boolean } | null>(null);
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const [invites, setInvites] = useState(0); // reloads the invitations
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg({});
    try { await fn(); setMsg({ ok }); members.reload(); setInvites((n) => n + 1); refresh(); } catch (e) { setMsg({ err: (e as Error).message }); }
  };
  const form = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>; };

  return (
    <Page title="Settings" subtitle="Workspace details, members and roles.">
      {msg.ok && <div className="notice">{msg.ok}</div>}
      {msg.err && <div className="error" role="alert">{msg.err}</div>}

      <div className="card">
        <h3>Workspace</h3>
        <form className="row" onSubmit={(e) => { const f = form(e); run(() => api('PATCH', '/workspace', f), 'Workspace renamed'); }}>
          <input name="name" defaultValue={me.activeWorkspace!.name} disabled={!canRename} required maxLength={120} aria-label="Workspace name" />
          {canRename && <button className="btn">Save</button>}
        </form>
      </div>

      <div className="card">
        <h3>Members</h3>
        <p className="muted small">Owner: everything. Admin: settings, members, activity log (and, later, campaign approvals). Editor: create and edit work. Viewer: read only. Client: read only, and only the businesses you grant them.</p>
        <table className="table"><thead><tr><th>Name</th><th>Email</th><th>Role</th>{canManage && <th />}</tr></thead>
          <tbody>{members.data?.map((m) => (
            <tr key={m.id}>
              <td>{m.name}{m.id === me.user.id && <span className="muted"> (you)</span>}</td><td>{m.email}</td>
              <td>{canManage && m.id !== me.user.id
                ? <select aria-label={`Role for ${m.name}`} value={m.role} onChange={(e) => run(() => api('PATCH', `/workspace/members/${m.id}`, { role: e.target.value }), 'Role updated')}>
                    {ROLES.map((r) => <option key={r}>{r}</option>)}</select>
                : m.role}
                {canManage && m.role === 'client' && <ClientAccess userId={m.id} onError={(err) => setMsg({ err })} />}</td>
              {canManage && <td>{m.id !== me.user.id && <button className="btn ghost danger" onClick={() => confirm(`Remove ${m.name} from this workspace?`) && run(() => api('DELETE', `/workspace/members/${m.id}`), 'Member removed')}>Remove</button>}</td>}
            </tr>
          ))}</tbody>
        </table>
        {canManage && (
          <form className="row add-member" onSubmit={(e) => { const f = form(e); const el = e.currentTarget; setMsg({}); setLink(null);
            api('POST', '/workspace/members', f).then((r) => {
              el.reset(); members.reload(); setInvites((n) => n + 1);
              if (r.invited) setLink({ url: new URL(r.link, location.origin).href, email: f.email, emailed: r.emailed }); else setMsg({ ok: 'Member added' });
            }, (err) => setMsg({ err: err.message })); }}>
            <input name="email" type="email" placeholder="colleague@email.com" required aria-label="Member email" />
            <select name="role" defaultValue="editor" aria-label="Role">{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
            <button className="btn primary">Add or invite</button>
          </form>
        )}
        {link && <div className="invite"><label>{link.emailed ? `Emailed to ${link.email}. You can also send the link yourself` : `Send this link to ${link.email} privately`} (works once, for 7 days)
          <input readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} /></label>
          <button className="btn tiny" onClick={() => navigator.clipboard.writeText(link.url).then(() => setMsg({ ok: 'Link copied.' }))}>Copy</button></div>}
        {canManage && <Invitations key={invites} onCancel={(id) => { setLink(null); run(() => api('DELETE', `/workspace/invitations/${id}`), 'Invitation cancelled'); }} />}
      </div>
    </Page>
  );
}

function Invitations({ onCancel }: { onCancel: (id: string) => void }) {
  const list = useLoad<{ id: string; email: string; role: Role; expiresAt: string }[]>('/workspace/invitations').data;
  if (!list?.length) return null;
  return <>
    <h3>Waiting to join</h3>
    <table className="table"><thead><tr><th>Email</th><th>Role</th><th>Link works until</th><th /></tr></thead>
      <tbody>{list.map((i) => <tr key={i.id}><td>{i.email}</td><td>{i.role}</td><td>{new Date(i.expiresAt).toLocaleDateString()}</td>
        <td><button className="btn ghost danger" onClick={() => onCancel(i.id)}>Cancel</button></td></tr>)}</tbody></table>
  </>;
}

function NoWorkspace({ me, refresh }: { me: Me; refresh: () => void }) {
  return (
    <Page title="No active workspace" subtitle="You are not a member of any workspace, or you were removed from the last one.">
      {!me.canCreateWorkspace ? <p>If you belong to another workspace, choose it at the top of the page. Otherwise ask an admin to add you again.</p> : <button className="btn primary" onClick={async () => { const name = prompt('Workspace name'); if (name?.trim()) { await api('POST', '/workspaces', { name }); refresh(); } }}>Create a workspace</button>}
    </Page>
  );
}

/** Which businesses a client member can see. */
function ClientAccess({ userId, onError }: { userId: string; onError: (e: string) => void }) {
  const all = useLoad<Business[]>('/businesses');
  const granted = useLoad<string[]>(`/workspace/members/${userId}/businesses`);
  const [pending, setPending] = useState<string[] | null>(null); // optimistic selection
  const selected = pending ?? granted.data ?? [];
  const toggle = async (id: string, on: boolean) => {
    const next = on ? [...selected, id] : selected.filter((x) => x !== id);
    setPending(next);
    try { await api('PUT', `/workspace/members/${userId}/businesses`, { businessIds: next }); await granted.reload(); } catch (e) { onError((e as Error).message); }
    setPending(null);
  };
  return (
    <details className="access">
      <summary>{selected.length} business{selected.length === 1 ? '' : 'es'}</summary>
      {all.data?.length === 0 && <small className="muted">No businesses yet.</small>}
      {all.data?.map((b) => (
        <label key={b.id} className="check"><input type="checkbox" checked={selected.includes(b.id)} onChange={(e) => toggle(b.id, e.target.checked)} />{b.name}</label>
      ))}
    </details>
  );
}
