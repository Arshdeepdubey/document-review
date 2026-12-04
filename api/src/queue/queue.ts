import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from '../config.js';

/** BullMQ (v6, ESM) wants ready-made ioredis clients. Workers need maxRetriesPerRequest: null. */
export const createRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });

export const QUEUE_NAME = 'extraction';
export const extractionQueue = new Queue(QUEUE_NAME, { connection: createRedis() });

/**
 * Ask a worker to extract one version.
 *
 * jobId = versionId => BullMQ ignores a second add() while the first job still exists
 * (de-dupes impatient users / double enqueues). Jobs are removed when done because the
 * *outcome* lives in Postgres (document_versions.status), not in Redis.
 *
 * Call this only AFTER the Postgres row is committed. If this call fails (Redis down),
 * the row stays 'queued' and the reconciler will enqueue it later — never lost.
 */
export async function enqueueExtraction(versionId: string) {
  await extractionQueue.add(
    'extract',
    { versionId },
    { jobId: versionId, removeOnComplete: true, removeOnFail: true },
  );
}
