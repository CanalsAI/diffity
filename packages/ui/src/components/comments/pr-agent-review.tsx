import { createContext, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { answersUrl, conversationVersion, reviewDraftsEnabled } from '../../lib/pr-agent';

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
  const activeVersions = useMemo(() => new Map(review.threads.filter(t => !t.isResolved)
    .map(t => [t.url, conversationVersion(t)])), [review.threads]);
  const isWaiting = (answer: Answer) => answer.summary === null &&
    (answer.thread === answer.request || activeVersions.get(answer.thread) === answer.version);
  const { data: results, isPending: loadingAnswers } = useQuery({
    queryKey: [url], queryFn: ({ signal }) => apiFetch<Answer[]>(url, { signal }),
    enabled: enabled && !hidden,
    refetchInterval: query => query.state.data?.some(isWaiting) ? 3000 : false,
  });
  const answers = useMemo(() => new Map(results?.map(a => [a.thread, a])), [results]);
  return <AgentAnswers.Provider value={enabled && loadingAnswers ? undefined : answers}>{children}</AgentAnswers.Provider>;
}
