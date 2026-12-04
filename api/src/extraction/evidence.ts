import type { FieldSpec, FieldType, LlmField, ValidatedField } from '../types.js';

export function normalizeText(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/** Coerce the LLM's value into the canonical form for its type, or null if impossible. */
export function normalizeValue(type: FieldType, raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  switch (type) {
    case 'money':
    case 'number':
    case 'percent': {
      const n = v.replace(/[$,%\s]/g, '');
      return /^-?\d+(\.\d+)?$/.test(n) ? n : null;
    }
    case 'date': {
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return null;
      // Use local date parts: toISOString() could shift the day in non-UTC timezones.
      const p = (x: number) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }
    default:
      return v;
  }
}

/** For numeric fields, the number must actually appear in the quote (stops "Subtotal: $4,815.00"
 *  being used as evidence for a total of 5230.29). */
function numberAppearsIn(value: string, evidence: string): boolean {
  const target = Number(value);
  const numbers = evidence.replace(/,/g, '').match(/-?\d+(\.\d+)?/g) ?? [];
  return numbers.some((n) => Number(n) === target);
}

const gap = (f: FieldSpec, reason: string): ValidatedField => ({
  field: f.field, fieldType: f.type, value: null, evidence: null, gapReason: reason,
});

/**
 * Hallucination defence. `text` must be the parsed text of THIS version.
 * A value survives only if its evidence occurs verbatim (modulo whitespace) in the text;
 * anything else becomes a gap with a reason. Never a guess.
 */
export function validateEvidence(
  fields: FieldSpec[],
  llmFields: LlmField[],
  text: string,
): ValidatedField[] {
  const haystack = normalizeText(text);

  return fields.map((f) => {
    const got = llmFields.find((x) => x.field === f.field); // first answer wins; extras ignored
    if (!got) return gap(f, 'Model did not return this field');
    if (got.value === null || got.value.trim() === '') {
      return gap(f, got.reason?.trim() || 'Not found in the document');
    }
    if (!got.evidence || !got.evidence.trim()) return gap(f, 'Model gave a value but no evidence quote');

    const evidence = normalizeText(got.evidence);
    if (!haystack.includes(evidence)) {
      return gap(f, `Evidence quote not found verbatim in the document text ("${evidence.slice(0, 80)}")`);
    }

    const value = normalizeValue(f.type, got.value);
    if (value === null) return gap(f, `Value "${got.value}" is not a valid ${f.type}`);
    if ((f.type === 'money' || f.type === 'number' || f.type === 'percent') && !numberAppearsIn(value, evidence)) {
      return gap(f, `Evidence quote does not contain the value ${value}`);
    }

    return { field: f.field, fieldType: f.type, value, evidence, gapReason: null };
  });
}
