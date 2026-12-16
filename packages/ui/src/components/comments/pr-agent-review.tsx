import { createContext, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { answersUrl, reviewDraftsEnabled } from '../../lib/pr-agent';

export interface Answer {
  request: string;
  thread: string;
  version: string | null;
  confirmed: number;
  summary: string | null;
  suggestion: string | null;
}

export const AgentAnswers = createContext<Map<string, Answer> | undefined>(undefined);

export function AgentReview({ review, hidden, children }: {
  review: PublishedReview; hidden: boolean; children: ReactNode;
}) {
  const enabled = reviewDraftsEnabled();
  const url = answersUrl(review);
  const { data: results, isPending: loadingAnswers } = useQuery({
    queryKey: [url], queryFn: ({ signal }) => apiFetch<Answer[]>(url, { signal }),
    enabled: enabled && !hidden,
    refetchInterval: ({ state }) =>
      state.status === 'error' || state.data?.some(answer => answer.summary === null) ? 3000 : false,
  });
  const answers = useMemo(() => new Map(results?.map(a => [a.thread, a])), [results]);
  return <AgentAnswers.Provider value={enabled && loadingAnswers ? undefined : answers}>{children}</AgentAnswers.Provider>;
}
