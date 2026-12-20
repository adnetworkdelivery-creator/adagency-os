import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, access, readFile, rename, unlink } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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

export const storagePath = (key: string) => join(root(), key);
export const fileExists = (key: string) => access(storagePath(key)).then(() => true, () => false);
export const removeFile = (key: string) => unlink(storagePath(key)).catch((e) => { if (e.code !== 'ENOENT') throw e; });

/** Streams an upload to a temp file while hashing it, so large videos never sit in memory. */
export async function streamToTemp(input: Readable) {
  const path = join(root(), 'tmp', randomUUID());
  await mkdir(dirname(path), { recursive: true });
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({ transform(chunk, _enc, cb) { hash.update(chunk); bytes += chunk.length; cb(null, chunk); } });
  try { await pipeline(input, tap, createWriteStream(path)); } catch (e) { await unlink(path).catch(() => {}); throw e; }
  return { path, bytes, sha256: hash.digest('hex') };
}

/** Moves a verified temp file to its content-addressed key (kept once if it already exists). */
export async function commitTemp(tempPath: string, orgId: string, sha256: string, ext: string) {
  const key = `${orgId}/${sha256}.${ext}`;
  await mkdir(dirname(storagePath(key)), { recursive: true });
  if (await fileExists(key)) await unlink(tempPath); else await rename(tempPath, storagePath(key));
  return key;
}
