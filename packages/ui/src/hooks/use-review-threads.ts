import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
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
  return useQuery({ ...reviewThreadsOptions(sessionId), enabled, refetchInterval: enabled ? pollInterval : false });
}
