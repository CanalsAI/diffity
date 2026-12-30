import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { PublishedReview, ReviewDraft, ReviewDrafts, ReviewSubmission } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { AlertCircleIcon } from '../icons/alert-circle-icon';
import { XIcon } from '../icons/x-icon';
import { MarkdownContent } from '../layout/markdown-content';
import { StaleDiffBanner } from '../layout/stale-diff-banner';
import { ProgressLabel } from '../icons/spinner';
import { primaryActionClass } from './agent-actions';
import { ReviewStale } from './pr-agent-review';
import { DraftsUrl, useSaveDraft } from './review-drafts';

type Summary = { revision: string; original: string; body: string };
const SummaryContext = createContext<[Summary | null, (edit: Summary | null) => void] | null>(null);

export function ReviewSummaryProvider({ children }: { children: ReactNode }) {
  const summary = useState<Summary | null>(null);
  return <SummaryContext value={summary}>{children}</SummaryContext>;
}

function generalComments(drafts: ReviewDraft[]) {
  return drafts.filter(d => !d.anchor).map(d => d.body).join('\n\n');
}

function sameSelection(a: ReviewDraft[], b: ReviewDraft[]) {
  return a.length === b.length && a.every((d, i) => d.id === b[i].id && d.version === b[i].version);
}

function CommentPreview({ drafts, actions }: {
  drafts: ReviewDraft[];
  actions?: (draft: ReviewDraft) => ReactNode;
}) {
  return <div tabIndex={0} role="region" aria-label={actions ? 'Pending suggestions' : 'Selected inline comments'}
    className="review-preview max-h-[clamp(11rem,92dvh_-_29rem,24rem)] divide-y divide-border overflow-y-auto overscroll-contain rounded-b-lg border-t border-border bg-bg">
    {drafts.map(draft => {
      const { id, anchor, body } = draft;
      return <div key={id} className="break-words px-3 py-2.5">
        <div className="mb-1 font-mono text-xs break-all text-accent">
          {anchor ? <>{anchor.path} · {anchor.side === 'old' ? 'L' : 'R'}{anchor.start}
            {anchor.end !== anchor.start && '–' + anchor.end}</> : 'General comment'}
        </div>
        <MarkdownContent content={body} />
        {actions?.(draft)}
      </div>;
    })}
  </div>;
}

export function FinishReview({ review, data, hasEdits, onViewSuggestion, onChanged }: {
  onChanged: () => void;
  review: PublishedReview;
  data: ReviewDrafts;
  hasEdits: () => boolean;
  onViewSuggestion: (draft: ReviewDraft) => void;
}) {
  const client = useQueryClient();
  const url = useContext(DraftsUrl)!;
  const stale = useContext(ReviewStale);
  const saving = useIsMutating({ mutationKey: ['save-draft', url] });
  const dialog = useRef<HTMLDialogElement>(null);
  const included = data.drafts.filter(d => d.status === 'included');
  const [preview, setPreview] = useState<ReviewDraft[] | null>(null);
  const pending = preview ? data.drafts.filter(d => d.source === 'agent' && d.status === 'pending') : [];
  const [edit, setEdit] = useContext(SummaryContext)!;
  const original = generalComments(preview ?? []);
  const current = edit?.revision === review.revision && edit.original === original;
  const body = current ? edit.body : original;
  const [event, setEvent] = useState<ReviewSubmission['event']>('COMMENT');
  const attempt = data.unconfirmed;
  const changed = preview && !sameSelection(preview, included);
  const inline = preview?.filter(d => d.anchor) ?? [];
  const blocked = !preview || stale || review.pendingReview || changed || saving || body.length > 65536 ||
    (!body.trim() && (event === 'REQUEST_CHANGES' || (event === 'COMMENT' && !inline.length)));

  const send = useMutation({
    retry: false,
    mutationFn: (input: ReviewSubmission | { attempt: string; result: 'posted' | 'missing' }) => {
      const params = new URLSearchParams({ pr: review.url, submit: review.revision });
      return apiFetch<ReviewDrafts>('/api/github/published-review?' + params, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'submit' },
        body: JSON.stringify(input),
      });
    },
    onSuccess: async (updated, input) => {
      await client.cancelQueries({ queryKey: [url] });
      client.setQueryData([url], updated);
      if ('result' in input && input.result === 'missing') return;
      setEdit(null);
      setEvent('COMMENT');
      dialog.current?.close();
      toast.success('result' in input ? 'Review marked as submitted.' : 'Review submitted to GitHub.');
      void client.invalidateQueries({ queryKey: ['published-review'] });
    },
    onError: error => {
      if (error.cause === 409) onChanged();
      else return client.invalidateQueries({ queryKey: [url] });
    },
  });

  const save = useSaveDraft('finish');
  const busy = send.isPending || save.isPending;
  function decide(draft: ReviewDraft, status: 'included' | 'dismissed') {
    const { id, version } = draft;
    save.mutate({ payload: JSON.stringify({ id, version, body: draft.body, status }) }, {
      onSuccess: updated => {
        if (status === 'dismissed') return;
        const next = updated.drafts.filter(d => d.status === 'included');
        // Keep the preview locked if another tab also changed the selection.
        if (next.length !== included.length + 1 || !sameSelection(included, next.filter(d => d.id !== id))) return;
        setPreview(next);
        if (!draft.anchor && current) {
          setEdit({ revision: review.revision, original: generalComments(next), body: [body, draft.body].filter(Boolean).join('\n\n') });
        }
      },
    });
  }

  function open() {
    if (hasEdits()) {
      toast.error('Save or cancel your open comment before finishing the review.');
      return;
    }
    save.reset();
    send.reset();
    setPreview(included);
    dialog.current?.showModal();
  }

  if (review.state !== 'OPEN') return null;
  return <>
    <button className={primaryActionClass + ' relative'} disabled={!!saving || !!stale || !!data.submitting} onClick={open}>
      {data.submitting ? <ProgressLabel>Submitting…</ProgressLabel> : <>Finish review ({included.length})</>}
    </button>
    <dialog id="finish-review" ref={dialog} aria-label="Finish review" onCancel={e => { if (busy) e.preventDefault(); }}
      onClose={e => { if (!e.currentTarget.open) setPreview(null); }}
      className="m-auto max-h-[92dvh] w-[min(40rem,94vw)] flex-col overflow-hidden rounded-xl border border-text-muted/50 text-sm shadow-xl backdrop:bg-black/60 open:flex">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-text-muted/40 bg-bg-secondary px-5 py-3">
        <h2 className="break-all text-lg font-semibold">Finish review on <a className="text-accent hover:underline"
          href={review.url} target="_blank" rel="noreferrer">{new URL(review.url).pathname.split('/')[2]} #{review.url.split('/').pop()}</a></h2>
        <button aria-label="Close" disabled={busy} onClick={() => dialog.current?.close()}
          className="rounded-md p-1 text-text-secondary hover:bg-hover hover:text-text"><XIcon className="size-5" /></button>
      </header>
      {!busy && (stale === 'revision' || stale === 'failed') && <StaleDiffBanner
        message={stale === 'revision' ? 'This PR has changed' : 'Could not refresh this PR'}
        onRefresh={() => {
          dialog.current?.close();
          void client.invalidateQueries({ queryKey: ['published-review'] });
        }}
      />}
      <div className="space-y-3 overflow-y-auto [scrollbar-gutter:stable_both-edges] px-5 py-4">
        <label className="block">
          <span className="font-semibold">Review summary</span>
          <textarea value={body} disabled={busy} rows={4} maxLength={65536}
            onChange={e => setEdit(e.target.value === original ? null : { revision: review.revision, original, body: e.target.value })}
            placeholder="Leave a comment"
            className="mt-2 block w-full rounded-md border border-text-muted/60 bg-bg-secondary p-3 focus:border-accent focus:outline-1 focus:outline-accent" />
        </label>
        {original && body !== original && <p className="text-xs text-text-secondary">
          General comments you change or remove will stay in Diffity as private drafts.
        </p>}
        {edit?.body && !current && <details className="text-sm">
          <summary className="cursor-pointer text-accent">
            {edit.revision === review.revision ? 'General comments changed.' : 'The PR changed.'} View your previous summary
          </summary>
          <p className="mt-1 whitespace-pre-wrap break-words">{edit.body}</p>
          {!body && <button className="mt-1 text-accent hover:underline" disabled={busy}
            onClick={() => setEdit({ revision: review.revision, original, body: edit.body })}>Use previous summary</button>}
        </details>}
        {inline.length > 0 && <details name="review-comments" open={inline.length === 1 && !pending.length} className="group/preview rounded-lg border border-border bg-bg-secondary">
          <summary className="cursor-pointer rounded-lg px-3 py-2.5 font-semibold hover:bg-hover">
            {inline.length} inline {inline.length === 1 ? 'comment' : 'comments'} selected
            <span className="float-right text-sm font-medium text-accent">
              <span className="group-open/preview:hidden">Preview</span>
              <span className="hidden group-open/preview:inline">Hide</span>
            </span>
          </summary>
          <CommentPreview drafts={inline} />
        </details>}
        {pending.length ? (
          <details name="review-comments" className="group/pending rounded-lg border border-modified/35 bg-modified/8">
            <summary className="grid cursor-pointer grid-cols-[1rem_1fr_auto] items-center gap-x-2 rounded-lg px-3 py-2 hover:bg-modified/10 [&::-webkit-details-marker]:hidden">
              <AlertCircleIcon className="size-4 text-modified" aria-hidden="true" />
              <span className="font-medium text-modified">{pending.length} agent {pending.length === 1 ? 'suggestion' : 'suggestions'} still pending</span>
              <span className="row-span-2 font-medium text-accent group-open/pending:hidden">Review</span>
              <span className="row-span-2 hidden font-medium text-accent group-open/pending:inline">Hide</span>
              <span aria-hidden="true" className="list-item list-inside list-[disclosure-closed] pl-1 leading-4 text-modified group-open/pending:list-[disclosure-open]" />
              <span className="text-xs text-text-secondary">{pending.length === 1 ? 'It won’t' : 'These won’t'} be posted to GitHub.</span>
            </summary>
            <CommentPreview drafts={pending} actions={draft => (
              <fieldset disabled={busy || !!saving || !!stale || !!changed} className="mt-2 flex flex-wrap items-center gap-2">
                <button className={primaryActionClass} onClick={() => decide(draft, 'included')}>Add to review</button>
                <button className="rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover"
                  onClick={() => decide(draft, 'dismissed')}>Dismiss</button>
                {draft.anchor && <button className="ml-auto text-xs text-accent hover:underline"
                  onClick={() => { dialog.current?.close(); onViewSuggestion(draft); }}>View in diff</button>}
              </fieldset>
            )} />
          </details>
        ) : <p className="text-xs text-text-secondary">Only the summary and selected comments will be posted to GitHub.</p>}
        <fieldset disabled={busy} className="flex flex-wrap gap-x-6 gap-y-2 border-t border-text-muted/40 pt-3">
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
        {!body.trim() && event === 'REQUEST_CHANGES' && <p>Enter a review summary.</p>}
        {review.pendingReview && <p role="alert">Finish or discard your pending GitHub review first.</p>}
        {changed && !stale && <p role="alert">Your drafts changed. Reopen the preview.</p>}
        {save.isPending && <p role="status"><ProgressLabel>Saving…</ProgressLabel></p>}
        {save.error && <p role="alert">{save.error.message}</p>}
        {send.error && send.error.cause !== 409 && (!attempt || send.error.cause !== 502) && <p role="alert">{send.error.message}</p>}
        {attempt && <div role="alert" className="space-y-2">
          <p>Couldn’t confirm delivery. <a className="text-accent underline" href={review.url} target="_blank" rel="noreferrer">Check the review on GitHub</a>.</p>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            <button className="text-accent hover:underline" disabled={busy} onClick={() => send.mutate({ attempt, result: 'posted' })}>
              It’s on GitHub · Mark submitted
            </button>
            <button className="text-accent hover:underline" disabled={busy} onClick={() => send.mutate({ attempt, result: 'missing' })}>
              It’s missing · Allow retry
            </button>
          </div>
        </div>}
      </div>
      <footer className="flex shrink-0 justify-end gap-2 border-t border-text-muted/40 bg-bg-secondary px-5 py-3 font-semibold">
        <button disabled={busy} onClick={() => dialog.current?.close()}
          className="rounded-md border border-text-muted/50 bg-bg-tertiary px-3 py-1.5 hover:bg-hover">Cancel</button>
        <button className="rounded-md bg-accent px-4 py-1.5 text-bg hover:bg-accent-hover disabled:opacity-50"
          disabled={!!blocked || busy || !!attempt || !!data.submitting}
          onClick={() => send.mutate({ event, body, drafts: preview!.map(({ id, version }) => ({ id, version })) })}>
          {send.isPending || data.submitting ? <ProgressLabel>{attempt ? 'Saving…' : 'Submitting…'}</ProgressLabel> : 'Submit review'}
        </button>
      </footer>
    </dialog>
  </>;
}
