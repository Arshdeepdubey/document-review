import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export type DocType = 'invoice' | 'lease' | 'market_report';
export type FieldType = 'string' | 'date' | 'money' | 'number' | 'percent';
export interface FieldSpec { field: string; type: FieldType }
export type VersionStatus = 'queued' | 'extracting' | 'extracted' | 'failed' | 'superseded';

/** What the LLM returns per field (before validation). */
export interface LlmField {
  field: string;
  value: string | null;
  evidence: string | null; // must be a verbatim substring of the parsed text
  reason?: string | null;  // why it's missing, when value is null
}

/** What we store per field (after validation). */
export interface ValidatedField {
  field: string;
  fieldType: FieldType;
  value: string | null;      // null => gap
  evidence: string | null;
  gapReason: string | null;
}

export const expectedFields: Record<DocType, FieldSpec[]> = JSON.parse(
  fs.readFileSync(path.join(config.fixturesDir, 'expected-fields.json'), 'utf8'),
);

export const isDocType = (t: unknown): t is DocType =>
  typeof t === 'string' && t in expectedFields;
