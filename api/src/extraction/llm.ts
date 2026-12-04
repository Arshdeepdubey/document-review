import OpenAI from 'openai';
import { z } from 'zod';
import { config } from '../config.js';
import type { FieldSpec, LlmField } from '../types.js';

// OpenAI-compatible client: works with Groq, OpenRouter, Ollama, OpenAI... by changing LLM_BASE_URL.
export const llm = new OpenAI({ baseURL: config.llm.baseURL, apiKey: config.llm.apiKey || 'missing' });

export interface LlmResult {
  prompt: string;      // stored in extraction_runs for debugging
  rawResponse: string; // stored in extraction_runs for debugging
  fields: LlmField[];
}

const TYPE_FORMAT: Record<string, string> = {
  string: 'plain text, as written in the document',
  date: 'ISO date YYYY-MM-DD (e.g. "March 1, 2025" -> "2025-03-01")',
  money: 'number only, no currency symbol or commas (e.g. "$5,230.29" -> "5230.29")',
  number: 'digits only (e.g. "twenty-four (24) months" -> "24")',
  percent: 'number only, no % sign (e.g. "4.2%" -> "4.2")',
};

const SYSTEM_PROMPT = `You extract fields from a business document. Rules:
1. Use ONLY the document text. Never guess, infer or compute a value that is not written there.
2. For every field return "evidence": the shortest passage copied CHARACTER-FOR-CHARACTER from the
   document that contains the value (e.g. "Total Due: $5,230.29"). Do not paraphrase, fix typos,
   or change capitalisation. The evidence is checked by exact string match.
3. If a field is not stated in the document, return value=null, evidence=null and a short "reason".
4. Pick the value that matches the field exactly. Watch for near-misses: total vs subtotal,
   tenant vs landlord, current period vs prior period, actual figures vs forecasts,
   one-bedroom vs two-bedroom.
5. Return every requested field exactly once. "reason" is null when a value is found.`;

export function buildPrompt(docType: string, fields: FieldSpec[], text: string): string {
  const fieldLines = fields.map((f) => `- ${f.field} (${f.type}): ${TYPE_FORMAT[f.type]}`).join('\n');
  return `Document type: ${docType}\n\nFields to extract:\n${fieldLines}\n\nDocument text:\n"""\n${text}\n"""`;
}

/** Strict-mode JSON schema: every property required, nullable via type unions, no extra props. */
function responseSchema(fields: FieldSpec[]) {
  return {
    type: 'object',
    properties: {
      fields: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', enum: fields.map((f) => f.field) },
            value: { type: ['string', 'null'] },
            evidence: { type: ['string', 'null'] },
            reason: { type: ['string', 'null'] },
          },
          required: ['field', 'value', 'evidence', 'reason'],
          additionalProperties: false,
        },
      },
    },
    required: ['fields'],
    additionalProperties: false,
  };
}

// Never trust the model's shape, even in strict mode.
const LlmOutput = z.object({
  fields: z.array(
    z.object({
      field: z.string(),
      value: z.string().nullable(),
      evidence: z.string().nullable(),
      reason: z.string().nullable(),
    }),
  ),
});

export async function extractFieldsWithLlm(
  docType: string,
  fields: FieldSpec[],
  text: string,
): Promise<LlmResult> {
  const userPrompt = buildPrompt(docType, fields, text);
  const prompt = `[system]\n${SYSTEM_PROMPT}\n\n[user]\n${userPrompt}`;

  if (!config.llm.apiKey || !config.llm.model) {
    // Skeleton mode: lets the whole pipeline run before the LLM is wired up.
    const fake = fields.map((f) => ({ field: f.field, value: null, evidence: null, reason: 'LLM not configured (set LLM_API_KEY and LLM_MODEL)' }));
    return { prompt, rawResponse: JSON.stringify(fake), fields: fake };
  }

  const res = await llm.chat.completions.create({
    model: config.llm.model,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'extraction', strict: true, schema: responseSchema(fields) },
    },
  });
  const raw = res.choices[0]?.message?.content ?? '';

  let parsed: z.infer<typeof LlmOutput>;
  try {
    parsed = LlmOutput.parse(JSON.parse(raw));
  } catch (err) {
    // Thrown errors become status='failed'; include the start of the raw output so the
    // stored error (extraction_runs.error) is debuggable.
    throw new Error(`LLM returned unusable output (${err instanceof Error ? err.message.slice(0, 200) : err}). Raw: ${raw.slice(0, 500)}`);
  }
  return { prompt, rawResponse: raw, fields: parsed.fields };
}
