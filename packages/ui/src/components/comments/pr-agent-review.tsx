import { createContext, useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { type MutationFilters, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { useCommentDraftState } from './comment-drafts';
import { reviewHost } from '../../hooks/use-review-host';
import { apiFetch } from '../../lib/api';
import { UnconfirmedDelivery, addressReview, answersUrl, bulkThreads, conversationVersion, completedReviewRequests, reviewDraftsEnabled, type Lines } from '../../lib/pr-agent';

export interface Answer {
  request: string;
  thread: string;
  version: string | null;
  confirmed: number;
  pendingSeconds: number | null;
  summary: string | null;
  suggestion: string | null;
  instructions?: string;
  created?: number;
  selection?: Lines;
}

type StaleReason = 'refreshing' | 'revision' | 'failed' | null;
export const ReviewStale = createContext<StaleReason>(null);
export const AgentAnswers = createContext<Map<string, Answer> | undefined>(undefined);

export function AgentReview({ review, hidden, stale, onAnswered, children }: {
  review: PublishedReview; hidden: boolean; stale: StaleReason; onAnswered: () => void; children: ReactNode;
}) {
  const enabled = reviewDraftsEnabled();
  const historyOnly = !!reviewHost() && new URLSearchParams(location.search).get('reviewHistory') === '1';
  const url = answersUrl(review) + (historyOnly ? '&reviewHistory=1' : '');
  const client = useQueryClient();
  const previousCompleted = useRef<Set<string> | null>(null);
  const { data: results, isPending: loadingAnswers, isFetching } = useQuery({
    queryKey: [url],
    queryFn: async ({ signal }) => {
      // Only poll outstanding requests. Always reload the review on resume or after a send.
      const state = client.getQueryState<Answer[]>([url]);
      if (previousCompleted.current && state?.data && !state.isInvalidated) {
        const waiting = state.data.filter(a => a.summary === null);
        const ids = [...new Set(waiting.map(a => a.request))];
        if (ids.length && ids.length <= 100) {
          const pending = await apiFetch<Pick<Answer, 'thread' | 'confirmed' | 'pendingSeconds'>[]>(url + '&pending=' + ids.join(','), { signal });
          const statuses = new Map(pending.map(a => [a.thread, a]));
          if (statuses.size === waiting.length && waiting.every(a => statuses.get(a.thread)?.confirmed === a.confirmed)) {
            return state.data.map(a => a.summary === null ? { ...a, pendingSeconds: statuses.get(a.thread)!.pendingSeconds } : a);
          }
        }
      }
      return apiFetch<Answer[]>(url, { signal });
    },
    enabled: (enabled || historyOnly) && !hidden,
    refetchInterval: ({ state }) => {
      if (state.status === 'error') return 3000;
      if (state.data?.some(a => a.pendingSeconds != null && a.pendingSeconds < 30)) return 250;
      if (state.data?.some(a => a.pendingSeconds != null && a.pendingSeconds < 120)) return 1000;
      return state.data?.some(a => a.summary === null) ? 3000 : false;
    },
  });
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
  const dialog = useRef<HTMLDialogElement>(null);
  const [instructions, setInstructions] = useCommentDraftState('bulk:draft', '');
  const threadSends = useMemo<MutationFilters>(() => ({
    predicate: mutation => mutation.meta?.threadPr === review.url && mutation.state.variables === 'agent',
  }), [review.url]);
  const sendingThread = useIsMutating(threadSends) > 0;
  const { mutate, isPending, error, reset, variables } = useMutation({
    mutationKey: ['address-all', url],
    mutationFn: (text: string) => addressReview(review, threads, text.trim()),
    onSettled: () => client.invalidateQueries({ queryKey: [url] }),
    onSuccess: () => { dialog.current?.close(); setInstructions(''); },
    onError: () => { if (!dialog.current?.open) dialog.current?.showModal(); },
  });
  useEffect(() => {
    if (error instanceof UnconfirmedDelivery && results?.some(a => a.request === error.request && a.summary)) {
      if (instructions === variables) {
        dialog.current?.close();
        setInstructions('');
      }
      reset();
    }
  }, [error, results, reset, instructions, variables]);
  function cancelInstructions() {
    dialog.current?.close();
    setInstructions('');
    reset();
  }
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
      if (message.custom) dialog.current?.showModal();
      else sendAll('');
    }
    window.addEventListener('message', receive);
    window.parent.postMessage({ source: 'diffity', kind: 'review-bulk', pr, head, count: threads.length, status }, host.origin);
    return () => window.removeEventListener('message', receive);
  }, [enabled, hidden, review, threads, status, sendAll]);

  return <AgentAnswers.Provider value={enabled && loadingAnswers ? undefined : answers}>
    <ReviewStale value={stale}>{children}</ReviewStale>
    <dialog ref={dialog} onCancel={e => { e.preventDefault(); if (!isPending) cancelInstructions(); }}
      className="m-auto w-lg max-w-full rounded-lg border border-border bg-bg p-4 text-text backdrop:bg-black/50">
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (threads.length) sendAll(instructions); }}>
        <label className="block text-sm">Private instructions for {threads.length} open {threads.length === 1 ? 'thread' : 'threads'}
          <textarea autoFocus disabled={isPending} rows={4} className="mt-2 block w-full rounded border border-border bg-bg-secondary p-2"
            value={instructions} onChange={e => setInstructions(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit(); }} />
        </label>
        {error && <p role="alert" className="text-sm text-deleted">{error.message}</p>}
        <div className="flex gap-2 text-sm">
          <button disabled={isPending || !threads.length} className="rounded bg-accent px-3 py-1 text-white">Send to agent</button>
          <button type="button" disabled={isPending} onClick={cancelInstructions}>Cancel</button>
        </div>
      </form>
    </dialog>
  </AgentAnswers.Provider>;
}
