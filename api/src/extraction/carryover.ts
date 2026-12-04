import type pg from 'pg';

export async function carryOverReviews(
  client: pg.PoolClient,
  newVersionId: string,
  previousVersionId: string | null,
): Promise<void> {
  if (!previousVersionId) return;

  // Lock the previous version's values: a review racing with this transaction either commits
  // first (and is carried over) or waits and then sees it is now reviewing read-only history.
  await client.query(`SELECT id FROM extracted_values WHERE version_id = $1 FOR SHARE`, [previousVersionId]);

  // 1. Link every field to its predecessor.
  await client.query(
    `UPDATE extracted_values n
        SET previous_value_id = o.id
       FROM extracted_values o
      WHERE n.version_id = $1 AND o.version_id = $2 AND o.field = n.field`,
    [newVersionId, previousVersionId],
  );

  // 2. Copy the latest review of each unchanged, reviewed predecessor.
  await client.query(
    `INSERT INTO reviews (value_id, action, corrected_value, note, carried_from_id)
     SELECT n.id, r.action, r.corrected_value, r.note, r.id
       FROM extracted_values n
       JOIN extracted_values o ON o.id = n.previous_value_id
       JOIN LATERAL (SELECT * FROM reviews WHERE value_id = o.id ORDER BY created_at DESC LIMIT 1) r ON true
      WHERE n.version_id = $1
        AND o.review_status <> 'pending'
        AND n.evidence IS NOT DISTINCT FROM o.evidence
        AND n.value    IS NOT DISTINCT FROM o.value`,
    [newVersionId],
  );

  // 3. Mark those values as carried over with the predecessor's status.
  await client.query(
    `UPDATE extracted_values n
        SET review_status = o.review_status, carried_over = true
       FROM extracted_values o
      WHERE n.version_id = $1 AND o.id = n.previous_value_id
        AND o.review_status <> 'pending'
        AND n.evidence IS NOT DISTINCT FROM o.evidence
        AND n.value    IS NOT DISTINCT FROM o.value`,
    [newVersionId],
  );
}
