import { useEffect, useRef, useState } from 'react';
import { fetchDiffFingerprint } from '../lib/api';

const POLL_INTERVAL = 3000;

export function useDiffStaleness(ref?: string, enabled = true, initiallyEmpty = false) {
  const [isStale, setIsStale] = useState(false);
  const checkEmptySummary = useRef(initiallyEmpty);
  const baselineRef = useRef<string | null>(null);

  function resetStaleness() {
    checkEmptySummary.current = false;
    baselineRef.current = null;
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
        const { fingerprint, hasChanges } = await fetchDiffFingerprint(ref);

        if (cancelled) {
          return;
        }

        if (baselineRef.current === null) {
          baselineRef.current = fingerprint;
          if (checkEmptySummary.current && hasChanges) setIsStale(true);
          checkEmptySummary.current = false;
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
  }, [ref, enabled]);

  return { isStale, resetStaleness };
}
