import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

/** Save uploaded bytes to disk. Files are not in Redis, so FLUSHALL can't touch them. */
export async function saveVersionFile(documentId: string, versionNo: number, bytes: Buffer) {
  const dir = path.join(config.storageDir, documentId);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `v${versionNo}.pdf`);
  await fs.writeFile(filePath, bytes);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { filePath, sha256 };
}
