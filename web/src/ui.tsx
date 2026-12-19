import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from './api.ts';

export const Page = ({ title, subtitle, actions, children }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <section>
    <div className="page-head"><div><h1>{title}</h1>{subtitle && <p className="muted subtitle">{subtitle}</p>}</div>{actions}</div>
    {children}
  </section>
);
export const Forbidden = () => <Page title="Restricted"><p className="muted">Your role in this workspace does not include access to this page.</p></Page>;

/** GET path and keep the result; pass null to skip. */
export function useLoad<T>(path: string | null) {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const reload = useCallback(() => path ? api<T>('GET', path).then((data) => setState({ data }), (e) => setState({ error: e.message })) : Promise.resolve(), [path]);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

/** The business the user is working on, remembered per workspace so it is never asked twice. */
export function useActiveBusiness(orgId: string) {
  const key = `activeBusiness:${orgId}`;
  const [id, setId] = useState(() => localStorage.getItem(key));
  useEffect(() => {
    const sync = () => setId(localStorage.getItem(key));
    sync();
    addEventListener('active-business', sync);
    return () => removeEventListener('active-business', sync);
  }, [key]);
  const set = (v: string | null) => {
    if (v) localStorage.setItem(key, v); else localStorage.removeItem(key);
    dispatchEvent(new Event('active-business'));
  };
  return [id, set] as const;
}

export const formatMoney = (value: string | number | null, currency: string) =>
  value == null ? '—' : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(value));

export const assetUrl = (id: string | null) => (id ? `/api/assets/${id}/file` : undefined);

/** Loads a Google Font for previews (fonts are only used for display here). */
export function useGoogleFont(family?: string) {
  useEffect(() => {
    if (!family?.trim()) return;
    const id = `gf-${family}`;
    if (document.getElementById(id)) return;
    const link = Object.assign(document.createElement('link'), { id, rel: 'stylesheet', href: `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@400;700&display=swap` });
    document.head.appendChild(link);
  }, [family]);
}

/** Google Fonts offered in font pickers (any Google Font name can also be typed). */
export const FONTS = ['Inter', 'Montserrat', 'Poppins', 'Roboto', 'Open Sans', 'Lato', 'Oswald', 'Playfair Display', 'Bebas Neue', 'Raleway', 'Nunito',
  'DM Sans', 'Archivo Black', 'Anton', 'Barlow Condensed', 'Rubik', 'Work Sans', 'Manrope', 'Space Grotesk', 'Lora', 'Merriweather', 'Pacifico', 'Lobster', 'Righteous'];
