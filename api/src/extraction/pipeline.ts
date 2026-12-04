import { pool, withTx } from '../db/pool.js';
import { expectedFields, type DocType } from '../types.js';
import { parsePdf } from './pdf.js';
import { extractFieldsWithLlm } from './llm.js';
import { validateEvidence } from './evidence.js';
import { carryOverReviews } from './carryover.js';
import { enqueueExtraction } from '../queue/queue.js';

/**
 * Queue-behind policy: versions of one document are extracted strictly in order. When a
 * version finishes (extracted OR failed), start the next queued version of that document.
 * If enqueueing fails here, the reconciler picks the version up from Postgres later.
 */
export async function startNextQueuedVersion(documentId: string): Promise<void> {
  const next = await pool.query(
    `SELECT id FROM document_versions
      WHERE document_id = $1 AND status = 'queued'
      ORDER BY version_no LIMIT 1`,
    [documentId],
  );
  if (next.rows[0]) {
    await enqueueExtraction(next.rows[0].id).catch((e) => console.warn('enqueue next failed', e.message));
  }
}

/**
 * Extract one document version. Safe to call any number of times for the same version
 * (retry, crash recovery, duplicate job after a Redis flush): it never creates duplicate
 * values or duplicate carried-over reviews.
 * Never throws: any error becomes status='failed' + error text (failure is a state).
 */
export async function runExtraction(versionId: string): Promise<void> {
  // 1. Claim. Only versions that still need work move to 'extracting'.
  //    'extracting' is allowed too, so a run interrupted by a crash can be resumed.
  //    An earlier version of the same document that is still queued/extracting blocks the
  //    claim (queue-behind); this version is started when that one finishes.
  const claimed = await pool.query(
    `UPDATE document_versions v
        SET status = 'extracting', attempts = attempts + 1, error = NULL, updated_at = now()
       FROM documents d
      WHERE v.id = $1 AND d.id = v.document_id AND v.status IN ('queued','extracting')
        AND NOT EXISTS (
          SELECT 1 FROM document_versions e
           WHERE e.document_id = v.document_id AND e.version_no < v.version_no
             AND e.status IN ('queued','extracting'))
      RETURNING v.id, v.document_id, v.version_no, v.file_path, v.parsed_text, d.type`,
    [versionId],
  );
  if (claimed.rowCount === 0) return; // done already, or waiting behind an earlier version -> no-op
  const v = claimed.rows[0];
  const fields = expectedFields[v.type as DocType];

  try {
    // 2. Parse once and store, so version N is always validated against version N's text.
    let text: string = v.parsed_text;
    if (!text) {
      text = await parsePdf(v.file_path);
      await pool.query(`UPDATE document_versions SET parsed_text = $2 WHERE id = $1`, [versionId, text]);
    }

    // 3. LLM. Log prompt + raw response even if later steps fail.
    const llmResult = await extractFieldsWithLlm(v.type, fields, text);
    await pool.query(
      `INSERT INTO extraction_runs (version_id, model, prompt, raw_response) VALUES ($1,$2,$3,$4)`,
      [versionId, process.env.LLM_MODEL ?? null, llmResult.prompt, llmResult.rawResponse],
    );

    // 4. Hallucination defence.
    const validated = validateEvidence(fields, llmResult.fields, text);

    // 5. Save everything atomically.
    await withTx(async (c) => {
      // Two runs of the same version can overlap (e.g. a job re-created after a Redis flush
      // while the first worker is still busy). Lock the row; only the first to get here writes.
      const cur = await c.query(`SELECT status FROM document_versions WHERE id = $1 FOR UPDATE`, [versionId]);
      if (cur.rows[0]?.status !== 'extracting') return;
      for (const f of validated) {
        await c.query(
          `INSERT INTO extracted_values (version_id, field, field_type, value, evidence, gap_reason)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (version_id, field) DO NOTHING`, // idempotent: second run can't duplicate
          [versionId, f.field, f.fieldType, f.value, f.evidence, f.gapReason],
        );
      }
      const prev = await c.query(
        `SELECT id FROM document_versions
          WHERE document_id = $1 AND version_no < $2 AND status = 'extracted'
          ORDER BY version_no DESC LIMIT 1`,
        [v.document_id, v.version_no],
      );
      await carryOverReviews(c, versionId, prev.rows[0]?.id ?? null);
      await c.query(
        `UPDATE document_versions SET status = 'extracted', updated_at = now() WHERE id = $1`,
        [versionId],
      );
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Guarded: a failing duplicate run must not overwrite a version another run already extracted.
    await pool.query(
      `UPDATE document_versions SET status = 'failed', error = $2, updated_at = now()
        WHERE id = $1 AND status = 'extracting'`,
      [versionId, message],
    );
    await pool.query(`INSERT INTO extraction_runs (version_id, error) VALUES ($1,$2)`, [versionId, message]);
  }

  await startNextQueuedVersion(v.document_id);
}
