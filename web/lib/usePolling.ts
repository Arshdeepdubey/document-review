'use client';
import { useCallback, useEffect, useState } from 'react';

/**
 * Why polling: extraction is short (seconds), only a handful of documents, and the
 * state lives in Postgres anyway. We poll every 2s ONLY while something is
 * queued/extracting, and stop when everything is settled. No websocket infra needed.
 */
export function usePolling<T>(load: () => Promise<T>, isActive: (data: T | null) => boolean, ms = 2000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await load());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [load]);

  useEffect(() => { refresh(); }, [refresh]);

  const active = isActive(data);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(refresh, ms);
    return () => clearInterval(t);
  }, [active, refresh, ms]);

  return { data, error, refresh };
}
