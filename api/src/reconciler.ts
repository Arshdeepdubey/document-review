import { pool } from './db/pool.js';
import { enqueueExtraction, extractionQueue } from './queue/queue.js';

export async function reconcile(): Promise<number> {
  const rows = await pool.query(
    `SELECT v.id FROM document_versions v
      WHERE v.status IN ('queued','extracting')
        AND NOT EXISTS (
          SELECT 1 FROM document_versions e
           WHERE e.document_id = v.document_id AND e.version_no < v.version_no
             AND e.status IN ('queued','extracting'))`,
  );
  let requeued = 0;
  for (const { id } of rows.rows) {
    const job = await extractionQueue.getJob(id);
    if (!job) {
      await enqueueExtraction(id);
      requeued++;
    }
  }
  if (requeued) console.log(`reconciler: re-enqueued ${requeued} version(s) from Postgres`);
  return requeued;
}

export function startReconciler(intervalMs = 15_000) {
  const tick = () => reconcile().catch((e) => console.error('reconcile failed', e.message));
  tick();
  return setInterval(tick, intervalMs);
}
