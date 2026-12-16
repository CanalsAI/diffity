import { createContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { PublishedReview } from '@diffity/github';
import { reviewHost } from '../../hooks/use-review-host';
import { apiFetch } from '../../lib/api';
import { addressThreads, answersUrl, bulkThreads, reviewDraftsEnabled } from '../../lib/pr-agent';

interface Answer {
  request: string;
  thread: string;
  summary: string;
  suggestion: string | null;
}

export const AgentAnswers = createContext(new Map<string, Answer>());

export function AgentReview({ review, hidden, children }: {
  review: PublishedReview; hidden: boolean; children: ReactNode;
}) {
  const enabled = reviewDraftsEnabled();
  const url = answersUrl(review);
  const { data: results } = useQuery({
    queryKey: [url], queryFn: ({ signal }) => apiFetch<Answer[]>(url, { signal }),
    enabled: enabled && !hidden, refetchInterval: 3000,
  });
  const answers = useMemo(() => new Map(results?.map(a => [a.thread, a])), [results]);
  const threads = useMemo(() => bulkThreads(review.threads), [review.threads]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [instructions, setInstructions] = useState('');
  const selection = JSON.stringify(threads.map(t => [t.id, t.comments.at(-1)?.at]));
  const { mutate, isPending, data, error } = useMutation({
    mutationKey: ['address-all', url],
    mutationFn: async (text: string) => ({
      selection, delivery: await addressThreads(review, threads, text.trim()),
    }),
    onSuccess: () => { dialog.current?.close(); setInstructions(''); },
    onError: () => dialog.current?.showModal(),
  });
  const delivered = data?.selection === selection;
  const status = isPending ? 'Sending…' : delivered ? (data.delivery === 'sent' ? 'Sent to agent' : 'Queued') : '';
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
      else mutate('');
    }
    window.addEventListener('message', receive);
    window.parent.postMessage({ source: 'diffity', kind: 'review-bulk', pr, head, count: threads.length, status }, host.origin);
    return () => window.removeEventListener('message', receive);
  }, [enabled, hidden, review, threads, status, mutate]);

  return <AgentAnswers.Provider value={answers}>
    {children}
    <dialog ref={dialog} className="m-auto w-lg max-w-full rounded-lg border border-border bg-bg p-4 text-text backdrop:bg-black/50">
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (!isPending) mutate(instructions); }}>
        <label className="block text-sm">Private instructions for {threads.length} open {threads.length === 1 ? 'thread' : 'threads'}
          <textarea autoFocus rows={4} className="mt-2 block w-full rounded border border-border bg-bg-secondary p-2"
            value={instructions} onChange={e => setInstructions(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit(); }} />
        </label>
        {error && <p role="alert" className="text-sm text-deleted">{error.message}</p>}
        <div className="flex gap-2 text-sm">
          <button disabled={isPending} className="rounded bg-accent px-3 py-1 text-white">Send to agent</button>
          <button type="button" onClick={() => dialog.current?.close()}>Cancel</button>
        </div>
      </form>
    </dialog>
  </AgentAnswers.Provider>;
}
