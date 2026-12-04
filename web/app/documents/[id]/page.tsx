'use client';
import { useCallback, useState } from 'react';
import { useParams } from 'next/navigation';
import { api, isBusy, type DocDetail, type Progress, type Value } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';

// Sort so whatever needs attention is at the top: pending -> unresolved gaps -> done.
const rank = (v: Value) => (v.review_status !== 'pending' ? 2 : v.value === null ? 1 : 0);

export default function DocumentDetail() {
  const { id } = useParams<{ id: string }>();
  const [version, setVersion] = useState<number | undefined>();
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [d, progress] = await Promise.all([api.get(id, version), api.progress(id)]);
    return { ...d, progress };
  }, [id, version]);
  const { data: doc, error, refresh } = usePolling<DocDetail & { progress: Progress }>(
    load, (d) => isBusy(d?.version?.status),
  );

  if (error) return <p className="error">{error}</p>;
  if (!doc) return <p className="muted">Loading…</p>;

  const v = doc.version;
  const values = [...doc.values].sort((a, b) => rank(a) - rank(b));
  const isCurrent = !version || version === doc.versions.at(-1)?.version_no;
  // Progress counts come from the API and describe the current version.
  const p = isCurrent ? doc.progress : null;

  async function onNewVersion(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try { await api.uploadVersion(id, new FormData(form)); form.reset(); setVersion(undefined); refresh(); }
    catch (err) { alert(err); }
  }

  return (
    <>
      <h1>{doc.title}</h1>
      <div className="inline muted" style={{ marginBottom: 16 }}>
        <span>{doc.type}</span>
        <select value={v?.versionNo} onChange={(e) => setVersion(Number(e.target.value))}>
          {doc.versions.map((x) => <option key={x.version_no} value={x.version_no}>v{x.version_no} ({x.status})</option>)}
        </select>
        {v && <span className={`badge b-${v.status}`}>{v.status}</span>}
        {v?.status === 'failed' && <button onClick={() => api.retry(id).then(refresh)}>Retry</button>}
        {isCurrent && v?.status === 'extracted' && (
          <button
            title="Extract the same file again as a new version. Nothing is discarded; unchanged values keep their reviews."
            onClick={() => api.reprocess(id).then(() => { setVersion(undefined); refresh(); }).catch((e) => alert(e))}
          >Reprocess</button>
        )}
      </div>

      {v?.error && <div className="card error">Extraction failed: {v.error}</div>}

      {v?.status === 'extracted' && (
        <div className="card">
          {p ? (
            <>
              <strong>
                {p.pending + p.gaps === 0
                  ? 'Nothing waiting for review.'
                  : `${p.pending} value(s) to review${p.gaps ? `, ${p.gaps} gap(s) to resolve` : ''}.`}
              </strong>
              <div className="inline muted" style={{ marginTop: 6 }}>
                <span className="badge b-pending">{p.pending} pending</span>
                <span className="badge b-gap">{p.gaps} gaps</span>
                <span className="badge b-approved">{p.approved} approved</span>
                <span className="badge b-corrected">{p.corrected} corrected</span>
                <span className="badge b-carried">{p.carriedOver} carried over</span>
              </div>
            </>
          ) : (
            <span className="muted">Viewing an older version (read-only history).</span>
          )}
        </div>
      )}
      {isBusy(v?.status) && <div className="card muted">Extracting… this page updates automatically.</div>}

      <div className="layout">
        <table>
          <thead><tr><th>Field</th><th>Value</th><th>Source quote</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {values.map((val) => (
              <ValueRow key={val.id} val={val} readOnly={!isCurrent}
                onSelect={() => setSelected(val.evidence)} onDone={refresh} />
            ))}
          </tbody>
        </table>

        <div className="card">
          <strong>Document text (v{v?.versionNo})</strong>
          <div className="doctext"><Highlight text={v?.parsedText ?? ''} quote={selected} /></div>
          {isCurrent && (
            <form className="inline" style={{ marginTop: 12 }} onSubmit={onNewVersion}>
              <input name="file" type="file" accept="application/pdf" required />
              <button>Upload new version</button>
            </form>
          )}
        </div>
      </div>
    </>
  );
}

function ValueRow({ val, readOnly, onSelect, onDone }: { val: Value; readOnly: boolean; onSelect: () => void; onDone: () => void }) {
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isGap = val.value === null;

  async function review(body: Parameters<typeof api.review>[1]) {
    try { await api.review(val.id, body); setEditing(false); setErr(null); onDone(); }
    catch (e) { setErr(String(e)); }
  }

  async function onCorrect(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    await review({ action: 'correct', correctedValue: String(f.get('value')), note: String(f.get('note') || '') || undefined });
  }

  return (
    <tr className={isGap ? 'gap' : val.review_status === 'pending' ? 'attention' : ''} onClick={onSelect}>
      <td><strong>{val.field}</strong><div className="muted">{val.field_type}</div></td>
      <td>
        {isGap ? <span className="muted">—</span> : val.value}
        {val.review_status === 'corrected' && <div>→ <strong>{val.corrected_value}</strong></div>}
        {val.review_note && <div className="muted">Note: {val.review_note}</div>}
        {/* Evidence changed since the previous version: show what it was and how it was reviewed. */}
        {val.previous_value_id && !val.carried_over &&
          (val.previous_value !== val.value || val.previous_evidence !== val.evidence) && (
          <div className="prev">
            <strong>Changed.</strong> Previously: {val.previous_value ?? 'gap'}
            {' '}({val.previous_review_action
              ? `${val.previous_review_action === 'approve' ? 'approved' : 'corrected'}${val.previous_corrected_value ? ` → ${val.previous_corrected_value}` : ''}`
              : 'not reviewed'})
            {val.previous_evidence && <div>was «{val.previous_evidence}»</div>}
          </div>
        )}
      </td>
      <td>{isGap ? <span className="error">{val.gap_reason}</span> : <span className="quote">{val.evidence}</span>}</td>
      <td>
        {isGap && val.review_status === 'pending'
          ? <span className="badge b-gap">gap</span>
          : <span className={`badge b-${val.review_status}`}>{val.review_status}</span>}
        {isGap && val.review_status !== 'pending' && <div><span className="badge b-gap">was a gap</span></div>}
        {val.carried_over && <div><span className="badge b-carried">carried over</span></div>}
      </td>
      <td>
        {!readOnly && !editing && (
          <div className="inline">
            {/* A gap has nothing to approve, but a reviewer can fill it in with a correction. */}
            {!isGap && <button onClick={() => review({ action: 'approve' })}>Approve</button>}
            <button onClick={() => setEditing(true)}>{isGap ? 'Fill in' : 'Correct'}</button>
          </div>
        )}
        {editing && (
          <form onSubmit={onCorrect} className="inline">
            <input name="value" placeholder="Correct value" defaultValue={val.value ?? ''} required />
            <input name="note" placeholder="Note (optional)" />
            <button className="primary">Save</button>
            <button type="button" onClick={() => setEditing(false)}>Cancel</button>
          </form>
        )}
        {err && <div className="error">{err}</div>}
      </td>
    </tr>
  );
}

// Quotes are stored whitespace-normalised, but the document text keeps its line breaks,
// so match with "any whitespace" between words (same rule as the API's evidence check).
function Highlight({ text, quote }: { text: string; quote: string | null }) {
  const words = quote?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (words.length === 0) return <>{text}</>;
  const pattern = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const m = new RegExp(pattern).exec(text);
  if (!m) return <>{text}</>;
  return <>{text.slice(0, m.index)}<mark>{m[0]}</mark>{text.slice(m.index + m[0].length)}</>;
}
