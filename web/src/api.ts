import type { Feature } from '../../shared/features.ts';
import type { DirectionId } from '../../shared/directions.ts';
export type Role ='owner' | 'admin' | 'editor' | 'viewer' | 'client';
export type Workspace = { id: string; name: string; role: Role };
export type Me = { user: { id: string; email: string; name: string }; workspaces: Workspace[]; activeWorkspace: Workspace | null; permissions: string[]; canCreateWorkspace: boolean };

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** All mutating requests are JSON so the server's CSRF check passes. */
export async function api<T = any>(method: string, path: string, body?: object): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  return data as T;
}

export type BrandColor = { name: string; hex: string };
export type Brand = { colors?: BrandColor[]; headingFont?: string; bodyFont?: string; tagline?: string; voice?: string; style?: string; avoid?: string };
export type AdPreferences = { objective?: string; audience?: string; locations?: string; ageMin?: number; ageMax?: number; platforms?: string[]; tone?: string; ctas?: string[]; monthlyBudget?: number | null; notes?: string };
export type Business = {
  id: string; name: string; industry: string; description: string; website: string; phone: string; email: string; address: string;
  currency: string; logoAssetId: string | null; brand: Brand; adPreferences: AdPreferences; archivedAt: string | null; productCount?: number;
};
export type Product = {
  id: string; businessId: string; kind: 'product' | 'service'; name: string; description: string; category: string; sku: string;
  price: string | null; compareAtPrice: string | null; offer: string; imageAssetId: string | null; active: boolean;
};
export type Asset = { id: string; kind: string; filename: string; mime: string; sizeBytes: number };

export async function uploadImage(businessId: string, kind: 'logo' | 'product_image' | 'image', file: File): Promise<Asset> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`/api/businesses/${businessId}/assets?kind=${kind}`, { method: 'POST', body: form, headers: { 'x-requested-with': 'fetch' } });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Upload failed (${res.status})`);
  return data;
}

/** A creative concept from the AI art director (server/creative.ts) or the local quick-variation generator. */
export type Concept = {
  name: string; rationale: string; layout: string; background: 'layout' | 'spotlight' | 'rays' | 'circles' | 'diagonal';
  headline: string; subheadline: string; offer: string; cta: string; primary: string; accent: string;
  badge: 'burst' | 'circle' | 'rounded' | 'ribbon' | 'none'; uppercase: boolean; features?: Feature[];
  direction?: DirectionId; scene?: string; // set for the three fixed directions (shared/directions.ts)
};
