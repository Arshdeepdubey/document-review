import { Router } from 'express';
import { z } from 'zod';
import { withTx } from '../db/pool.js';

export const valuesRouter = Router();

const ReviewBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), note: z.string().optional() }),
  z.object({ action: z.literal('correct'), correctedValue: z.string().trim().min(1), note: z.string().optional() }),
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// POST /values/:id/review   body: { action: 'approve' } | { action: 'correct', correctedValue, note? }
//
// Correction model = annotation: the LLM's extracted value is never overwritten. A correction is
// a reviews row (corrected_value + note) beside it; extracted_values.review_status says which
// state the value is in. Every review is kept, so the history of decisions is queryable.
valuesRouter.post('/:id/review', async (req, res) => {
  const valueId = String(req.params.id);
  if (!UUID.test(valueId)) return res.status(404).json({ error: 'value not found' });
  const parsed = ReviewBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  const body = parsed.data;

  try {
    const updated = await withTx(async (c) => {
      // Lock the value so two reviewers (or a review racing carry-over) serialise.
      const found = await c.query(
        `SELECT ev.id, ev.value, dv.document_id, dv.version_no
           FROM extracted_values ev
           JOIN document_versions dv ON dv.id = ev.version_id
          WHERE ev.id = $1
          FOR UPDATE OF ev`,
        [valueId],
      );
      if (found.rowCount === 0) throw new HttpError(404, 'value not found');
      const v = found.rows[0];

      // Only the latest extracted version is reviewable; older versions are read-only history.
      const latest = await c.query(
        `SELECT MAX(version_no) AS n FROM document_versions WHERE document_id = $1 AND status = 'extracted'`,
        [v.document_id],
      );
      if (Number(latest.rows[0].n) !== v.version_no) {
        throw new HttpError(409, 'this version is read-only history; review the latest version');
      }
      if (body.action === 'approve' && v.value === null) {
        throw new HttpError(409, 'a gap has no value to approve; correct it with a value instead');
      }

      await c.query(
        `INSERT INTO reviews (value_id, action, corrected_value, note) VALUES ($1,$2,$3,$4)`,
        [valueId, body.action, body.action === 'correct' ? body.correctedValue : null, body.note ?? null],
      );
      // A fresh human decision replaces any review carried over from the previous version.
      const u = await c.query(
        `UPDATE extracted_values
            SET review_status = $2, carried_over = false
          WHERE id = $1
          RETURNING *`,
        [valueId, body.action === 'approve' ? 'approved' : 'corrected'],
      );
      return u.rows[0];
    });
    res.json(updated);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});
