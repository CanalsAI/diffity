import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { type MutationFilters, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { reviewHost } from '../../hooks/use-review-host';
import { apiFetch } from '../../lib/api';
import { UnconfirmedDelivery, addressReview, answersUrl, bulkThreads, conversationVersion, reviewDraftsEnabled } from '../../lib/pr-agent';

export interface Answer {
  request: string;
  thread: string;
  version: string | null;
  confirmed: number;
  summary: string | null;
}

export const AgentAnswers = createContext<Map<string, Answer> | undefined>(undefined);

export function AgentReview({ review, hidden, children }: {
  review: PublishedReview; hidden: boolean; children: ReactNode;
}) {
  const enabled = reviewDraftsEnabled();
  const url = answersUrl(review);
  const client = useQueryClient();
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
  const threads = useMemo(() => results ? bulkThreads(review.threads, answers) : [], [review.threads, answers, results]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [instructions, setInstructions] = useState('');
  const threadSends = useMemo<MutationFilters>(() => ({
    predicate: mutation => mutation.meta?.threadPr === review.url && mutation.state.variables === 'agent',
  }), [review.url]);
  const sendingThread = useIsMutating(threadSends) > 0;
  const { mutate, isPending, error, reset, variables } = useMutation({
    mutationKey: ['address-all', url],
    mutationFn: (text: string) => addressReview(review, threads, text.trim()),
    onSettled: () => client.invalidateQueries({ queryKey: [url] }),
    onSuccess: () => { dialog.current?.close(); setInstructions(''); },
    onError: () => dialog.current?.showModal(),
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
  const sendAll = useCallback((text: string) => {
    if (client.isMutating(threadSends) || client.isMutating({ mutationKey: ['address-all', url] })) return;
    mutate(text);
  }, [client, threadSends, url, mutate]);
  const waiting = results?.some(a => a.thread !== a.request && isWaiting(a));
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
    {children}
    <dialog ref={dialog} className="m-auto w-lg max-w-full rounded-lg border border-border bg-bg p-4 text-text backdrop:bg-black/50">
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (threads.length) sendAll(instructions); }}>
        <label className="block text-sm">Private instructions for {threads.length} open {threads.length === 1 ? 'thread' : 'threads'}
          <textarea autoFocus disabled={isPending} rows={4} className="mt-2 block w-full rounded border border-border bg-bg-secondary p-2"
            value={instructions} onChange={e => setInstructions(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit(); }} />
        </label>
        {error && <p role="alert" className="text-sm text-deleted">{error.message}</p>}
        <div className="flex gap-2 text-sm">
          <button disabled={isPending || !threads.length} className="rounded bg-accent px-3 py-1 text-white">Send to agent</button>
          <button type="button" disabled={isPending} onClick={() => dialog.current?.close()}>Cancel</button>
        </div>
      </form>
    </dialog>
  </AgentAnswers.Provider>;
}
