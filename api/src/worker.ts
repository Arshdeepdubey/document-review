import { Worker } from 'bullmq';
import { QUEUE_NAME, createRedis } from './queue/queue.js';
import { runExtraction } from './extraction/pipeline.js';
import { startReconciler } from './reconciler.js';

// Separate process from the API, so a slow LLM never blocks HTTP requests.
const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    console.log('extracting', job.data.versionId);
    await runExtraction(job.data.versionId); // never throws; outcome is written to Postgres
  },
  { connection: createRedis(), concurrency: 2 },
);

worker.on('error', (err) => console.error('worker error', err));
startReconciler();
console.log('worker running');
