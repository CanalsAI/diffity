import { createContext, useContext, useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublishedReview, ReviewDraft, ReviewDrafts } from '@diffity/github';
import type { PreviousDraft } from '../../lib/pr-review';
import { apiFetch } from '../../lib/api';
import { primaryActionClass } from './agent-actions';
import { CommentCard } from './comment-bubble';
import { CommentDraftContext, useCommentDraftState } from './comment-drafts';
import { CommentEditor } from './comment-form';
import { commentLineLabel } from './comment-form-row';
import { AgentAnswers, ReviewStale } from './pr-agent-review';
import { DEFAULT_AUTHOR, GENERAL_THREAD_FILE_PATH } from './types';
import { reviewerAgentEnabled, type Lines } from '../../lib/pr-agent';
import { PrActions, PrivateConversation, type Receipt } from './pr-actions';
import { MarkdownContent } from '../layout/markdown-content';

export const DraftsUrl = createContext<string | null>(null);

export function useReviewDrafts(review: PublishedReview, enabled: boolean, hidden: boolean) {
  const url = '/api/github/published-review?' + new URLSearchParams({ pr: review.url, drafts: review.revision });
  const { data, error } = useQuery({
    queryKey: [url], queryFn: ({ signal }) => apiFetch<ReviewDrafts>(url, { signal }),
    enabled: enabled && !hidden, retry: false,
    refetchInterval: ({ state }) => state.data?.run && !state.data.run.complete ? 1000 : 5000,
  });
  return { url: enabled ? url : null, data: enabled ? data : undefined, error: enabled && error };
}

function earlierStatus(status: PreviousDraft['status']) {
  return status === 'included' ? 'Previously included' : status === 'pending' ? 'Pending review' : 'Dismissed';
}

export function EarlierDraftCard({ draft }: { draft: PreviousDraft }) {
  const { id, source, head, anchor, body, status, current } = draft;
  const location = draft.checking ? 'Checking location…' : draft.retry ? 'Couldn’t check location'
    : anchor && !current ? 'Outdated' : 'Earlier revision';
  return <div data-thread-id={current ? id : undefined} data-unresolved-thread={current ? '' : undefined}>
    <CommentCard author={source === 'agent' ? { name: 'Workspace agent', type: 'agent' } : DEFAULT_AUTHOR}
      header={<span className="break-all text-xs text-text-secondary">
        <span className="whitespace-nowrap rounded-full bg-hover px-2 py-0.5 font-medium text-text">{earlierStatus(status)}</span>
        {status !== 'dismissed' && <> · <span className="whitespace-nowrap">{location}</span></>}
        {draft.retry && <button className="ml-1 text-accent hover:underline" onClick={() => draft.retry?.()}>Retry</button>}
        {head && ' · ' + head.slice(0, 7)}
        {anchor && !current && <> · {anchor.path} · {anchor.side === 'old' ? 'L' : 'R'}{anchor.start}{anchor.start !== anchor.end && '–' + anchor.end}</>}
      </span>}>
      {!current && anchor?.snippet && <pre className="mb-2 max-h-40 overflow-auto rounded bg-bg-secondary p-2 text-xs">{anchor.snippet}</pre>}
      <MarkdownContent content={body} />
    </CommentCard>
  </div>;
}

export function EarlierDrafts({ drafts, error, onRetry, onJump }: {
  drafts?: PreviousDraft[];
  error: Error | null;
  onRetry: () => void;
  onJump: (path: string, id: string) => void;
}) {
  const [showDismissed, setShowDismissed] = useState(false);
  const dismissed = drafts?.filter(d => d.status === 'dismissed') ?? [];
  return <>
    {error && <p role="alert" className="text-sm">{error.message}{' '}
      <button className="text-accent hover:underline" onClick={onRetry}>Retry</button>
    </p>}
    {!drafts && !error && <p role="status">Loading drafts…</p>}
    <p className="text-xs text-text-secondary">These drafts are read-only and excluded from this review.</p>
    {drafts?.map(draft => {
      const { anchor, current, id } = draft;
      if (draft.status === 'dismissed') return null;
      if (!current || !anchor) return <EarlierDraftCard key={id} draft={draft} />;
      return <button key={id} onClick={() => onJump(current.path, id)}
        className="block w-full truncate rounded border border-border p-2 text-left text-sm hover:bg-hover">
        <span className="text-accent">{current.path}:{anchor.side === 'old' && 'L'}{current.end} ↗</span>{' '}
        <span className="text-xs text-text-secondary">{earlierStatus(draft.status)} · </span>{draft.body}
      </button>;
    })}
    {dismissed.length > 0 && <details className="space-y-2" onToggle={e => setShowDismissed(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm">Dismissed ({dismissed.length})</summary>
      {showDismissed && dismissed.map(draft => <EarlierDraftCard key={draft.id} draft={draft} />)}
    </details>}
  </>;
}

const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';

export type LineReceipt = { anchor: Lines; note: Receipt; replies?: Receipt[] };

export function Discussion({ notes, draft }: { notes?: LineReceipt[]; draft?: ReviewDraft }) {
  const answers = useContext(AgentAnswers);
  return notes?.map(({ anchor, note, replies }) => {
    const latest = answers?.get(replies?.at(-1)?.id ?? note.id);
    return <div key={note.id} className="space-y-2">
      <PrivateConversation lines={draft ? { ...anchor, reviewer: { finding: { id: draft.id, body: draft.body } } } : anchor}
        note={note} replies={replies} />
      <DraftCard lines={anchor.start ? anchor : undefined} answer={{ id: note.id, body: latest?.summary ?? '' }} />
    </div>;
  });
}

export const general: Lines = { file: GENERAL_THREAD_FILE_PATH, path: GENERAL_THREAD_FILE_PATH, side: 'new', start: 0, end: 0, snippet: '' };

export function useAsking(key: string) {
  const drafts = useContext(CommentDraftContext)!;
  const [asking, setAsking] = useCommentDraftState(key, false);
  return [drafts.has(key) && asking, setAsking] as const;
}

type DraftEdit = { body: string; version?: number };

export function useSaveDraft(key: string, onSaved?: (submitted: DraftEdit) => void) {
  const url = useContext(DraftsUrl)!;
  const client = useQueryClient();
  const mutationKey = ['save-draft', url, key];
  return useMutation({
    mutationKey, scope: { id: url }, retry: false,
    mutationFn: ({ payload }: { payload: string; submitted?: DraftEdit | null }) =>
      apiFetch<ReviewDrafts>(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'drafts' },
        body: payload,
      }),
    onSuccess: async (data, { submitted }) => {
      await client.cancelQueries({ queryKey: [url] });
      client.setQueryData([url], data);
      if (submitted) onSaved?.(submitted);
    },
    onError: () => client.invalidateQueries({ queryKey: [url] }),
  });
}

export function DraftCard({ draft, lines, onCancel, textareaRef, notes, answer }: {
  answer?: { id: string; body: string };
  notes?: LineReceipt[];
  draft?: ReviewDraft;
  lines?: Lines;
  onCancel?: () => void;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const url = useContext(DraftsUrl)!;
  const stale = useContext(ReviewStale);
  const client = useQueryClient();
  const key = draft ? 'finding:' + draft.id : answer ? 'answer:' + answer.id : lines ? 'line:' + lines.path : 'general';
  const drafts = useContext(CommentDraftContext)!;
  const draftKey = key + ':draft';
  const [localEdit, setEdit] = useCommentDraftState<DraftEdit | null>(draftKey, null);
  // A save can finish on a previous instance after this editor remounts.
  const edit = drafts.has(draftKey) ? localEdit : null;
  const [asking, setAsking] = useAsking(key + ':asking');
  const save = useSaveDraft(key, submitted => {
    if (drafts.get(draftKey) !== submitted) return;
    setEdit(null);
    onCancel?.();
  });
  const mutationKey = ['save-draft', url, key];
  const saving = useIsMutating({ mutationKey }) > 0;
  // Let the reviewer save an in-progress private draft before switching revisions.
  const busy = saving || !!draft?.locked || (!!stale && !(stale === 'revision' && edit));
  function submit(status: ReviewDraft['status'], body = draft!.body) {
    if (busy || client.isMutating({ mutationKey })) return;
    // Capture the version with the text before the write queues behind other drafts.
    const payload = draft ? { body, status, id: draft.id, version: draft.version }
      : { body, anchor: lines && { path: lines.path, side: lines.side, start: lines.start, end: lines.end, snippet: lines.snippet } };
    save.mutate({ payload: JSON.stringify(payload), submitted: edit });
  }
  const error = save.error && <p role="alert" className="text-xs text-deleted">{save.error.message}</p>;
  if (answer && !edit) {
    return answer.body ? <button className={secondary} disabled={busy} onClick={() => setEdit({ body: answer.body })}>Draft from answer</button> : null;
  }
  const ask = !answer && reviewerAgentEnabled() && (!draft?.anchor || lines) && !asking &&
    <button className={secondary} disabled={busy} onClick={() => setAsking(true)}>Ask agent privately</button>;
  const question = asking && <PrActions lines={{ ...(lines ?? general), reviewer: {
    finding: draft && { id: draft.id, body: draft.body },
  } }} textareaRef={textareaRef} onCancel={() => setAsking(false)} onSent={() => { setEdit(null); setAsking(false); onCancel?.(); }} />;
  if (!draft && asking) return question;
  if (edit || (!draft && lines)) {
    const changed = draft && edit?.version !== draft.version;
    return <>
      <CommentEditor autoFocus textareaRef={textareaRef} maxLength={65536} body={edit?.body ?? ''}
        saving={saving} submitDisabled={busy || changed}
        lineLabel={lines ? commentLineLabel(lines.start, lines.end) : 'Private review draft'}
        placeholder="Write a review comment" submitLabel={draft ? 'Save changes' : 'Add to review'}
        onChange={body => setEdit({ body, version: edit?.version })}
        onSubmit={body => submit(draft?.status ?? 'included', body)}
        onCancel={() => { setEdit(null); save.reset(); onCancel?.(); }}>
        {!draft && lines && !edit?.body && ask}
      </CommentEditor>
      {changed && <p role="alert">This draft changed elsewhere. Copy your text before canceling.</p>}
      {error}
    </>;
  }
  if (!draft) return <div className="flex gap-2">
    <button className={secondary} disabled={busy} onClick={() => setEdit({ body: '' })}>Add general comment</button>{ask}
  </div>;
  const { status, source, anchor } = draft;
  const included = status === 'included';
  return <div data-thread-id={draft.id} data-unresolved-thread={status !== 'dismissed' ? '' : undefined}
    className="rounded-lg border border-border text-left font-sans [&.flash-thread]:animate-[flash-thread_1.5s_ease-out]">
    <CommentCard author={source === 'agent' ? { name: 'Workspace agent', type: 'agent' } : DEFAULT_AUTHOR}
      header={<span className="text-xs text-text-secondary">
        {draft.locked ? 'Pending submission' : included ? 'Included in review' : status === 'dismissed' ? 'Dismissed' : 'Private draft'}
        {anchor && <> · {!lines && anchor.path + ' · '}{anchor.side === 'old' ? 'L' : 'R'}{anchor.start}{anchor.end !== anchor.start && '–' + anchor.end}</>}
      </span>}>
      <div className="break-words"><MarkdownContent content={draft.body} /></div>
      <fieldset disabled={busy || asking} className="mt-2 flex flex-wrap items-center gap-2">
        {status === 'dismissed' ? <button className={secondary} onClick={() => submit(draft.restoreStatus ?? 'pending')}>Restore</button> : <>
          <button className={included ? secondary : primaryActionClass} onClick={() => submit(included ? 'pending' : 'included')}>
            {included ? 'Remove from review' : 'Add to review'}
          </button>
          {ask}
          <button className={secondary} onClick={() => setEdit({ body: draft.body, version: draft.version })}>Edit</button>
          <button className={secondary} onClick={() => submit('dismissed')}>Dismiss</button>
        </>}
      </fieldset>
      {error}
    </CommentCard>
    <Discussion notes={notes} draft={draft} />
    {question}
  </div>;
}
