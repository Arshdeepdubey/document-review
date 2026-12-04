'use client';
import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, isBusy, type DocRow } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';

export default function DocumentList() {
  const router = useRouter();
  const load = useCallback(() => api.list(), []);
  const { data, error, refresh } = usePolling<DocRow[]>(load, (rows) => !!rows?.some((r) => isBusy(r.status)));
  const [uploadError, setUploadError] = useState<string | null>(null);

  async function onUpload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api.upload(new FormData(form));
      form.reset();
      setUploadError(null);
      refresh();
    } catch (err) {
      setUploadError(String(err));
    }
  }

  return (
    <>
      <h1>Documents</h1>
      <p className="muted">Upload a PDF; extraction runs in the background.</p>

      <form className="card inline" onSubmit={onUpload}>
        <select name="type" required defaultValue="">
          <option value="" disabled>Document type…</option>
          <option value="invoice">Invoice</option>
          <option value="lease">Lease</option>
          <option value="market_report">Market report</option>
        </select>
        <input name="title" placeholder="Title (optional)" />
        <input name="file" type="file" accept="application/pdf" required />
        <button className="primary">Upload</button>
        {uploadError && <span className="error">{uploadError}</span>}
      </form>

      {error && <p className="error">API error: {error}</p>}
      <table>
        <thead>
          <tr><th>Document</th><th>Type</th><th>Version</th><th>Status</th><th>Needs review</th><th>Gaps</th></tr>
        </thead>
        <tbody>
          {data?.map((d) => (
            <tr key={d.id} className="row-click" onClick={() => router.push(`/documents/${d.id}`)}>
              <td><strong>{d.title}</strong><div className="muted">{d.id}</div></td>
              <td>{d.type}</td>
              <td>v{d.version_no}</td>
              <td>
                <span className={`badge b-${d.status}`}>{d.status}</span>
                {d.error && <div className="error">{d.error}</div>}
              </td>
              <td>{d.status === 'extracted' ? `${d.pending} / ${d.total}` : '—'}</td>
              <td>{d.status === 'extracted' ? d.gaps : '—'}</td>
            </tr>
          ))}
          {data?.length === 0 && <tr><td colSpan={6} className="muted">No documents yet. Run the seed or upload one.</td></tr>}
        </tbody>
      </table>
    </>
  );
}
