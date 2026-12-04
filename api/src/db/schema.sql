-- Postgres is the system of record. Everything a user can see lives here.
-- Redis/BullMQ only holds "please work on version X" signals, which can always be
-- rebuilt from document_versions.status (see src/reconciler.ts).

CREATE TABLE IF NOT EXISTS documents (
  id                 TEXT PRIMARY KEY,               -- e.g. doc-invoice-001
  type               TEXT NOT NULL,                  -- invoice | lease | market_report
  title              TEXT NOT NULL,
  current_version_id UUID,                           -- newest uploaded version
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS document_versions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  TEXT NOT NULL REFERENCES documents(id),
  version_no   INT  NOT NULL,
  file_path    TEXT NOT NULL,
  file_sha256  TEXT NOT NULL,
  parsed_text  TEXT,                                 -- stored so evidence for version N always checks against version N
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','extracting','extracted','failed','superseded')),
  error        TEXT,                                 -- failure is a state: reason shown in UI
  attempts     INT  NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);

-- One row per extraction attempt: prompt + raw LLM response, for debugging.
CREATE TABLE IF NOT EXISTS extraction_runs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id   UUID NOT NULL REFERENCES document_versions(id),
  model        TEXT,
  prompt       TEXT,
  raw_response TEXT,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (version, field). The UNIQUE constraint is what makes a second
-- extraction of the same version unable to create duplicates.
CREATE TABLE IF NOT EXISTS extracted_values (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id        UUID NOT NULL REFERENCES document_versions(id),
  field             TEXT NOT NULL,
  field_type        TEXT NOT NULL,                   -- string | date | money | number | percent
  value             TEXT,                            -- NULL => gap
  evidence          TEXT,                            -- verbatim quote from parsed_text (NULL for gaps)
  gap_reason        TEXT,                            -- why value is NULL
  review_status     TEXT NOT NULL DEFAULT 'pending'
                    CHECK (review_status IN ('pending','approved','corrected')),
  carried_over      BOOLEAN NOT NULL DEFAULT false,  -- review copied from previous version
  previous_value_id UUID REFERENCES extracted_values(id), -- same field in the previous version
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (version_id, field)
);

-- Correction model: a correction lives BESIDE the extracted value (annotation),
-- so the LLM's original output is never overwritten.
CREATE TABLE IF NOT EXISTS reviews (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  value_id         UUID NOT NULL REFERENCES extracted_values(id),
  action           TEXT NOT NULL CHECK (action IN ('approve','correct')),
  corrected_value  TEXT,
  note             TEXT,
  carried_from_id  UUID REFERENCES reviews(id),      -- set when copied from previous version
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_versions_status ON document_versions(status);
CREATE INDEX IF NOT EXISTS idx_values_version  ON extracted_values(version_id);
CREATE INDEX IF NOT EXISTS idx_reviews_value   ON reviews(value_id);
