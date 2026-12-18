import { createContext, useContext, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import type { PublishedAction, PublishedReview, PublishedThread } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { ChevronDownIcon } from '../icons/chevron-down-icon';
import { AgentAnswers } from './pr-agent-review';
import { UnconfirmedDelivery, canAddress, conversationVersion, addressReview, answersUrl, reviewDraftsEnabled, agentMessage, defaultRequest, sendAgent, type Lines } from '../../lib/pr-agent';
import { reviewHost } from '../../hooks/use-review-host';
import { CommentEditor } from './comment-form';
import { commentLineLabel } from './comment-form-row';
import { CommentBubble } from './comment-bubble';
import { DEFAULT_AUTHOR, type Comment } from './types';
import { useCommentDraftState } from './comment-drafts';

export const ReviewContext = createContext<PublishedReview | null>(null);
const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';
const primary = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50';
type Mode = 'agent' | 'github' | null;
type Action = 'agent' | 'github' | 'resolve' | 'unresolve';
export interface Receipt extends Comment { status: 'sent' | 'queued' | 'unconfirmed' }

export function postGitHubAction(review: PublishedReview, action: PublishedAction) {
  return apiFetch('/api/github/published-review?' + new URLSearchParams({ pr: review.url }), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'github' },
    body: JSON.stringify({ head: review.head, base: review.base, action }),
  });
}

function PrivateAnswer({ summary, earlier }: { summary: string; earlier?: boolean }) {
  return <div className="rounded-md bg-bg-secondary p-3 text-sm">
    <strong className="text-xs">Workspace agent · Private{earlier && ' · Earlier conversation'}</strong>
    <p className="mt-1 whitespace-pre-wrap break-words">{summary}</p>
  </div>;
}

export function PrivateReceipt({ note }: { note: Receipt }) {
  const host = reviewHost();
  const answer = useContext(AgentAnswers)?.get(note.id);
  const uncertain = note.status === 'unconfirmed' && !answer?.confirmed;
  const label = uncertain ? 'Delivery unconfirmed. Check the agent before sending again.'
    : note.status === 'queued' ? 'Queued for workspace agent' : 'Sent to workspace agent';
  return <div role="status" className="rounded-lg bg-bg-tertiary">
    <CommentBubble comment={note} />
    <p role={uncertain ? 'alert' : undefined} className="px-4 pb-2 text-xs text-text-secondary">{label}
      {host && <button className="ml-2 text-accent" onClick={() =>
        window.parent.postMessage({ source: 'diffity', kind: 'open-agent' }, host.origin)}>Open agent</button>}</p>
    {answer?.summary && <PrivateAnswer summary={answer.summary} />}
  </div>;
}

export function PrActions({ thread, lines, quote, setQuote, onSent, onCancel }: {
  thread?: PublishedThread; lines?: Lines; quote?: string | null; setQuote?: (text: string | null) => void;
  onSent?: (note: Receipt) => void; onCancel?: () => void;
}) {
  const review = useContext(ReviewContext)!;
  const agent = !!reviewHost() && new URLSearchParams(location.search).get('workspaceAgent') === '1';
  const key = JSON.stringify(['review-action', review.url, review.revision, thread?.url ?? lines ?? 'general']);
  const version = thread && conversationVersion(thread);
  const receiptKey = JSON.stringify([key, version]);
  const initialMode = lines ? (agent ? 'agent' : 'github') : null;
  const [mode, setMode] = useCommentDraftState<Mode>(key + ':mode', initialMode);
  const [draft, setDraft] = useCommentDraftState(key + ':draft', '');
  const [receipt, setReceipt] = useState<{ key: string; note: Receipt } | null>(() => {
    try { return JSON.parse(sessionStorage.getItem(receiptKey) ?? 'null'); } catch { return null; }
  });
  const sent = receipt?.key === receiptKey ? receipt.note : null;
  const client = useQueryClient();
  const [publicStatus, setPublicStatus] = useState('');
  const answers = useContext(AgentAnswers);
  const previous = answers?.get(thread?.url ?? '');
  const answer = previous?.version === version ? previous : undefined;
  const canSend = reviewDraftsEnabled() ? answers && !answer?.confirmed : !sent;
  const mutationKey = ['published-action', key];
  const pending = useIsMutating({ mutationKey }) > 0;
  const bulkKey = ['address-all', answersUrl(review)];
  const sendingAll = useIsMutating({ mutationKey: bulkKey }) > 0;
  const mutation = useMutation({
    meta: { threadPr: thread && review.url },
    mutationKey, retry: false,
    mutationFn: async (kind: Action) => {
      setPublicStatus('');
      if (kind === 'agent') {
        if (thread && client.isMutating({ mutationKey: bulkKey })) return;
        const text = draft.trim() || defaultRequest;
        let delivery: { status: Receipt['status']; id: string };
        try {
          delivery = reviewDraftsEnabled()
            ? await addressReview(review, thread ? [thread] : lines!, draft.trim())
                .finally(() => client.invalidateQueries({ queryKey: [answersUrl(review)] }))
            : { id: crypto.randomUUID(), status: await sendAgent(review, agentMessage(review, (thread ?? lines)!, text)) };
        } catch (error) {
          if (!(error instanceof UnconfirmedDelivery) || !error.request) throw error;
          delivery = { id: error.request, status: 'unconfirmed' };
        }
        const note = { ...delivery, author: DEFAULT_AUTHOR, body: text, createdAt: new Date().toISOString() };
        const receipt = { key: receiptKey, note };
        if (thread) { try { sessionStorage.setItem(receiptKey, JSON.stringify(receipt)); } catch {} }
        setReceipt(receipt);
        onSent?.(note);
      } else {
        const body = (quote ?? draft).trim();
        let action: PublishedAction;
        if (kind === 'resolve' || kind === 'unresolve') action = { kind, thread: thread!.id! };
        else if (thread?.id) action = { kind: 'reply', thread: thread.id, body };
        else if (lines) action = { kind: 'line', body, path: lines.path, side: lines.side === 'old' ? 'LEFT' : 'RIGHT', start: lines.start, end: lines.end };
        else action = { kind: 'comment', body };
        await postGitHubAction(review, action);
        setPublicStatus({ resolve: 'Resolved on GitHub', unresolve: 'Unresolved on GitHub', github: 'Posted on GitHub' }[kind]);
        if (lines) onCancel?.();
        void client.invalidateQueries({ queryKey: ['published-review', review.url] });
      }
      resetComposer();
    },
  });
  function submit(kind: Action) {
    if (!client.isMutating({ mutationKey })) mutation.mutate(kind);
  }
  const current = quote != null ? 'github' : mode;
  const reply = thread ? 'Reply on GitHub' : 'Post to GitHub';
  function resetComposer() {
    if (quote != null) return setQuote?.(null);
    setMode(initialMode);
    setDraft('');
  }
  function cancel() {
    resetComposer();
    onCancel?.();
  }
  const status = <>
    {pending && <p role="status" className="text-xs">Sending…</p>}
    {mutation.error && <p role="alert" className="text-xs text-deleted">{mutation.error.message}</p>}
    {publicStatus && <p role="status" className="text-xs">{publicStatus}</p>}
  </>;
  if (lines && current) {
    return <fieldset disabled={pending} className="min-w-0 space-y-2">
      <CommentEditor
        key={current}
        autoFocus
        maxLength={65536}
        lineLabel={commentLineLabel(lines.start, lines.end)}
        ariaLabel={current === 'agent' ? 'Instructions for workspace agent' : reply}
        placeholder={current === 'agent' ? 'Ask your workspace agent privately' : 'Leave a comment on GitHub'}
        submitLabel={current === 'agent' ? 'Send to agent' : reply}
        body={draft}
        onChange={setDraft}
        onSubmit={() => submit(current)}
        onCancel={cancel}
      >
        {agent && !draft.trim() && (
          <button className={secondary} onClick={() => setMode(current === 'agent' ? 'github' : 'agent')}>
            {current === 'agent' ? 'Write on GitHub instead' : 'Ask agent privately'}
          </button>
        )}
      </CommentEditor>
      {status}
    </fieldset>;
  }
  return <fieldset disabled={pending || (sendingAll && current === 'agent')} className="min-w-0 space-y-2">
    {sent && thread && <PrivateReceipt note={answer?.confirmed && sent.status === 'unconfirmed'
      ? { ...sent, status: 'sent' } : sent} />}
    {answer && !answer.summary && !sent && <p className="text-xs text-text-secondary">
      {answer.confirmed ? 'Waiting for workspace agent' : 'Delivery unconfirmed. Check the agent before sending again.'}
    </p>}
    {previous?.summary && <PrivateAnswer summary={previous.summary} earlier={!answer} />}
    {current && <label className="block text-xs font-medium">{current === 'agent' ? 'Private instructions for your workspace agent' : thread && !thread.id ? 'Reply in the PR conversation on GitHub' : reply}
      <textarea autoFocus aria-label={current === 'agent' ? 'Instructions for workspace agent' : reply} rows={3} maxLength={65536}
        value={quote ?? draft} onChange={e => { if (quote != null) setQuote?.(e.target.value); else setDraft(e.target.value); }}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if ((quote ?? draft).trim() || (current === 'agent' && thread)) submit(current);
          }
        }} className="mt-1 block w-full rounded border border-border bg-bg p-2 text-sm font-normal" />
    </label>}
    <div className="flex flex-wrap gap-2">
      {current ? <>
        <button className={primary} disabled={!(quote ?? draft).trim() && !(current === 'agent' && thread)}
          onClick={() => submit(current)}>{current === 'agent' ? 'Send to agent' : reply}</button>
        <button className={secondary} onClick={cancel}>Cancel</button>
      </> : <>
        {thread && agent && canAddress(thread) && canSend && <div className="flex">
          <button disabled={sendingAll} className={primary + ' rounded-r-none'} onClick={() => submit('agent')}>Address with agent</button>
          <button className={primary + ' group/instructions relative rounded-l-none border-l border-white/40'}
            aria-label="Add instructions" disabled={sendingAll} onClick={() => setMode('agent')}>
            <ChevronDownIcon />
            <span aria-hidden="true" className="pointer-events-none invisible absolute top-full left-1/2 z-30 mt-1 w-max -translate-x-1/2 rounded border border-border bg-bg-secondary px-2 py-1 text-xs text-text shadow-md group-hover/instructions:visible group-focus-visible/instructions:visible">
              Add instructions
            </span>
          </button>
        </div>}
        {(!thread?.id || thread.viewerCanReply) && <button className={secondary} onClick={() => setMode('github')}>{reply}</button>}
        {thread?.id && thread.viewerCanResolve && !thread.isResolved && <button className={secondary} onClick={() => submit('resolve')}>Resolve on GitHub</button>}
        {thread?.id && thread.viewerCanUnresolve && thread.isResolved && <button className={secondary} onClick={() => submit('unresolve')}>Unresolve on GitHub</button>}
      </>}
    </div>
    {status}
  </fieldset>;
}
