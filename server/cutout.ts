import { existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import type { InferenceSession as Session } from 'onnxruntime-node';

// Local, free background removal with the open ISNet "general use" model (Apache-2.0, via rembg's release).
// Runs on the CPU in this process; one image at a time so a burst of requests can't exhaust memory.
// shortcut: in-process queue; move to the Stage 5 job worker if cut-outs become frequent.
export const MODEL_PATH = process.env.CUTOUT_MODEL ?? join(import.meta.dirname, '..', 'models', 'isnet-general-use.onnx');
const SIZE = 1024;

export const cutoutAvailable = () => existsSync(MODEL_PATH);

let session: Promise<Session> | null = null;
const getSession = () => (session ??= import('onnxruntime-node').then((ort) => ort.InferenceSession.create(MODEL_PATH)));

let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => { const r = queue.then(fn, fn); queue = r.catch(() => {}); return r; };

/** The model's subject mask (0–255, one byte per pixel) for an image, with its decoded RGB pixels. */
const predict = (input: Buffer) => serial(async () => {
  const ort = await import('onnxruntime-node');
  const s = await getSession();
  const { data: full, info } = await sharp(input).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true }); // rotate applies EXIF orientation
  const { width, height } = info;
  const rgb = await sharp(full, { raw: { width, height, channels: 3 } }).resize(SIZE, SIZE, { fit: 'fill' }).raw().toBuffer();
  const t = new Float32Array(3 * SIZE * SIZE);
  for (let i = 0; i < SIZE * SIZE; i++) for (let c = 0; c < 3; c++) t[c * SIZE * SIZE + i] = rgb[i * 3 + c] / 255 - 0.5;
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, SIZE, SIZE]) });
  const pred = out[s.outputNames[0]].data as Float32Array;
  let mi = Infinity, ma = -Infinity;
  for (let i = 0; i < SIZE * SIZE; i++) { mi = Math.min(mi, pred[i]); ma = Math.max(ma, pred[i]); }
  const mask = Buffer.alloc(SIZE * SIZE);
  for (let i = 0; i < SIZE * SIZE; i++) mask[i] = Math.round(((pred[i] - mi) / (ma - mi || 1)) * 255);
  const alpha = await sharp(mask, { raw: { width: SIZE, height: SIZE, channels: 1 } }).resize(width, height, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
  return { full, alpha, width, height };
});

/** Where the main subject is in an image (pixel box), or null when the model finds none. */
export async function subjectBox(input: Buffer) {
  const { alpha, width, height } = await predict(input);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let i = 0; i < width * height; i++) if (alpha[i] > 128) { const x = i % width, y = (i / width) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** Returns a PNG with a transparent background, trimmed to the subject. */
export async function removeBackground(input: Buffer) {
  const { full, alpha, width, height } = await predict(input);
  const rgba = Buffer.alloc(width * height * 4);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let i = 0; i < width * height; i++) {
    full.copy(rgba, i * 4, i * 3, i * 3 + 3); rgba[i * 4 + 3] = alpha[i];
    if (alpha[i] > 24) { const x = i % width, y = (i / width) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const png = sharp(rgba, { raw: { width, height, channels: 4 } });
  // Trim to the subject so layouts can size and place the product precisely.
  if (x1 < 0) return png.png().toBuffer();
  return png.extract({ left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }).png().toBuffer();
}
