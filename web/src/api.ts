export type Role = 'owner' | 'admin' | 'editor' | 'viewer';
export type Workspace = { id: string; name: string; role: Role };
export type Me = { user: { id: string; email: string; name: string }; workspaces: Workspace[]; activeWorkspace: Workspace | null; permissions: string[] };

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
