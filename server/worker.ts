import type { Db } from './db.ts';
import { markMediaFailed, processMedia } from './media.ts';
import { markRenderFailed, renderVideo } from './render.ts';
import { markProductionFailed, produceVideos } from './autoedit.ts';
import { anthropicCall, ollamaCall, type AiCall } from './creative.ts';
import { markSpeechFailed, runSpeechTask } from './speech.ts';
import { executeApproval, markApprovalFailed } from './campaigns.ts';
import { graphClient, metaConfigFromEnv } from './meta.ts';

let ai: AiCall | null | undefined;
const workerAi = () => (ai === undefined ? (ai = anthropicCall() ?? ollamaCall()) : ai);
const workerMeta = () => { const cfg = metaConfigFromEnv(); return cfg && { cfg, graph: graphClient(cfg) }; };

// Postgres job queue: FOR UPDATE SKIP LOCKED lets several workers share it without Redis.
const MAX_ATTEMPTS = 3;
const handlers: Record<string, (db: Db, orgId: string, payload: any) => Promise<void>> = {
  'media.process': (db, orgId, p) => processMedia(db, orgId, p.mediaId),
  'video.render': (db, orgId, p) => renderVideo(db, orgId, p.renderId),
  'video.produce': (db, orgId, p) => produceVideos(db, orgId, p.productionId, workerAi()),
  'speech.run': (db, orgId, p) => runSpeechTask(db, orgId, p.taskId),
  'approval.execute': (db, orgId, p) => executeApproval(db, orgId, p.approvalId, workerMeta()),
};
const onFinalFailure: Record<string, (db: Db, orgId: string, payload: any, error: string) => Promise<void>> = {
  'media.process': (db, orgId, p) => markMediaFailed(db, orgId, p.mediaId, 'Processing failed. The file may be damaged; try "Process again" or re-export it.'),
  'video.render': (db, orgId, p, error) => markRenderFailed(db, orgId, p.renderId, error),
  'video.produce': (db, orgId, p, error) => markProductionFailed(db, orgId, p.productionId, error),
  'speech.run': (db, orgId, p, error) => markSpeechFailed(db, orgId, p.taskId, error),
  'approval.execute': (db, orgId, p, error) => markApprovalFailed(db, orgId, p.approvalId, error),
};

/** Claims and runs one due job. Returns false when the queue is empty. */
export async function runOnce(db: Db): Promise<boolean> {
  const { rows: [job] } = await db.query(`UPDATE jobs SET status = 'running', locked_at = now(), attempts = attempts + 1
    WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING id, org_id, kind, payload, attempts`);
  if (!job) return false;
  try {
    const handler = handlers[job.kind];
    if (!handler) throw new Error(`No handler for job kind ${job.kind}`);
    await handler(db, job.org_id, job.payload);
    await db.query(`UPDATE jobs SET status = 'done', error = NULL, finished_at = now() WHERE id = $1`, [job.id]);
  } catch (e) {
    const error = String((e as Error).message ?? e).slice(0, 2000);
    // Errors marked fatal (e.g. a deleted source file) are reported at once instead of retried.
    if (job.attempts < MAX_ATTEMPTS && !(e as { fatal?: boolean }).fatal) {
      await db.query(`UPDATE jobs SET status = 'queued', error = $2, run_after = now() + make_interval(secs => $3) WHERE id = $1`, [job.id, error, 30 * job.attempts]);
    } else {
      await db.query(`UPDATE jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [job.id, error]);
      await onFinalFailure[job.kind]?.(db, job.org_id, job.payload, error);
    }
  }
  return true;
}

/** A job whose worker died (crash, deploy) is picked up again after 30 minutes. */
export const requeueStale = (db: Db) =>
  db.query(`UPDATE jobs SET status = 'queued', run_after = now() WHERE status = 'running' AND locked_at < now() - interval '30 minutes'`);

export function startWorker(db: Db, { concurrency = Number(process.env.WORKER_CONCURRENCY ?? 1), idleMs = 2000, log = console.error } = {}) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try {
        await requeueStale(db);
        if (!(await runOnce(db))) await new Promise((r) => setTimeout(r, idleMs));
      } catch (e) {
        log('worker error', e);
        await new Promise((r) => setTimeout(r, idleMs * 5));
      }
    }
  };
  const loops = Array.from({ length: Math.max(1, concurrency) }, loop);
  return async () => { stopped = true; await Promise.all(loops); };
}
