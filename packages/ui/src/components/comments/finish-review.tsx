import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { PublishedReview, ReviewDrafts, ReviewSubmission } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { XIcon } from '../icons/x-icon';
import { MarkdownContent } from '../layout/markdown-content';
import { ProgressLabel } from '../icons/spinner';
import { primaryActionClass } from './agent-actions';
import { ReviewStale } from './pr-agent-review';
import { DraftsUrl } from './review-drafts';

type Summary = { revision: string; original: string; body: string };
const SummaryContext = createContext<[Summary | null, (edit: Summary | null) => void] | null>(null);

export function ReviewSummaryProvider({ children }: { children: ReactNode }) {
  const summary = useState<Summary | null>(null);
  return <SummaryContext value={summary}>{children}</SummaryContext>;
}

export function FinishReview({ review, data, hasEdits }: {
  review: PublishedReview;
  data: ReviewDrafts;
  hasEdits: () => boolean;
}) {
  const client = useQueryClient();
  const url = useContext(DraftsUrl)!;
  const stale = useContext(ReviewStale);
  const saving = useIsMutating({ mutationKey: ['save-draft', url] });
  const dialog = useRef<HTMLDialogElement>(null);
  const included = data.drafts.filter(d => d.status === 'included');
  const [preview, setPreview] = useState<typeof included | null>(null);
  const [edit, setEdit] = useContext(SummaryContext)!;
  const original = preview?.filter(d => !d.anchor).map(d => d.body).join('\n\n') ?? '';
  const current = edit?.revision === review.revision && edit.original === original;
  const body = current ? edit.body : original;
  const [event, setEvent] = useState<ReviewSubmission['event']>('COMMENT');
  const changed = preview && (preview.length !== included.length ||
    preview.some((d, i) => d.id !== included[i]?.id || d.version !== included[i]?.version));
  const inline = preview?.filter(d => d.anchor) ?? [];
  const blocked = !preview || stale || review.pendingReview || changed || saving || body.length > 65536 ||
    (!body.trim() && (event === 'REQUEST_CHANGES' || (event === 'COMMENT' && !inline.length) || preview?.some(d => !d.anchor)));

  const send = useMutation({
    retry: false,
    mutationFn: (input: ReviewSubmission | { allowRetry: true }) => {
      const params = new URLSearchParams({ pr: review.url, submit: review.revision });
      return apiFetch<ReviewDrafts>('/api/github/published-review?' + params, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'submit' },
        body: JSON.stringify(input),
      });
    },
    onSuccess: async (updated, input) => {
      await client.cancelQueries({ queryKey: [url] });
      client.setQueryData([url], updated);
      if ('allowRetry' in input) return;
      setEdit(null);
      dialog.current?.close();
      toast.success('Review submitted to GitHub.');
      void client.invalidateQueries({ queryKey: ['published-review'] });
    },
    onError: () => client.invalidateQueries({ queryKey: [url] }),
  });

  function open() {
    if (hasEdits()) {
      toast.error('Save or cancel your open comment before finishing the review.');
      return;
    }
    send.reset();
    setPreview(included);
    setEvent('COMMENT');
    dialog.current?.showModal();
  }

  if (review.state !== 'OPEN') return null;
  return <>
    <button className={primaryActionClass + ' relative'} disabled={!!saving || !!stale} onClick={open}>
      Finish review ({included.length})
    </button>
    <dialog id="finish-review" ref={dialog} aria-label="Finish review" onCancel={e => { if (send.isPending) e.preventDefault(); }}
      onClose={e => { if (!e.currentTarget.open) setPreview(null); }}
      className="m-auto max-h-[92dvh] w-[min(40rem,94vw)] flex-col overflow-hidden rounded-xl border border-text-muted/50 text-sm shadow-xl backdrop:bg-black/60 open:flex">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-text-muted/40 bg-bg-secondary px-5 py-3">
        <h2 className="break-all text-lg font-semibold">Finish review on <a className="text-accent hover:underline"
          href={review.url} target="_blank" rel="noreferrer">{new URL(review.url).pathname.split('/')[2]} #{review.url.split('/').pop()}</a></h2>
        <button aria-label="Close" disabled={send.isPending} onClick={() => dialog.current?.close()}
          className="rounded-md p-1 text-text-secondary hover:bg-hover hover:text-text"><XIcon className="size-5" /></button>
      </header>
      <div className="space-y-3 overflow-y-auto [scrollbar-gutter:stable_both-edges] px-5 py-4">
        <label className="block">
          <span className="font-semibold">Review summary</span>
          <textarea value={body} disabled={send.isPending} rows={4} maxLength={65536}
            onChange={e => setEdit(e.target.value === original ? null : { revision: review.revision, original, body: e.target.value })}
            placeholder="Leave a comment"
            className="mt-2 block w-full rounded-md border border-text-muted/60 bg-bg-secondary p-3 focus:border-accent focus:outline-1 focus:outline-accent" />
        </label>
        {edit?.body && !current && <details className="text-sm">
          <summary className="cursor-pointer text-accent">
            {edit.revision === review.revision ? 'General comments changed.' : 'The PR changed.'} View your previous summary
          </summary>
          <p className="mt-1 whitespace-pre-wrap break-words">{edit.body}</p>
          {!body && <button className="mt-1 text-accent hover:underline" disabled={send.isPending}
            onClick={() => setEdit({ revision: review.revision, original, body: edit.body })}>Use previous summary</button>}
        </details>}
        {inline.length > 0 && <details open={inline.length === 1} className="group/preview rounded-lg border border-border bg-bg-secondary">
          <summary className="cursor-pointer rounded-lg px-3 py-2.5 font-semibold hover:bg-hover">
            {inline.length} inline {inline.length === 1 ? 'comment' : 'comments'} selected
            <span className="float-right text-sm font-medium text-accent">
              <span className="group-open/preview:hidden">Preview</span>
              <span className="hidden group-open/preview:inline">Hide</span>
            </span>
          </summary>
          <div tabIndex={0} role="region" aria-label="Selected inline comments"
            className="review-preview max-h-[clamp(12rem,92dvh_-_27rem,24rem)] divide-y divide-border overflow-y-auto overscroll-contain rounded-b-lg border-t border-border bg-bg">
            {inline.map(({ id, anchor, body }) => anchor && <div key={id} className="break-words px-3 py-2.5">
              <div className="mb-1 font-mono text-xs break-all text-accent">{anchor.path} · {anchor.side === 'old' ? 'L' : 'R'}{anchor.start}
                {anchor.end !== anchor.start && '–' + anchor.end}</div>
              <MarkdownContent content={body} />
            </div>)}
          </div>
        </details>}
        <p className="text-xs text-text-secondary">Only the summary and selected comments will be posted to GitHub.</p>
        <fieldset disabled={send.isPending} className="flex flex-wrap gap-x-6 gap-y-2 border-t border-text-muted/40 pt-3">
          <legend className="sr-only">Review decision</legend>
          {(['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] as const).map(value =>
            (!review.viewerDidAuthor || value === 'COMMENT') && <label key={value} className="flex cursor-pointer items-center gap-2 font-medium"
              title={value === 'APPROVE' ? `Approve merging into ${review.baseBranch}` : undefined}>
              <input type="radio" name="review-event" className="size-4 accent-accent [[data-theme=dark]_&]:scheme-dark"
                checked={event === value} onChange={() => setEvent(value)} />
              {{ COMMENT: 'Comment', APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes' }[value]}
            </label>)}
        </fieldset>
      </div>
      <div className="max-h-[25dvh] shrink-0 space-y-2 overflow-auto px-5 pb-3 empty:hidden [&_[role=alert]]:text-deleted">
        {body.length > 65536 && <p role="alert">Shorten the summary to 65,536 characters.</p>}
        {!body.trim() && (event === 'REQUEST_CHANGES' || preview?.some(d => !d.anchor)) && <p>Enter a review summary.</p>}
        {review.pendingReview && <p role="alert">Finish or discard your pending GitHub review first.</p>}
        {(stale || changed) && <p role="alert">The PR or your drafts changed. Reopen the preview.</p>}
        {send.error && <p role="alert">{send.error.message}</p>}
        {data.unconfirmed && <p role="alert">A previous submission was unconfirmed. Check GitHub before retrying.{' '}
          <button className="text-accent hover:underline" disabled={send.isPending} onClick={() => send.mutate({ allowRetry: true })}>
            I checked GitHub and the review is missing. Allow retry
          </button>
        </p>}
      </div>
      <footer className="flex shrink-0 justify-end gap-2 border-t border-text-muted/40 bg-bg-secondary px-5 py-3 font-semibold">
        <button disabled={send.isPending} onClick={() => dialog.current?.close()}
          className="rounded-md border border-text-muted/50 bg-bg-tertiary px-3 py-1.5 hover:bg-hover">Cancel</button>
        <button className="rounded-md bg-accent px-4 py-1.5 text-bg hover:bg-accent-hover disabled:opacity-50"
          disabled={!!blocked || send.isPending || data.unconfirmed}
          onClick={() => send.mutate({ event, body, drafts: preview!.map(({ id, version }) => ({ id, version })) })}>
          {send.isPending ? <ProgressLabel>Submitting…</ProgressLabel> : 'Submit review'}
        </button>
      </footer>
    </dialog>
  </>;
}
