import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { groupBySize, PLACEMENTS, videoIssues, type Placement, type Safe } from '../../shared/platforms.ts';

type Result = { label: string; href: string; warning?: string } | { label: string; error: string };

/** Pick placements; one adapted copy is made per canvas size (e.g. Reels, Stories, TikTok and Shorts share 1080×1920). */
export function AdaptDialog({ kind, width, height, onAdapt, onClose, extra }: {
  kind: 'image' | 'video'; width: number; height: number; onClose: () => void; extra?: ReactNode;
  onAdapt: (group: Placement[]) => Promise<{ href: string; warning?: string }>;
}) {
  const options = PLACEMENTS.filter((p) => p.kinds.includes(kind));
  const [picked, setPicked] = useState<string[]>(options.filter((p) => p.width !== width || p.height !== height).map((p) => p.id).filter((id) => id !== 'web_mrec'));
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const groups = groupBySize(picked);
  const run = async () => {
    setBusy(true); setResults([]);
    for (const g of groups) {
      const label = `${g[0].width}×${g[0].height} · ${g.map((p) => p.label).join(', ')}`;
      try { const r = await onAdapt(g); setResults((x) => [...x, { label, ...r }]); } catch (e) { setResults((x) => [...x, { label, error: (e as Error).message }]); }
    }
    setBusy(false);
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal adapt" role="dialog" aria-modal="true" aria-label="Adapt to platforms" onClick={(e) => e.stopPropagation()}>
        <button className="btn ghost close" onClick={onClose} aria-label="Close">✕</button>
        <h2>Adapt to platforms</h2>
        <p className="muted small">Makes an editable copy for each size; this {kind === 'video' ? 'video' : 'design'} ({width}×{height}) is not changed. Text and logos are moved out of each platform’s button areas. Review every copy before publishing.</p>
        <div className="adapt-list">
          {options.map((p) => (
            <label key={p.id} className="adapt-item">
              <input type="checkbox" checked={picked.includes(p.id)} disabled={busy} onChange={(e) => setPicked(e.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} />
              <span><b>{p.label}</b> <span className="muted">{p.width}×{p.height}{p.maxSeconds && kind === 'video' ? ` · ≤ ${p.maxSeconds >= 120 ? `${Math.round(p.maxSeconds / 60)} min` : `${p.maxSeconds} s`}` : ''}</span><small className="muted">{p.note}</small></span>
            </label>
          ))}
        </div>
        {extra}
        <div className="row">
          <button className="btn primary" disabled={busy || !groups.length} onClick={run}>{busy ? 'Adapting…' : `Create ${groups.length} ${groups.length === 1 ? 'copy' : 'copies'}`}</button>
          <span className="muted small">Recommended specs as published by each platform; they change, so check before large campaigns.</span>
        </div>
        {results.length > 0 && <ul className="adapt-results">{results.map((r) => (
          <li key={r.label}>{'error' in r ? <span className="error">{r.label}: {r.error}</span>
            : <><Link to={r.href}>{r.label}</Link>{r.warning && <span className="warn small"> — {r.warning}</span>}</>}</li>))}</ul>}
      </div>
    </div>
  );
}

/** Shades the areas a placement covers with its own buttons and captions. */
export function SafeZone({ safe }: { safe: Safe }) {
  const pct = (n: number) => `${n * 100}%`;
  return (
    <div className="safe-zone" aria-hidden>
      <div style={{ top: 0, left: 0, right: 0, height: pct(safe.top) }} />
      <div style={{ bottom: 0, left: 0, right: 0, height: pct(safe.bottom) }} />
      <div style={{ top: pct(safe.top), bottom: pct(safe.bottom), left: 0, width: pct(safe.left) }} />
      <div style={{ top: pct(safe.top), bottom: pct(safe.bottom), right: 0, width: pct(safe.right) }} />
    </div>
  );
}

/** Chooser for the safe-zone guide, offering the placements of the canvas's shape. */
export function SafeZonePicker({ width, height, value, onChange }: { width: number; height: number; value: string; onChange: (id: string) => void }) {
  const fits = PLACEMENTS.filter((p) => Math.abs(p.width / p.height - width / height) < 0.02 && (p.safe.top || p.safe.bottom || p.safe.left || p.safe.right));
  if (!fits.length) return null;
  return (
    <select className="safe-picker" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Safe zone guide">
      <option value="">Safe zone: off</option>{fits.map((p) => <option key={p.id} value={p.id}>Safe zone: {p.label}</option>)}
    </select>
  );
}
export const safeOf = (id: string) => PLACEMENTS.find((p) => p.id === id)?.safe ?? null;

/** Which placements a rendered video is ready for, and why not for the rest. */
export function PlacementChecks({ r }: { r: { width: number; height: number; duration: number; sizeBytes: number | null } }) {
  const video = PLACEMENTS.filter((p) => p.kinds.includes('video'));
  const ok = video.filter((p) => !videoIssues(r, p).length);
  const near = video.filter((p) => videoIssues(r, p).length && !videoIssues(r, p).some((i) => i.startsWith('needs')));
  return (
    <small className="placement-checks">
      {ok.length ? <span className="ok">✓ {ok.map((p) => p.label).join(', ')}</span> : <span className="muted">Not sized for a listed placement</span>}
      {near.map((p) => <span key={p.id} className="warn"> · ⚠ {p.label}: {videoIssues(r, p).join(', ')}</span>)}
    </small>
  );
}
