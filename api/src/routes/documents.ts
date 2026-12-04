import fs from 'node:fs/promises';
import { Router } from 'express';
import multer from 'multer';
import { pool, withTx } from '../db/pool.js';
import { saveVersionFile } from '../storage.js';
import { enqueueExtraction } from '../queue/queue.js';
import { isDocType } from '../types.js';

export const documentsRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

/** Enqueue after commit. If Redis is down we still return success: the row is 'queued'
 *  in Postgres and the reconciler will pick it up. */
async function tryEnqueue(versionId: string) {
  try {
    await enqueueExtraction(versionId);
  } catch (err) {
    console.warn('enqueue failed; reconciler will retry', versionId, err);
  }
}

// POST /documents  (multipart: file, type, [title], [id])
// Responds immediately — never waits for the LLM.
documentsRouter.post('/', upload.single('file'), async (req, res) => {
  const { type, title, id } = req.body ?? {};
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  if (!isDocType(type)) return res.status(400).json({ error: 'type must be invoice | lease | market_report' });

  const documentId: string = id || `doc-${type}-${Date.now()}`;
  const { filePath, sha256 } = await saveVersionFile(documentId, 1, req.file.buffer);

  const versionId = await withTx(async (c) => {
    await c.query(`INSERT INTO documents (id, type, title) VALUES ($1,$2,$3)`, [
      documentId, type, title || req.file!.originalname,
    ]);
    const v = await c.query(
      `INSERT INTO document_versions (document_id, version_no, file_path, file_sha256)
       VALUES ($1, 1, $2, $3) RETURNING id`,
      [documentId, filePath, sha256],
    );
    await c.query(`UPDATE documents SET current_version_id = $2 WHERE id = $1`, [documentId, v.rows[0].id]);
    return v.rows[0].id as string;
  });

  await tryEnqueue(versionId);
  res.status(202).json({ id: documentId, versionId, status: 'queued' });
});

async function addVersion(documentId: string, bytes: Buffer) {
  return withTx(async (c) => {
    // Lock the document so concurrent uploads get distinct, ordered version numbers.
    const doc = await c.query(`SELECT id FROM documents WHERE id = $1 FOR UPDATE`, [documentId]);
    if (doc.rowCount === 0) return null;
    const next = await c.query(
      `SELECT COALESCE(MAX(version_no), 0) + 1 AS n,
              COUNT(*) FILTER (WHERE status IN ('queued','extracting'))::int AS busy
         FROM document_versions WHERE document_id = $1`,
      [documentId],
    );
    const versionNo: number = next.rows[0].n;
    const waitingBehind: boolean = next.rows[0].busy > 0;
    const { filePath, sha256 } = await saveVersionFile(documentId, versionNo, bytes);
    const v = await c.query(
      `INSERT INTO document_versions (document_id, version_no, file_path, file_sha256)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [documentId, versionNo, filePath, sha256],
    );
    await c.query(`UPDATE documents SET current_version_id = $2 WHERE id = $1`, [documentId, v.rows[0].id]);
    return { versionId: v.rows[0].id as string, versionNo, waitingBehind };
  });
}

// POST /documents/:id/versions  (multipart: file) — client sends a revised document.
documentsRouter.post('/:id/versions', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  const documentId = String(req.params.id);
  const result = await addVersion(documentId, req.file.buffer);
  if (!result) return res.status(404).json({ error: 'document not found' });
  if (!result.waitingBehind) await tryEnqueue(result.versionId);
  res.status(202).json({ id: documentId, ...result, status: 'queued' });
});

// POST /documents/:id/reprocess — reviewer sends the SAME document back for extraction.
// It becomes a new version with the same file, so the old version and its reviews are kept
// (never discarded). Identical text => identical evidence => every review carries over.
documentsRouter.post('/:id/reprocess', async (req, res) => {
  const documentId = String(req.params.id);
  const cur = await pool.query(
    `SELECT v.file_path FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = $1`,
    [documentId],
  );
  if (cur.rowCount === 0) return res.status(404).json({ error: 'document not found' });
  const bytes = await fs.readFile(cur.rows[0].file_path);
  const result = await addVersion(documentId, bytes);
  if (!result) return res.status(404).json({ error: 'document not found' });
  if (!result.waitingBehind) await tryEnqueue(result.versionId);
  res.status(202).json({ id: documentId, ...result, status: 'queued' });
});

// POST /documents/:id/retry — re-queue the current version if it failed.
documentsRouter.post('/:id/retry', async (req, res) => {
  const r = await pool.query(
    `UPDATE document_versions v SET status = 'queued', error = NULL, updated_at = now()
       FROM documents d
      WHERE d.id = $1 AND v.id = d.current_version_id AND v.status = 'failed'
      RETURNING v.id`,
    [req.params.id],
  );
  if (r.rowCount === 0) return res.status(409).json({ error: 'nothing to retry' });
  await tryEnqueue(r.rows[0].id);
  res.status(202).json({ status: 'queued' });
});

// GET /documents — list for the UI: status, current version, progress counts.
documentsRouter.get('/', async (_req, res) => {
  const r = await pool.query(
    `SELECT d.id, d.type, d.title, v.version_no, v.status, v.error, v.updated_at,
            COUNT(ev.id) FILTER (WHERE ev.review_status = 'pending' AND ev.value IS NOT NULL) AS pending,
            COUNT(ev.id) FILTER (WHERE ev.value IS NULL) AS gaps,
            COUNT(ev.id) AS total
       FROM documents d
       JOIN document_versions v ON v.id = d.current_version_id
       LEFT JOIN extracted_values ev ON ev.version_id = v.id
      GROUP BY d.id, v.id
      ORDER BY d.created_at`,
  );
  res.json(r.rows);
});

// GET /documents/:id — current version, status, values (once ready), version history.
documentsRouter.get('/:id', async (req, res) => {
  const doc = await pool.query(`SELECT * FROM documents WHERE id = $1`, [req.params.id]);
  if (doc.rowCount === 0) return res.status(404).json({ error: 'not found' });

  // ?version=N lets you look at older versions (nothing is ever deleted).
  const versionNo = req.query.version ? Number(req.query.version) : null;
  const ver = await pool.query(
    versionNo
      ? `SELECT * FROM document_versions WHERE document_id = $1 AND version_no = $2`
      : `SELECT v.* FROM document_versions v JOIN documents d ON d.current_version_id = v.id WHERE d.id = $1`,
    versionNo ? [req.params.id, versionNo] : [req.params.id],
  );
  const version = ver.rows[0];
  const versions = await pool.query(
    `SELECT version_no, status, created_at FROM document_versions WHERE document_id = $1 ORDER BY version_no`,
    [req.params.id],
  );

  // Each value + its latest review + the previous version's value and review (for "what changed").
  const values = version?.status === 'extracted'
    ? (await pool.query(
        `SELECT ev.*,
                r.action AS review_action, r.corrected_value, r.note AS review_note,
                pv.value AS previous_value, pv.evidence AS previous_evidence,
                pr.action AS previous_review_action, pr.corrected_value AS previous_corrected_value
           FROM extracted_values ev
           LEFT JOIN LATERAL (SELECT * FROM reviews WHERE value_id = ev.id ORDER BY created_at DESC LIMIT 1) r ON true
           LEFT JOIN extracted_values pv ON pv.id = ev.previous_value_id
           LEFT JOIN LATERAL (SELECT * FROM reviews WHERE value_id = pv.id ORDER BY created_at DESC LIMIT 1) pr ON true
          WHERE ev.version_id = $1
          ORDER BY ev.created_at, ev.field`,
        [version.id],
      )).rows
    : [];

  res.json({
    ...doc.rows[0],
    version: version && {
      id: version.id, versionNo: version.version_no, status: version.status,
      error: version.error, parsedText: version.parsed_text,
    },
    versions: versions.rows,
    values,
  });
});

// GET /documents/:id/progress — pending / approved / corrected / carried-over counts.
// Buckets are mutually exclusive and add up to `total`:
//   pending     = has a value, not reviewed yet
//   gaps        = no value, not resolved yet (a reviewer can resolve a gap by correcting it)
//   approved / corrected = reviewed by a human on THIS version
//   carriedOver = review copied from the previous version because its evidence didn't change
documentsRouter.get('/:id/progress', async (req, res) => {
  const ver = await pool.query(
    `SELECT v.id, v.version_no, v.status
       FROM documents d JOIN document_versions v ON v.id = d.current_version_id
      WHERE d.id = $1`,
    [req.params.id],
  );
  if (ver.rowCount === 0) return res.status(404).json({ error: 'not found' });
  const v = ver.rows[0];

  const r = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE review_status = 'pending' AND value IS NOT NULL)::int AS pending,
       COUNT(*) FILTER (WHERE review_status = 'pending' AND value IS NULL)::int     AS gaps,
       COUNT(*) FILTER (WHERE review_status = 'approved'  AND NOT carried_over)::int AS approved,
       COUNT(*) FILTER (WHERE review_status = 'corrected' AND NOT carried_over)::int AS corrected,
       COUNT(*) FILTER (WHERE carried_over)::int                                    AS "carriedOver",
       COUNT(*)::int                                                                AS total
     FROM extracted_values WHERE version_id = $1`,
    [v.id],
  );
  res.json({ versionNo: v.version_no, status: v.status, ...r.rows[0] });
});
