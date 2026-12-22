import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { reviewHost } from './use-review-host';
import { fetchThreads } from '../lib/api';

const pollInterval = 2000;

export function reviewThreadsOptions(sessionId: string | null | undefined) {
  return queryOptions({
    queryKey: ['threads', sessionId],
    queryFn: sessionId ? () => fetchThreads(sessionId) : skipToken,
    staleTime: pollInterval,
    refetchInterval: pollInterval,
  });
}

export function useReviewThreads(sessionId: string | null | undefined, enabled = true) {
  const key = 'local-resolve:' + sessionId;
  useEffect(() => {
    const host = reviewHost();
    if (!host || !sessionId || !enabled) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== host.origin ||
          event.data?.source !== 'diffity-host' || event.data.kind !== 'local-resolve') return;
      // Resolve closes the viewer. Keep the faster interval if it reopens while the agent works.
      try { sessionStorage.setItem(key, String(Date.now())); } catch {}
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [key, enabled, sessionId]);

  return useQuery({
    ...reviewThreadsOptions(sessionId), enabled,
    refetchInterval: ({ state }) => {
      if (!enabled || !sessionId) return false;
      const waiting = state.data?.some(t => t.status === 'open' && t.comments.at(-1)?.author.type === 'user');
      if (!waiting || state.status === 'error') return pollInterval;
      let started = 0;
      try { started = Number(sessionStorage.getItem(key)); } catch {}
      const elapsed = Date.now() - started;
      return elapsed < 30_000 ? 250 : elapsed < 120_000 ? 1000 : pollInterval;
    },
  });
}
