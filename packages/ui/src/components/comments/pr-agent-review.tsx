import { AgentInstructionsDialog, useAgentInstructions } from './agent-actions';
import { bulkTargetKey } from '../../lib/pr-agent';
import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { type MutationFilters, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { reviewHost } from '../../hooks/use-review-host';
import { apiFetch } from '../../lib/api';
import { UnconfirmedDelivery, addressReview, answersUrl, bulkThreads, conversationVersion, completedReviewRequests, reviewDraftsEnabled } from '../../lib/pr-agent';

export interface Answer {
  request: string;
  thread: string;
  version: string | null;
  confirmed: number;
  pendingSeconds: number | null;
  summary: string | null;
  suggestion: string | null;
}

type StaleReason = 'refreshing' | 'revision' | 'failed' | null;
export const ReviewStale = createContext<StaleReason>(null);
export const AgentAnswers = createContext<Map<string, Answer> | undefined>(undefined);

export function AgentReview({ review, hidden, stale, onAnswered, children }: {
  review: PublishedReview; hidden: boolean; stale: StaleReason; onAnswered: () => void; children: ReactNode;
}) {
  const enabled = reviewDraftsEnabled();
  const url = answersUrl(review);
  const client = useQueryClient();
  const { data: results, isPending: loadingAnswers, isFetching } = useQuery({
    queryKey: [url], queryFn: ({ signal }) => apiFetch<Answer[]>(url, { signal }),
    enabled: enabled && !hidden,
    refetchInterval: ({ state }) => {
      if (state.status === 'error') return 3000;
      if (state.data?.some(a => a.pendingSeconds != null && a.pendingSeconds < 30)) return 250;
      if (state.data?.some(a => a.pendingSeconds != null && a.pendingSeconds < 120)) return 1000;
      return state.data?.some(a => a.summary === null) ? 3000 : false;
    },
  });
  const previousCompleted = useRef<Set<string> | null>(null);
  useEffect(() => {
    // The host refreshes the PR on resume. Ignore cached answers until the first fresh read.
    if (hidden) { previousCompleted.current = null; return; }
    if (isFetching || !results) return;
    const before = previousCompleted.current;
    const completed = completedReviewRequests(results);
    previousCompleted.current = completed;
    if (before && [...completed].some(id => !before.has(id))) onAnswered();
  }, [hidden, isFetching, results, onAnswered]);
  const answers = useMemo(() => new Map(results?.map(a => [a.thread, a])), [results]);
  const threads = useMemo(() => results && !stale ? bulkThreads(review.threads, answers) : [], [review.threads, answers, results, stale]);
  const target = useMemo(() => bulkTargetKey(review.revision, threads), [review.revision, threads]);
  const [requested, setRequested] = useState<string>();
  const draft = useAgentInstructions();
  const { dialog, text, open, close } = draft;
  const threadSends = useMemo<MutationFilters>(() => ({
    predicate: mutation => mutation.meta?.threadPr === review.url && mutation.state.variables === 'agent',
  }), [review.url]);
  const sendingThread = useIsMutating(threadSends) > 0;
  const { mutate, isPending, error, reset, variables } = useMutation({
    mutationKey: ['address-all', url],
    mutationFn: (text: string) => addressReview(review, threads, text.trim()),
    onSettled: () => client.invalidateQueries({ queryKey: [url] }),
    onSuccess: close,
    onError: open,
  });
  useEffect(() => {
    if (error instanceof UnconfirmedDelivery && results?.some(a => a.request === error.request && a.summary)) {
      if (text === variables) close();
      reset();
    }
  }, [error, results, reset, text, variables, close]);
  const sendAll = useCallback((text: string) => {
    if (client.isMutating(threadSends) || client.isMutating({ mutationKey: ['address-all', url] })) return;
    mutate(text);
  }, [client, threadSends, url, mutate]);
  const waiting = review.threads.some(thread => {
    const answer = answers.get(thread.url);
    return !thread.isResolved && answer?.summary === null && answer.version === conversationVersion(thread);
  });
  const status = isPending || sendingThread ? 'Sending…' : !threads.length && waiting ? 'Waiting for agent' : '';
  useEffect(() => {
    const host = reviewHost();
    if (!enabled || !host || hidden) return;
    const { url: pr, head } = review;
    function receive(event: MessageEvent) {
      const message = event.data;
      if (event.source !== window.parent || event.origin !== host!.origin || message?.source !== 'diffity-host' ||
          message.kind !== 'address-all' || message.pr !== pr || message.head !== head || !threads.length || status) return;
      if (dialog.current?.open) return;
      setRequested(target);
      if (message.custom) open();
      else sendAll('');
    }
    window.addEventListener('message', receive);
    window.parent.postMessage({ source: 'diffity', kind: 'review-bulk', pr, head, count: threads.length, status }, host.origin);
    return () => window.removeEventListener('message', receive);
  }, [enabled, hidden, review, threads, status, sendAll, open, dialog, target]);

  const blocked = stale === 'refreshing' ? 'Refreshing the PR…'
    : stale ? 'Copy your instructions and refresh the PR before sending.'
    : requested !== target ? 'The open threads changed. Copy your instructions and reopen Address all with agent.'
    : undefined;

  return <AgentAnswers.Provider value={enabled && loadingAnswers ? undefined : answers}>
    <ReviewStale value={stale}>{children}</ReviewStale>
    <AgentInstructionsDialog draft={draft} count={threads.length} blocked={blocked} pending={isPending} error={error}
      onSend={sendAll} onCancel={() => { close(); reset(); }} />
  </AgentAnswers.Provider>;
}
