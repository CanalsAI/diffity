import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { type MutationFilters, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { useCommentDraftState } from './comment-drafts';
import { reviewHost } from '../../hooks/use-review-host';
import { apiFetch } from '../../lib/api';
import { UnconfirmedDelivery, addressReview, answersUrl, bulkThreads, conversationVersion, completedReviewRequests, initialAccess, type Lines } from '../../lib/pr-agent';

export interface Answer {
  request: string;
  thread: string;
  version: string | null;
  confirmed: number;
  pendingBranch?: string | null;
  summary: string | null;
  suggestion: string | null;
  instructions?: string;
  created?: number;
  selection?: Lines;
}

export interface ReviewAnswers { answers: Answer[]; earlierCount: number }
export const AgentAccess = createContext<ReturnType<typeof initialAccess>>('none');
export const EarlierAnswers = createContext({ url: '', count: 0, enabled: false });

function useCheckout(pr: string) {
  const [access, setAccess] = useState(initialAccess);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const host = reviewHost();
    if (!host) return;
    function receive(event: MessageEvent) {
      const data = event.data;
      if (event.source !== window.parent || event.origin !== host!.origin || data?.source !== 'diffity-host' ||
          data.kind !== 'review-checkout' || data.pr !== pr) return;
      if (data.mode === 'checking') setChecking(true);
      else if (['drafts', 'direct', 'history', 'none'].includes(data.mode)) {
        setAccess(data.mode);
        setChecking(false);
      }
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [pr]);
  return { access, checking };
}

export function useReviewAnswers(url: string, enabled: boolean) {
  const query = useQuery({
    queryKey: [url], queryFn: ({ signal }) => apiFetch<ReviewAnswers>(url, { signal }), enabled,
    refetchInterval: ({ state }) => state.status === 'error' ? 3000 : false,
  });
  const { data, refetch, isFetching } = query;
  useEffect(() => {
    if (!enabled || isFetching || !data) return;
    const pending = data.answers.filter(a => a.summary === null && !a.pendingBranch);
    if (!pending.length) return;
    const ids = [...new Set(pending.map(a => a.request))];
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function check() {
      try {
        // Keep request URLs bounded even when many questions are outstanding.
        const waiting = new Map<string, number>();
        for (let i = 0; i < ids.length; i += 100) {
          const rows = await apiFetch<Pick<Answer, 'thread' | 'confirmed'>[]>(url + '&pending=' + ids.slice(i, i + 100).join(','), { signal });
          for (const row of rows) waiting.set(row.thread, row.confirmed);
        }
        if (pending.some(a => waiting.get(a.thread) !== a.confirmed)) {
          if (!signal.aborted) void refetch();
          return;
        }
      } catch {
        // Retry transient failures without reloading the conversation history.
      }
      if (!signal.aborted) timer = window.setTimeout(check, 3000);
    }
    timer = window.setTimeout(check, 3000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [enabled, isFetching, data, url, refetch]);
  return query;
}

type StaleReason = 'refreshing' | 'revision' | 'failed' | null;
export const ReviewStale = createContext<StaleReason>(null);
export const AgentAnswers = createContext<Map<string, Answer> | undefined>(undefined);

export function AgentReview({ review, hidden, stale, onAnswered, children }: {
  review: PublishedReview; hidden: boolean; stale: StaleReason; onAnswered: () => void; children: ReactNode;
}) {
  const { access, checking } = useCheckout(review.url);
  const enabled = !checking && access === 'drafts';
  const historyOnly = access === 'history';
  const url = answersUrl(review) + (historyOnly ? '&reviewHistory=1' : '');
  const client = useQueryClient();
  const active = !checking && !hidden && (enabled || historyOnly);
  const { data, isPending: loadingAnswers, isFetching } = useReviewAnswers(url, active);
  const results = data?.answers;
  const previousCompleted = useRef<Set<string> | null>(null);
  useEffect(() => {
    // The host refreshes the PR on resume. Ignore cached answers until the first fresh read.
    if (!active) { previousCompleted.current = null; return; }
    if (isFetching || !results) return;
    const before = previousCompleted.current;
    const completed = completedReviewRequests(results);
    previousCompleted.current = completed;
    if (before && [...completed].some(id => !before.has(id))) onAnswered();
  }, [active, isFetching, results, onAnswered]);
  const answers = useMemo(() => new Map(results?.map(a => [a.thread, a])), [results]);
  const threads = useMemo(() => enabled && results && !stale ? bulkThreads(review.threads, answers) : [], [enabled, review.threads, answers, results, stale]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [instructions, setInstructions] = useCommentDraftState('bulk:draft', '');
  const threadSends = useMemo<MutationFilters>(() => ({
    predicate: mutation => mutation.meta?.threadPr === review.url && mutation.state.variables === 'agent',
  }), [review.url]);
  const sendingThread = useIsMutating(threadSends) > 0;
  const { mutate, isPending, error, reset, variables } = useMutation({
    mutationKey: ['address-all', url],
    mutationFn: (text: string) => addressReview(review, threads, text.trim(), access),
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
    if (!enabled || !threads.length || client.isMutating(threadSends) || client.isMutating({ mutationKey: ['address-all', url] })) return;
    mutate(text);
  }, [enabled, threads, client, threadSends, url, mutate]);
  const waiting = review.threads.some(thread => {
    const answer = answers.get(thread.url);
    return !thread.isResolved && answer?.summary === null && !answer.pendingBranch && answer.version === conversationVersion(thread);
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

  return <AgentAnswers.Provider value={(enabled || historyOnly) && loadingAnswers ? undefined : answers}>
    <AgentAccess value={checking ? 'none' : access}>
      <EarlierAnswers value={{ url: url + '&earlier=1', count: data?.earlierCount ?? 0, enabled: active }}>
        <ReviewStale value={stale}>{children}</ReviewStale>
      </EarlierAnswers>
    </AgentAccess>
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
