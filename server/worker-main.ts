// Separate worker process (npm run worker), for when FFmpeg jobs should not share CPU with the API.
import { createPool, migrate } from './db.ts';
import { startWorker } from './worker.ts';

const db = createPool(process.env.DATABASE_URL ?? '');
await migrate(db);
const stop = startWorker(db);
console.log('Worker started');
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stop(); await db.end(); process.exit(0); });
