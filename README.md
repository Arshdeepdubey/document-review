# Document Review — PDF → LLM extraction → human review → re-extraction

```
web/       Next.js review UI            (http://localhost:3000)
api/       Express API + BullMQ worker  (http://localhost:4000)
fixtures/  sample PDFs + documents.json + expected-fields.json
```

## Run it locally (no Docker)

Prerequisites: Node 20+, PostgreSQL 14+, Redis 6+ running locally.

- macOS: `brew install postgresql@16 redis && brew services start postgresql@16 && brew services start redis`
- Ubuntu/WSL: `sudo apt install postgresql redis-server && sudo service postgresql start && sudo service redis-server start`

```bash
# 1. database (once)
psql -U postgres -c "CREATE USER app PASSWORD 'app' SUPERUSER;" -c "CREATE DATABASE docreview OWNER app;"

# 2. api
cd api
cp .env.example .env          # set LLM_API_KEY and LLM_MODEL (see "LLM" below)
npm install
npm run migrate               # creates tables
npm run dev                   # terminal 1: API on :4000
npm run worker                # terminal 2: BullMQ worker + reconciler
npm run seed                  # once: seeds version 1 of each fixture

# 3. web
cd ../web
npm install
npm run dev                   # terminal 3: UI on :3000
```

Re-extraction: open the invoice and use **Upload new version** with
`fixtures/documents/invoice-001.v2.pdf`, or

```bash
curl -F file=@fixtures/documents/invoice-001.v2.pdf localhost:4000/documents/doc-invoice-001/versions
```

### LLM

Any OpenAI-compatible provider with structured output. Default is Groq (free key at
console.groq.com) with `openai/gpt-oss-120b`, which supports strict `json_schema` output:

```
LLM_BASE_URL=https://api.groq.com/openai/v1
LLM_API_KEY=<key>
LLM_MODEL=openai/gpt-oss-120b
```

Without a key the pipeline still runs end to end and every field becomes a gap
("LLM not configured").

## API

| Method | Path | Notes |
|---|---|---|
| POST | `/documents` | multipart `file`, `type`, optional `title`/`id`. Returns 202 immediately. |
| POST | `/documents/:id/versions` | multipart `file`. Client sends a revised document. |
| POST | `/documents/:id/reprocess` | Reviewer sends the same file back for extraction (as a new version). |
| POST | `/documents/:id/retry` | Re-queue a `failed` current version. |
| GET | `/documents` | List: status, current version, review counts. |
| GET | `/documents/:id[?version=N]` | Version, status, values (+ previous version's value/review), history. |
| GET | `/documents/:id/progress` | `pending / gaps / approved / corrected / carriedOver / total` |
| POST | `/values/:id/review` | `{action:'approve'}` or `{action:'correct', correctedValue, note?}` |

## Code map (api/src)

| File | Role |
|---|---|
| `db/schema.sql` | Tables + constraints: the system of record |
| `routes/documents.ts` | Upload, new version, reprocess, retry, list, detail, progress |
| `routes/values.ts` | Approve / correct |
| `queue/queue.ts` | BullMQ queue, `jobId = versionId` |
| `worker.ts` | Runs jobs, starts the reconciler |
| `extraction/pipeline.ts` | claim → parse → LLM → validate → save + carry-over (one transaction) |
| `extraction/pdf.ts` | PDF → text (unpdf) |
| `extraction/llm.ts` | Prompt + strict JSON-schema call + zod validation |
| `extraction/evidence.ts` | Verbatim evidence check → value or gap |
| `extraction/carryover.ts` | Copy reviews when evidence is unchanged |
| `reconciler.ts` | Rebuilds missing Redis jobs from Postgres |

## Design decisions

### Postgres vs Redis: where the line is
**Postgres holds everything a user can see**: documents, versions and their status, each
version's parsed text, extracted values, reviews, and every extraction run (prompt, raw LLM
response, error). **Redis/BullMQ holds only "work on version X" signals**, which can always be
rebuilt from `document_versions.status`.

How they stay consistent when one fails:
- **Write Postgres first, then enqueue.** Upload commits the version as `queued`, then adds the
  job. If Redis is down the upload still succeeds; the row just waits.
- **The reconciler** (worker start-up + every 15s) finds every `queued`/`extracting` version
  with no job in Redis and enqueues it again. This covers a failed enqueue, `FLUSHALL`, and a
  worker crash. A job whose worker died while Redis is intact is re-delivered by BullMQ's
  stalled-job check.
- **Job outcomes are never read from Redis.** Jobs are removed on completion; status, errors
  and results live in Postgres. After `FLUSHALL` + restart nothing visible is lost, and a
  version that was mid-extraction is re-run to completion (or ends `failed` with Retry).
- Postgres is never "backed up" by Redis: if Postgres is down, the API returns errors rather
  than accepting work it cannot record.

### Idempotency: the same version extracted twice
A second run can happen through a retry, crash recovery, a duplicate job after a Redis flush,
or an impatient user. None of them can duplicate anything:
- `jobId = versionId`, so BullMQ ignores a second add while the first job exists.
- The worker **claims** a version with a conditional `UPDATE … WHERE status IN ('queued','extracting')`.
- `UNIQUE (version_id, field)` + `ON CONFLICT DO NOTHING` on values.
- The final transaction locks the version row and only writes if it is still `extracting`.
  Values, carried-over reviews and `status='extracted'` commit together, so an overlapping
  second run becomes a no-op. A failing duplicate cannot overwrite `extracted` with `failed`.

Tested: `FLUSHALL` while a worker was mid-extraction made the LLM run twice, and the result
was still exactly 5 values and no duplicated reviews.

### Failure is a state
Any parse or LLM error (HTTP error, non-JSON or wrongly shaped output) is caught and becomes
`status='failed'` with the error text, plus a row in `extraction_runs`. The UI shows it with
a **Retry** button (`POST /documents/:id/retry`). The worker never throws.

### Evidence validation (hallucination defence)
The model must return, for every field, a value plus an `evidence` quote copied from the
text. The schema is strict JSON with field names restricted to the expected list, and the
reply is also validated with zod. A value is kept only if all of these hold:
1. The quote occurs in **this version's stored parsed text**. Comparison ignores whitespace
   only (PDF text breaks lines mid-sentence, e.g. "twenty-four (24)⏎months"); characters,
   case and punctuation must match exactly.
2. The value converts to its type: dates become `YYYY-MM-DD`, money/number/percent become plain numbers.
3. For numeric fields, the number appears inside the quote. This stops a correct-looking
   quote such as "Subtotal: $4,815.00" from being used as evidence for a total of 5230.29.

Anything else becomes a **gap** (`value: null`) with a reason, e.g. "Evidence quote not
found verbatim in the document text", "Not stated in document", "Model did not return this
field". Gaps are never guesses. Parsed text is stored per version, so version N is always
validated, and reviewed, against version N's text, even after N+1 exists.

### Corrections: an annotation, not a replacement
A correction is a `reviews` row (`corrected_value`, optional `note`) next to the extracted
value. `extracted_values.value` always keeps what the LLM extracted, and
`review_status` (`pending | approved | corrected`) says where it stands. Reasons: the
original extraction stays auditable, every review decision is kept as history, and
carry-over can compare *extracted* evidence between versions without being confused by human
edits. A gap has nothing to approve, but a reviewer can **fill it in** with a correction.
Only the latest extracted version is reviewable; older versions are read-only history (409).

### What "unchanged evidence" means (carry-over)
A field is unchanged between consecutive versions when its **evidence quote and its
normalised value are identical**. A gap in both versions also counts as unchanged.
Positions, offsets and line numbers are never compared, so a document whose text shifts
(new lines, extra paragraphs, a "REVISED" header) still matches as long as the passage
supporting the value reads the same. The quote itself was already verified against the new
version's own text.

- Unchanged and reviewed: the latest review is copied (`carried_from_id` points at the
  original), the status is copied, and the value is marked **carried over**.
- Changed: the value goes back to **pending**, linked via `previous_value_id`; the UI shows
  "Changed. Previously: X (approved) — was «old quote»".
- The previous version is the latest earlier version with status `extracted`.

With the fixtures: after uploading `invoice-001.v2.pdf`, `invoice_number`, `issue_date` and
`vendor_name` carry over and exactly `due_date` (2025-10-14 → 2025-11-13) and
`total_amount` (5230.29 → 6126.45) need re-review.

### New version while the previous one is still extracting: queue behind it
The new version is stored immediately as `queued` (so it is never lost and the UI shows
it), but it is only started when no earlier version of the same document is `queued` or
`extracting`. The claim in the worker enforces the same rule. When a version finishes
(extracted **or** failed), the worker starts the next queued version, and the reconciler does
the same if that hand-off is lost. Why queue rather than reject or supersede:
- Nothing the client sends is refused or thrown away.
- Versions are extracted in upload order, so every carry-over compares a version with the one
  just before it. Superseding would leave a gap in that chain; rejecting pushes retry logic
  onto the client.

### Reprocessing the same document (the diagram's "send back to reprocess")
**Reprocess** creates a new version from the same file instead of overwriting the old one,
so the earlier version and its reviews stay queryable. The text is identical, so the evidence
is identical, and every reviewed value carries over automatically; only values the LLM now
reads differently come back as pending.

### UI updates: polling
The UI polls every 2s **only while something is `queued` or `extracting`**, then stops.
Extraction takes seconds, there are few documents, and the truth is in Postgres, so
WebSockets or SSE would add infrastructure without a visible benefit. Values that need
attention are sorted to the top, and a summary line plus progress counts tell the reviewer
what is left at a glance.
