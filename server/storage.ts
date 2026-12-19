import { createHash } from 'node:crypto';
import { mkdir, writeFile, access, readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, dirname } from 'node:path';

// shortcut: local disk storage; switch to S3-compatible object storage when running more than one server.
const root = () => process.env.UPLOAD_DIR ?? join(import.meta.dirname, '..', 'uploads');
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Detects the real image type from the file's bytes; the browser-supplied type is not trusted. SVG is refused (can carry scripts). */
export function sniffImage(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

/** Content-addressed: the same file uploaded twice is stored once. Key is built server-side only. */
export async function storeFile(orgId: string, buf: Buffer, ext: string) {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const key = `${orgId}/${sha256}.${ext}`;
  const path = join(root(), key);
  await mkdir(dirname(path), { recursive: true });
  await access(path).catch(() => writeFile(path, buf, { flag: 'wx' }).catch((e) => { if (e.code !== 'EEXIST') throw e; }));
  return { sha256, key };
}

export const readFileStream = (key: string) => createReadStream(join(root(), key));
export const readFileBuffer = (key: string) => readFile(join(root(), key));
