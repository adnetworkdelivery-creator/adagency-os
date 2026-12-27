import { lazy, Suspense, useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { NavLink, Route, Routes, Link, useNavigate, useLocation } from 'react-router-dom';
import { api, ApiError, type Me, type Role } from './api.ts';
import { MODULES, type Module } from './modules.ts';
import { Page, Forbidden, useLoad, useActiveBusiness } from './ui.tsx';
import { BusinessList, BusinessDetail, ActiveProducts } from './Businesses.tsx';
// The design studio (Konva) loads only when opened.
const DesignStudio = lazy(() => import('./design/Studio.tsx').then((m) => ({ default: m.DesignStudio })));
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
  const refresh = useCallback(() => api<Me>('GET', '/me').then(setMe, (e) => (e instanceof ApiError && e.status === 401 ? setMe(null) : Promise.reject(e))), []);
  useEffect(() => { refresh(); }, [refresh]);

  if (me === undefined) return <div className="center muted">Loading…</div>;
  if (me === null) return <AuthPage onDone={refresh} />;
  return <Shell me={me} refresh={refresh} />;
}

// ---------------------------------------------------------------- auth
function AuthPage({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(''); setBusy(true);
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      await api('POST', `/auth/${mode}`, f);
      onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="auth">
      <div className="auth-brand">
        <div className="logo">AdAgency <b>OS</b></div>
        <h1>Design, produce and run advertising for every business you manage.</h1>
        <p className="muted">Graphic design studio · Video production · AI strategist · Meta Ads — one workspace, strict client separation.</p>
      </div>
      <form className="card auth-card" onSubmit={submit}>
        <h2>{mode === 'login' ? 'Sign in' : 'Create your workspace'}</h2>
        {mode === 'register' && <>
          <label>Your name<input name="name" required maxLength={120} autoComplete="name" /></label>
          <label>Agency / workspace name<input name="workspaceName" required maxLength={120} /></label>
        </>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={mode === 'register' ? 10 : 1} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
          {mode === 'register' && <small className="muted">At least 10 characters.</small>}
        </label>
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn primary" disabled={busy}>{busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}</button>
        <button type="button" className="btn link" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }}>
          {mode === 'login' ? 'New here? Create an account' : 'Have an account? Sign in'}
        </button>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- shell
function Shell({ me, refresh }: { me: Me; refresh: () => void }) {
  const can = (p: string) => me.permissions.includes(p);
  const { pathname } = useLocation();
  // Client members only get the pages that concern their own businesses.
  const modules = me.activeWorkspace?.role === 'client' ? MODULES.filter((m) => CLIENT_PATHS.includes(m.path)) : MODULES;
  const groups = [...new Set(modules.map((m) => m.group))];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="logo">AdAgency <b>OS</b></div>
        <nav aria-label="Main">
          {groups.map((g) => (
            <div key={g} className="nav-group">
              <div className="nav-label">{g}</div>
              {modules.filter((m) => m.group === g).map((m) => (
                <NavLink key={m.path} to={m.path} end className="nav-item">
                  <span className="nav-icon" aria-hidden>{m.icon}</span>{m.label}
                  {!m.ready && <span className="pill">S{m.stage}</span>}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <div className="main">
        <TopBar me={me} refresh={refresh} />
        <main className={`content ${/^\/studio\/(design|video)\/./.test(pathname) ? 'wide' : ''}`}>
          {!me.activeWorkspace ? <NoWorkspace refresh={refresh} /> : (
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
              {MODULES.filter((m) => !m.ready).map((m) => <Route key={m.path} path={m.path} element={<Planned m={m} />} />)}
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
          <option value="__new">+ New workspace…</option>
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
type Integrations = { ffmpeg: { available: boolean; detail: string | null }; meta: { configured: boolean; activeConnections: number }; ai: { configured: boolean; model: string }; cutout: { available: boolean }; aiMonthUsd: number };
type AuditEntry = { id: number; action: string; target: string | null; meta: object; created_at: string; user_name: string | null };

function Dashboard({ me }: { me: Me }) {
  const staff = me.permissions.includes('workspace:read');
  const integ = useLoad<Integrations>(staff ? '/integrations' : null);
  const businesses = useLoad<Business[]>('/businesses');
  const canAudit = me.permissions.includes('audit:read');
  const total = MODULES.length;
  const ready = MODULES.filter((m) => m.ready).length;

  return (
    <Page title={`Welcome, ${me.user.name.split(' ')[0]}`} subtitle={`${me.activeWorkspace!.name} · platform foundation live (${ready}/${total} modules). New modules unlock stage by stage.`}>
      <div className="stats">
        <Stat label="Businesses & clients" value={String(businesses.data?.length ?? '…')} hint={<Link to="/businesses">Manage</Link>} />
        <Stat label="Products & services" value={String(businesses.data?.reduce((n, b) => n + (b.productCount ?? 0), 0) ?? '…')} hint="Across all businesses" />
        <Stat label="Creatives" value="—" hint="Stage 3" />
        <Stat label="Ad spend (30 days)" value="—" hint="Real Meta data, Stage 13" />
      </div>

      <div className="grid-2">
        {staff && <div className="card">
          <h3>Platform readiness</h3>
          {integ.error && <div className="error">{integ.error}</div>}
          {integ.data && <ul className="status-list">
            <Status ok={integ.data.ffmpeg.available} label="Video rendering engine (FFmpeg)" detail={integ.data.ffmpeg.available ? 'Installed' : 'Not installed on server'} />
            <Status ok={integ.data.ai.configured} label="AI provider" detail={integ.data.ai.configured ? 'API key configured' : 'Not configured (optional)'} />
            <Status ok={integ.data.cutout.available} label="Background removal (local)" detail={integ.data.cutout.available ? 'Installed' : 'Run npm run models'} />
            <Status ok={integ.data.meta.activeConnections > 0} label="Meta advertising accounts" detail={!integ.data.meta.configured ? 'Meta app not configured on the server' : `${integ.data.meta.activeConnections} business${integ.data.meta.activeConnections === 1 ? '' : 'es'} with a verified connection`} />
          </ul>}
        </div>}
        {canAudit && <RecentActivity />}
      </div>

      <h2 className="section-title">Modules</h2>
      <div className="modules">
        {MODULES.filter((m) => m.path !== '/' && (staff || CLIENT_PATHS.includes(m.path))).map((m) => (
          <Link key={m.path} to={m.path} className="card module">
            <div className="module-head"><span className="module-icon" aria-hidden>{m.icon}</span>{m.label}
              <span className={`pill ${m.ready ? 'pill-ok' : ''}`}>{m.ready ? 'Live' : `Stage ${m.stage}`}</span></div>
            <p className="muted">{m.summary}</p>
          </Link>
        ))}
      </div>
    </Page>
  );
}

const Stat = ({ label, value, hint }: { label: string; value: string; hint: ReactNode }) => (
  <div className="card stat"><div className="muted">{label}</div><div className="stat-value">{value}</div><small className="muted">{hint}</small></div>
);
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
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg({});
    try { await fn(); setMsg({ ok }); members.reload(); refresh(); } catch (e) { setMsg({ err: (e as Error).message }); }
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
          <form className="row add-member" onSubmit={(e) => { const f = form(e); const el = e.currentTarget; run(async () => { await api('POST', '/workspace/members', f); el.reset(); }, 'Member added'); }}>
            <input name="email" type="email" placeholder="colleague@email.com" required aria-label="Member email" />
            <select name="role" defaultValue="editor" aria-label="Role">{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
            <button className="btn primary">Add member</button>
          </form>
        )}
      </div>
    </Page>
  );
}

function Planned({ m }: { m: Module }) {
  return (
    <Page title={m.label}>
      <div className="card planned">
        <span className="pill">Stage {m.stage}</span>
        <p>{m.summary}</p>
        <p className="muted">This module is part of the build plan and is not available yet. Nothing on this page is simulated.</p>
      </div>
    </Page>
  );
}

function NoWorkspace({ refresh }: { refresh: () => void }) {
  return (
    <Page title="No active workspace" subtitle="You are not a member of any workspace, or you were removed from the last one.">
      <button className="btn primary" onClick={async () => { const name = prompt('Workspace name'); if (name?.trim()) { await api('POST', '/workspaces', { name }); refresh(); } }}>Create a workspace</button>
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
