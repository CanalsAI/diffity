import { useEffect, useRef, useState } from 'react';
import { fetchDiffFingerprint } from '../lib/api';

const POLL_INTERVAL = 3000;

export function useDiffStaleness(ref?: string, enabled = true) {
  const [isStale, setIsStale] = useState(false);
  const baselineRef = useRef<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  function resetStaleness() {
    // Sample again now. Otherwise an edit before the next poll becomes the baseline.
    baselineRef.current = null;
    setRefresh(n => n + 1);
    setIsStale(false);
  }

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;

    async function poll() {
      if (cancelled) {
        return;
      }

      try {
        const fingerprint = await fetchDiffFingerprint(ref);

        if (cancelled) {
          return;
        }

        if (baselineRef.current === null) {
          baselineRef.current = fingerprint;
        } else if (fingerprint !== baselineRef.current) {
          setIsStale(true);
        }
      } catch {
        // ignore fetch errors
      }

      if (!cancelled) {
        timer = setTimeout(poll, POLL_INTERVAL);
      }
    }

    poll();

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ref, enabled, refresh]);

  return { isStale, resetStaleness };
}
