import { createContext, useContext } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublishedReview, ReviewDraft, ReviewDrafts } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { primaryActionClass } from './agent-actions';
import { CommentCard } from './comment-bubble';
import { useCommentDraftState } from './comment-drafts';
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

const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';

export type LineReceipt = { anchor: Lines; note: Receipt; replies?: Receipt[] };

export function Discussion({ notes }: { notes?: LineReceipt[] }) {
  const answers = useContext(AgentAnswers);
  return notes?.map(({ anchor, note, replies }) => {
    const latest = answers?.get(replies?.at(-1)?.id ?? note.id);
    return <div key={note.id} className="space-y-2">
      <PrivateConversation lines={anchor} note={note} replies={replies} />
      <DraftCard lines={anchor.start ? anchor : undefined} answer={{ id: note.id, body: latest?.summary ?? '' }} />
    </div>;
  });
}

const general: Lines = { file: GENERAL_THREAD_FILE_PATH, path: GENERAL_THREAD_FILE_PATH, side: 'new', start: 0, end: 0, snippet: '' };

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
  const [edit, setEdit] = useCommentDraftState<{ body: string; version?: number } | null>(key + ':draft', null);
  const [asking, setAsking] = useCommentDraftState(key + ':asking', false);
  const mutationKey = ['save-draft', url, key];
  const save = useMutation({
    mutationKey, scope: { id: url }, retry: false,
    mutationFn: (input: { body: string; status: ReviewDraft['status'] }) =>
      apiFetch<ReviewDrafts>(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'drafts' },
        body: JSON.stringify(draft ? { ...input, id: draft.id, version: draft.version } : { body: input.body, anchor: lines }),
      }),
    onSuccess: async data => {
      await client.cancelQueries({ queryKey: [url] });
      client.setQueryData([url], data);
      setEdit(null);
      onCancel?.();
    },
    onError: () => client.invalidateQueries({ queryKey: [url] }),
  });
  const busy = save.isPending || !!stale;
  function submit(status: ReviewDraft['status'], body = draft!.body) {
    if (!busy && !client.isMutating({ mutationKey })) save.mutate({ body, status });
  }
  const error = save.error && <p role="alert" className="text-xs text-deleted">{save.error.message}</p>;
  if (answer && !edit) {
    return answer.body ? <button className={secondary} onClick={() => setEdit({ body: answer.body })}>Draft from answer</button> : null;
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
        saving={save.isPending} submitDisabled={busy || changed}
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
    <button className={secondary} onClick={() => setEdit({ body: '' })}>Add general comment</button>{ask}
  </div>;
  const { status, source, anchor } = draft;
  const included = status === 'included';
  return <div data-unresolved-thread={status !== 'dismissed' ? '' : undefined} className="rounded-lg border border-border text-left font-sans">
    <CommentCard author={source === 'agent' ? { name: 'Workspace agent', type: 'agent' } : DEFAULT_AUTHOR}
      header={<span className="text-xs text-text-secondary">
        {included ? 'Included in review' : status === 'dismissed' ? 'Dismissed' : 'Private draft'}
        {anchor && <> · {!lines && anchor.path + ' · '}{anchor.side === 'old' ? 'L' : 'R'}{anchor.start}{anchor.end !== anchor.start && '–' + anchor.end}</>}
      </span>}>
      <div className="break-words"><MarkdownContent content={draft.body} /></div>
      <fieldset disabled={busy || asking} className="mt-2 flex flex-wrap items-center gap-2">
        {status === 'dismissed' ? <button className={secondary} onClick={() => submit('pending')}>Restore</button> : <>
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
    <Discussion notes={notes} />
    {question}
  </div>;
}
