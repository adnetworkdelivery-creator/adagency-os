import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, salt, hash] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

// Used when the email is unknown so login takes the same time either way (no account enumeration).
export const DUMMY_HASH = await hashPassword(randomBytes(12).toString('hex'));

export const newSessionToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest();

// client = an external business owner: read-only, and only for the businesses granted to them.
export type Role = 'owner' | 'admin' | 'editor' | 'viewer' | 'client';
export const ROLE_RANK: Record<Role, number> = { client: 0, viewer: 1, editor: 2, admin: 3, owner: 4 };

// Single source of truth for authorization; the server checks these, the UI only mirrors them.
// Later stages add their permissions here (e.g. 'campaigns:approve' for admin+).
const PERMISSIONS = {
  'business:read': 'client',
  'workspace:read': 'viewer',
  'business:write': 'editor',
  'business:archive': 'admin',
  'audit:read': 'admin',
  'members:manage': 'admin',
  'workspace:update': 'admin',
  'meta:manage': 'admin', // connect, link assets, disconnect Meta accounts
  'campaigns:approve': 'admin', // approve publishing and changes to live Meta campaigns
} as const satisfies Record<string, Role>;

export type Permission = keyof typeof PERMISSIONS;

export const can = (role: Role, perm: Permission) => ROLE_RANK[role] >= ROLE_RANK[PERMISSIONS[perm]];
export const permissionsFor = (role: Role) => (Object.keys(PERMISSIONS) as Permission[]).filter((p) => can(role, p));
