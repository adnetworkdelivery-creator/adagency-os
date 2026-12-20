import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { audit, withTenant, type Db } from './db.ts';
import type { Ctx } from './businesses.ts';
import { HttpError } from './http.ts';
import { enqueue, ffmpeg } from './media.ts';
import { storagePath, storeFile } from './storage.ts';
import { costUsd, AI_MODEL, type AiCall } from './creative.ts';
import { SUBTITLE_LANGUAGES, VOICES, type Segment } from '../shared/timeline.ts';

// Local, free speech: Kokoro voices (text to speech) and Whisper + Silero VAD (speech to text), all Apache-2.0/MIT,
// run on the CPU through sherpa-onnx. No audio leaves the server. Models: `npm run models:audio`.
const DIR = process.env.SPEECH_MODELS_DIR ?? join(import.meta.dirname, '..', 'models');
const K = join(DIR, 'kokoro-int8-multi-lang-v1_0');
const W = join(DIR, 'sherpa-onnx-whisper-base');
const FILES = { tts: [join(K, 'model.int8.onnx'), join(K, 'voices.bin')], asr: [join(W, 'base-encoder.int8.onnx'), join(W, 'base-decoder.int8.onnx'), join(DIR, 'silero_vad.onnx')] };
export const speechAvailable = () => ({ voiceover: FILES.tts.every(existsSync), subtitles: FILES.asr.every(existsSync) });
const THREADS = Number(process.env.SPEECH_THREADS ?? 2);

const fatal = (m: string) => Object.assign(new Error(m), { fatal: true });
const sherpa = () => createRequire(import.meta.url)('sherpa-onnx-node');
// One voice model in memory at a time (~0.4 GB); switching language reloads it (~1–2 s).
let tts: { lang: string; engine: Promise<any> } | null = null;
const ttsFor = (lang: string) => {
  if (tts?.lang !== lang) tts = { lang, engine: sherpa().OfflineTts.createAsync({ model: { kokoro: { model: FILES.tts[0], voices: FILES.tts[1], tokens: join(K, 'tokens.txt'),
    lexicon: `${join(K, lang === 'en' ? 'lexicon-gb-en.txt' : 'lexicon-us-en.txt')},${join(K, 'lexicon-zh.txt')}`, dataDir: join(K, 'espeak-ng-data'), dictDir: join(K, 'dict'), lang } },
    numThreads: THREADS, maxNumSentences: 1 }) };
  return tts.engine;
};
const recognizers = new Map<string, any>();
const recognizer = (language: string) => {
  if (!recognizers.has(language)) recognizers.set(language, new (sherpa().OfflineRecognizer)({ featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { whisper: { encoder: FILES.asr[0], decoder: FILES.asr[1], language, task: 'transcribe', tailPaddings: -1 }, tokens: join(W, 'base-tokens.txt'), numThreads: THREADS } }));
  return recognizers.get(language);
};

/** Spoken audio for `text` as a 24 kHz WAV file at `out`; returns its length in seconds. */
export async function synthesize(text: string, voiceId: string, speed: number, out: string) {
  const v = VOICES.find((x) => x.id === voiceId);
  if (!v) throw fatal('Unknown voice');
  // Synthesis is deterministic: a failure will not succeed on retry.
  const a = await (await ttsFor(v.lang)).generateAsync({ text, sid: v.sid, speed }).catch((e: Error) => { throw fatal(`The voice could not read this text (${e.message})`); });
  if (!a.samples.length) throw fatal('The voice produced no audio for this text');
  sherpa().writeWave(out, { samples: a.samples, sampleRate: a.sampleRate });
  return a.samples.length / a.sampleRate;
}

/** Mono 16 kHz float samples of any audio/video file. */
async function pcm16k(path: string, timeoutMs: number) {
  const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const chunks: Buffer[] = [];
  for await (const c of child.stdout) chunks.push(c);
  clearTimeout(timer);
  const buf = Buffer.concat(chunks);
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
}

/** Speech segments with text: Silero VAD finds speech, Whisper transcribes each piece (≤ 20 s). */
export async function transcribe(path: string, language: string, timeoutMs: number): Promise<{ language: string; segments: Segment[] }> {
  const samples = await pcm16k(path, timeoutMs);
  const s = sherpa();
  const vad = new s.Vad({ sileroVad: { model: FILES.asr[2], threshold: 0.5, minSilenceDuration: 0.3, minSpeechDuration: 0.25, windowSize: 512, maxSpeechDuration: 20 }, sampleRate: 16000, numThreads: 1 }, 60);
  const rec = recognizer(language);
  const segments: Segment[] = [];
  const langs: Record<string, number> = {};
  const drain = async () => {
    while (!vad.isEmpty()) {
      const seg = vad.front(false); vad.pop();
      const st = rec.createStream();
      st.acceptWaveform({ samples: seg.samples, sampleRate: 16000 });
      await rec.decodeAsync(st);
      const r = rec.getResult(st);
      const text = String(r.text ?? '').trim();
      // Whisper invents text on noise/music; skip bracketed sound tags and empty results.
      if (!text || /^[[(].*[\])]$/.test(text)) continue;
      if (r.lang) langs[r.lang] = (langs[r.lang] ?? 0) + seg.samples.length;
      segments.push({ start: Math.round((seg.start / 16000) * 100) / 100, end: Math.round(((seg.start + seg.samples.length) / 16000) * 100) / 100, text });
    }
  };
  for (let i = 0; i < samples.length; i += 512) { vad.acceptWaveform(samples.subarray(i, i + 512)); await drain(); }
  vad.flush(); await drain();
  return { language: language || (Object.entries(langs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''), segments };
}

// ---------------------------------------------------------------- jobs
const finish = (db: Db, orgId: string, id: string, result: object) =>
  withTenant(db, orgId, (tx) => tx.query(`UPDATE speech_tasks SET status = 'ready', result = $2, error = NULL, finished_at = now() WHERE id = $1`, [id, result]));

export async function runSpeechTask(db: Db, orgId: string, taskId: string) {
  const t = await withTenant(db, orgId, async (tx) => (await tx.query(`UPDATE speech_tasks SET status = 'working' WHERE id = $1 RETURNING kind, input, business_id, created_by`, [taskId])).rows[0]);
  if (!t) return;
  if (t.kind === 'voiceover') {
    if (!speechAvailable().voiceover) throw fatal('Voiceover models are not installed on the server (run “npm run models:audio”).');
    const { text, voice, speed, title } = t.input;
    const dir = await mkdtemp(join(tmpdir(), 'vo-'));
    try {
      const seconds = await synthesize(text, voice, speed, join(dir, 'v.wav'));
      await ffmpeg(['-i', join(dir, 'v.wav'), '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '1', join(dir, 'v.m4a')], 120_000);
      const { sha256, key } = await storeFile(orgId, await readFile(join(dir, 'v.m4a')), 'm4a');
      const voiceLabel = VOICES.find((v) => v.id === voice)!.label;
      const mediaId = await withTenant(db, orgId, async (tx) => {
        const r = (await tx.query(`INSERT INTO media (org_id, business_id, kind, purpose, title, filename, mime, size_bytes, sha256, storage_key, duration_s, has_audio, probe, licence, licence_note, created_by)
          VALUES ($1,$2,'audio','voiceover',$3,$4,'audio/mp4',$5,$6,$7,$8,true,$9,'own',$10,$11) RETURNING id`,
          [orgId, t.business_id, title, `${title.replace(/[^\w.\- ]/g, '_').slice(0, 100)}.m4a`, (await stat(storagePath(key))).size, sha256, key, Math.round(seconds * 1000) / 1000,
            { container: 'mov,mp4,m4a', audioCodec: 'aac', generated: 'kokoro' }, `Generated on this server with the Kokoro voice ${voiceLabel} (Apache-2.0). Script: ${text.slice(0, 200)}`, t.created_by])).rows[0];
        await enqueue(tx, orgId, 'media.process', { mediaId: r.id });
        return r.id;
      });
      await finish(db, orgId, taskId, { mediaId, seconds: Math.round(seconds * 10) / 10 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  } else {
    if (!speechAvailable().subtitles) throw fatal('Subtitle models are not installed on the server (run “npm run models:audio”).');
    const { mediaIds, language } = t.input as { mediaIds: string[]; language: string };
    const transcripts: Record<string, Segment[]> = {};
    const detected = new Set<string>();
    for (const id of mediaIds) {
      const m = await withTenant(db, orgId, async (tx) => (await tx.query('SELECT storage_key, duration_s::float8 AS d, has_audio, transcripts FROM media WHERE id = $1', [id])).rows[0]);
      if (!m || !m.has_audio) continue;
      const cacheKey = language || 'auto';
      let tr = m.transcripts[cacheKey];
      if (!tr) {
        tr = await transcribe(storagePath(m.storage_key), language, 120_000 + m.d * 10_000);
        await withTenant(db, orgId, (tx) => tx.query(`UPDATE media SET transcripts = transcripts || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1`, [id, cacheKey, tr]));
      }
      transcripts[id] = tr.segments;
      if (tr.language) detected.add(tr.language);
    }
    await finish(db, orgId, taskId, { transcripts, languages: [...detected] });
  }
}

export async function markSpeechFailed(db: Db, orgId: string, taskId: string, error: string) {
  await withTenant(db, orgId, (tx) => tx.query(`UPDATE speech_tasks SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [taskId, error.slice(0, 500)]));
}

// ---------------------------------------------------------------- HTTP
const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } as const;

const SCRIPT_SYSTEM = `You write voiceover scripts for short video ads. Write only the words to be spoken, in the requested language, with no stage directions,
labels, emojis or quotes. Spell out symbols a narrator would say (e.g. "R7,999" as written is fine; avoid URLs unless asked). Use only facts from the brief:
never invent prices, discounts, guarantees or claims. Fit the requested length at about 2.5 words per second. End with the call to action if one is given.`;
const scriptSchema = { type: 'object', additionalProperties: false, required: ['script'], properties: { script: { type: 'string' } } };

export async function speechRoutes(app: FastifyInstance, { requirePerm, tenant, ai }: Ctx & { ai: AiCall | null }) {
  app.get('/api/speech', { preHandler: requirePerm('business:read') }, async () => ({ ...speechAvailable(), aiScript: !!ai, voices: VOICES, languages: SUBTITLE_LANGUAGES }));

  const create = async (req: any, businessId: string, kind: 'voiceover' | 'transcribe', input: object, check: (tx: any) => Promise<void>) => tenant(req, async (tx) => {
    const b = (await tx.query('SELECT name FROM businesses WHERE id = $1 AND archived_at IS NULL', [businessId])).rows[0];
    if (!b) throw new HttpError(404, 'Business not found');
    await check(tx);
    const r = (await tx.query(`INSERT INTO speech_tasks (org_id, business_id, kind, input, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, status`, [req.auth.orgId, businessId, kind, input, req.auth.userId])).rows[0];
    await enqueue(tx, req.auth.orgId, 'speech.run', { taskId: r.id });
    await audit(tx, req.auth.orgId, req.auth.userId, `speech.${kind}_requested`, b.name, kind === 'voiceover' ? { voice: (input as any).voice, chars: (input as any).text.length } : { media: (input as any).mediaIds.length }, req.ip);
    return r;
  });

  app.post('/api/businesses/:id/voiceovers', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['text', 'voice'], properties: {
      text: { type: 'string', minLength: 1, maxLength: 2000 }, voice: { type: 'string', enum: VOICES.map((v) => v.id) },
      speed: { type: 'number', minimum: 0.7, maximum: 1.4 }, title: { type: 'string', maxLength: 120 } } } },
  }, async (req, reply) => {
    if (!speechAvailable().voiceover) throw new HttpError(503, 'Voiceover models are not installed on the server (run “npm run models:audio”).');
    const b = req.body as { text: string; voice: string; speed?: number; title?: string };
    const text = b.text.trim();
    if (!text) throw new HttpError(400, 'Write the script to speak');
    const title = b.title?.trim() || `Voiceover · ${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`;
    return reply.status(202).send(await create(req, (req.params as { id: string }).id, 'voiceover', { text, voice: b.voice, speed: b.speed ?? 1, title }, async () => {}));
  });

  app.post('/api/businesses/:id/transcriptions', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['mediaIds'], properties: {
      mediaIds: { type: 'array', minItems: 1, maxItems: 30, uniqueItems: true, items: uuid }, language: { type: 'string', enum: Object.keys(SUBTITLE_LANGUAGES) } } } },
  }, async (req, reply) => {
    if (!speechAvailable().subtitles) throw new HttpError(503, 'Subtitle models are not installed on the server (run “npm run models:audio”).');
    const { id } = req.params as { id: string };
    const b = req.body as { mediaIds: string[]; language?: string };
    return reply.status(202).send(await create(req, id, 'transcribe', { mediaIds: b.mediaIds, language: b.language ?? '' }, async (tx) => {
      const n = (await tx.query(`SELECT count(*)::int AS n FROM media WHERE id = ANY($1) AND business_id = $2 AND status = 'ready'`, [b.mediaIds, id])).rows[0].n;
      if (n !== b.mediaIds.length) throw new HttpError(400, 'Choose ready media of this business');
    }));
  });

  app.get('/api/speech-tasks/:id', { preHandler: requirePerm('business:read'), schema: idParams }, async (req) => tenant(req, async (tx) => {
    const r = (await tx.query(`SELECT id, kind, status, error, result FROM speech_tasks WHERE id = $1`, [(req.params as { id: string }).id])).rows[0];
    if (!r) throw new HttpError(404, 'Task not found');
    return r;
  }));

  // Optional: Claude writes the script from the business facts (paid per use; everything else here is free and local).
  app.post('/api/businesses/:id/voiceover-script', {
    preHandler: requirePerm('business:write'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { ...idParams, body: { type: 'object', additionalProperties: false, required: ['seconds'], properties: {
      seconds: { type: 'integer', minimum: 5, maximum: 120 }, instruction: { type: 'string', maxLength: 600 },
      language: { type: 'string', maxLength: 40 }, productId: { anyOf: [{ type: 'null' }, uuid] } } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const body = req.body as { seconds: number; instruction?: string; language?: string; productId?: string | null };
    const { b, p } = await tenant(req, async (tx) => {
      const b = (await tx.query('SELECT name, industry, description, currency, brand, ad_preferences, website FROM businesses WHERE id = $1 AND archived_at IS NULL', [id])).rows[0];
      if (!b) throw new HttpError(404, 'Business not found');
      const p = body.productId ? (await tx.query('SELECT name, description, price, compare_at_price, offer FROM products WHERE id = $1 AND business_id = $2', [body.productId, id])).rows[0] : null;
      if (body.productId && !p) throw new HttpError(400, 'Product does not belong to this business');
      return { b, p };
    });
    if (!ai) throw new HttpError(503, 'AI is not configured on the server (set ANTHROPIC_API_KEY). You can write the script yourself; voices are free and local.');
    const brief = { business: { name: b.name, industry: b.industry, description: b.description, website: b.website, voice: b.brand.voice, tone: b.ad_preferences.tone,
      audience: b.ad_preferences.audience, ctas: b.ad_preferences.ctas ?? [], currency: b.currency }, product: p, seconds: body.seconds,
      words: Math.round(body.seconds * 2.5), language: body.language || 'English', instruction: body.instruction ?? '' };
    let res: Awaited<ReturnType<AiCall>>;
    try { res = await ai({ system: SCRIPT_SYSTEM, content: [{ type: 'text', text: `Brief (JSON):\n${JSON.stringify(brief, null, 2)}` }], schema: scriptSchema }); } catch (e) {
      req.log.error(e);
      throw new HttpError(502, 'The AI service did not respond. Try again shortly.');
    }
    const cost = costUsd(res.model, res.inputTokens, res.outputTokens);
    let script = '';
    if (!res.refused) { try { script = String(JSON.parse(res.text).script ?? '').trim().slice(0, 2000); } catch { /* below */ } }
    await tenant(req, async (tx) => {
      await tx.query(`INSERT INTO ai_requests (org_id, business_id, kind, cache_key, model, input_tokens, output_tokens, cost_usd, result, created_by)
        VALUES ($1,$2,'voiceover_script',$3,$4,$5,$6,$7,$8,$9)`,
      [req.auth.orgId, id, `vo:${createHash('sha256').update(JSON.stringify(brief)).digest('hex')}`, res.model ?? AI_MODEL, res.inputTokens, res.outputTokens, cost.toFixed(4), { script }, req.auth.userId]);
      await audit(tx, req.auth.orgId!, req.auth.userId, 'ai.voiceover_script', b.name, { seconds: body.seconds, costUsd: Number(cost.toFixed(4)) }, req.ip);
    });
    if (!script) throw new HttpError(502, res.refused ? 'The AI declined this brief. Try rewording the instruction.' : 'The AI returned no script. Try again.');
    return { script, costUsd: Number(cost.toFixed(4)), model: res.model };
  });
}
