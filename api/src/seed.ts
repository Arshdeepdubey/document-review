import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { pool, withTx } from './db/pool.js';
import { saveVersionFile } from './storage.js';
import { enqueueExtraction, extractionQueue } from './queue/queue.js';

// Seeds ONLY version 1 of each fixture. Invoice v2 is uploaded later through the UI/API.
const manifest = JSON.parse(fs.readFileSync(path.join(config.fixturesDir, 'documents.json'), 'utf8'));

for (const doc of manifest) {
  const v1 = doc.versions.find((v: { version: number }) => v.version === 1);
  const bytes = fs.readFileSync(path.join(config.fixturesDir, v1.file));
  const { filePath, sha256 } = await saveVersionFile(doc.id, 1, bytes);

  const versionId = await withTx(async (c) => {
    const exists = await c.query(`SELECT 1 FROM documents WHERE id = $1`, [doc.id]);
    if (exists.rowCount) return null; // re-running seed is a no-op
    await c.query(`INSERT INTO documents (id, type, title) VALUES ($1,$2,$3)`, [doc.id, doc.type, doc.title]);
    const v = await c.query(
      `INSERT INTO document_versions (document_id, version_no, file_path, file_sha256)
       VALUES ($1, 1, $2, $3) RETURNING id`,
      [doc.id, filePath, sha256],
    );
    await c.query(`UPDATE documents SET current_version_id = $2 WHERE id = $1`, [doc.id, v.rows[0].id]);
    return v.rows[0].id as string;
  });

  if (versionId) {
    // Postgres row is committed; if Redis is unavailable the reconciler enqueues it later.
    await enqueueExtraction(versionId).catch((e) => console.warn('enqueue failed', e.message));
    console.log('seeded', doc.id);
  } else {
    console.log('skip (exists)', doc.id);
  }
}

await extractionQueue.close();
await pool.end();
process.exit(0); // the ioredis client we passed to BullMQ keeps the event loop alive
