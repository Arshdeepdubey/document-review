export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export type Status = 'queued' | 'extracting' | 'extracted' | 'failed' | 'superseded';

export interface DocRow {
  id: string; type: string; title: string; version_no: number; status: Status;
  error: string | null; pending: string; gaps: string; total: string;
}

export interface Value {
  id: string; field: string; field_type: string;
  value: string | null; evidence: string | null; gap_reason: string | null;
  review_status: 'pending' | 'approved' | 'corrected'; carried_over: boolean;
  review_action: string | null; corrected_value: string | null; review_note: string | null;
  previous_value: string | null; previous_evidence: string | null;
  previous_review_action: string | null; previous_corrected_value: string | null;
  previous_value_id: string | null;
}

export interface DocDetail {
  id: string; type: string; title: string;
  version: { id: string; versionNo: number; status: Status; error: string | null; parsedText: string | null } | null;
  versions: { version_no: number; status: Status }[];
  values: Value[];
}

export interface Progress {
  versionNo: number; status: Status; total: number;
  pending: number; gaps: number; approved: number; corrected: number; carriedOver: number;
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ? JSON.stringify(body.error) : res.statusText);
  return body as T;
}

export const api = {
  list: () => fetch(`${API}/documents`, { cache: 'no-store' }).then(json<DocRow[]>),
  get: (id: string, version?: number) =>
    fetch(`${API}/documents/${id}${version ? `?version=${version}` : ''}`, { cache: 'no-store' }).then(json<DocDetail>),
  progress: (id: string) => fetch(`${API}/documents/${id}/progress`, { cache: 'no-store' }).then(json<Progress>),
  upload: (form: FormData) => fetch(`${API}/documents`, { method: 'POST', body: form }).then(json),
  uploadVersion: (id: string, form: FormData) =>
    fetch(`${API}/documents/${id}/versions`, { method: 'POST', body: form }).then(json),
  retry: (id: string) => fetch(`${API}/documents/${id}/retry`, { method: 'POST' }).then(json),
  reprocess: (id: string) => fetch(`${API}/documents/${id}/reprocess`, { method: 'POST' }).then(json),
  review: (valueId: string, body: { action: 'approve' } | { action: 'correct'; correctedValue: string; note?: string }) =>
    fetch(`${API}/values/${valueId}/review`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then(json),
};

export const isBusy = (s?: Status) => s === 'queued' || s === 'extracting';
