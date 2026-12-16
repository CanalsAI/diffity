import { createContext, useContext, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useRevalidator } from 'react-router';
import type { PublishedAction, PublishedReview, PublishedThread } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { ChevronDownIcon } from '../icons/chevron-down-icon';
import { AgentAnswers, type Answer } from './pr-agent-review';
import { UnconfirmedDelivery, canAddress, conversationVersion, addressReview, answersUrl, privateAction, reviewDraftsEnabled, agentMessage, defaultRequest, sendAgent, type Lines } from '../../lib/pr-agent';
import { reviewHost } from '../../hooks/use-review-host';
import { CommentEditor } from './comment-form';
import { commentLineLabel } from './comment-form-row';
import { CommentBubble } from './comment-bubble';
import { DEFAULT_AUTHOR, type Comment } from './types';
import { useCommentDraftState } from './comment-drafts';

export const ReviewContext = createContext<PublishedReview | null>(null);
const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';
const primary = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50';
type Action = 'agent' | 'github' | 'resolve' | 'reply-resolve' | 'dismiss';
type Mode = 'agent' | 'github' | null;
export interface Receipt extends Comment { status: 'sent' | 'queued' | 'unconfirmed' }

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
  const key = JSON.stringify(['review-action', review.url, review.base, review.head, thread?.url ?? lines ?? 'general']);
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
  const { revalidate } = useRevalidator();
  const [publicStatus, setPublicStatus] = useState('');
  const answers = useContext(AgentAnswers);
  const previous = answers?.get(thread?.url ?? '');
  const answer = previous?.version === version ? previous : undefined;
  const canSend = reviewDraftsEnabled() ? answers && !answer?.confirmed : !sent;
  const storage = answer && JSON.stringify(['pr-suggestion', answer.request, answer.thread]);
  const [dismissed, setDismissed] = useState('');
  const canResolve = thread?.id && thread.viewerCanResolve && !thread.isResolved;
  const suggestion = answer?.suggestion && dismissed !== answer.request && !thread?.isResolved &&
    (!thread?.id || thread.viewerCanReply) ? answer.suggestion : null;
  const [edit, setEdit] = useCommentDraftState<{ version?: string; text: string } | null>(key + ':edit', null);
  const suggested = !!suggestion && !mode && quote == null;
  const current = quote != null || suggested ? 'github' : mode;
  let replyDraft = edit && edit.version === version ? edit.text : suggestion;
  if (storage && suggestion && (!edit || edit.version !== version)) {
    try { replyDraft = sessionStorage.getItem(storage) ?? suggestion; } catch {}
  }
  const text = suggested ? replyDraft! : quote ?? draft;
  async function dismiss(posted = false) {
    if (!answer || !storage) return;
    if (!posted) await privateAction(review, { dismiss: answer.request, thread: answer.thread });
    try {
      sessionStorage.removeItem(storage);
    } catch {}
    client.setQueryData<Answer[]>([answersUrl(review)], rows => rows?.map(row =>
      row.request === answer.request && row.thread === answer.thread ? { ...row, suggestion: null } : row));
    setDismissed(answer.request);
    setEdit(null);
    void client.invalidateQueries({ queryKey: [answersUrl(review)] });
  }
  function publish(action: PublishedAction) {
    const draft = suggested && answer && action.kind !== 'resolve'
      ? { request: answer.request, thread: answer.thread } : undefined;
    return apiFetch<void>('/api/github/published-review?' + new URLSearchParams({ pr: review.url }), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'github' },
      body: JSON.stringify({ head: review.head, base: review.base, action, draft }),
    });
  }
  const mutationKey = ['published-action', key];
  const pending = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey, retry: false,
    onError: () => {
      if (suggested) void client.invalidateQueries({ queryKey: [answersUrl(review)] });
    },
    mutationFn: async (kind: Action) => {
      if (kind === 'dismiss') return dismiss();
      if (kind === 'agent') {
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
        const body = text.trim();
        let action: PublishedAction;
        if (kind === 'resolve') action = { kind, thread: thread!.id! };
        else if (thread?.id) action = { kind: 'reply', thread: thread.id, body };
        else if (lines) action = { kind: 'line', body, path: lines.path, side: lines.side === 'old' ? 'LEFT' : 'RIGHT', start: lines.start, end: lines.end };
        else action = { kind: 'comment', body };
        await publish(action);
        setPublicStatus(kind === 'resolve' ? 'Resolved on GitHub' : 'Posted on GitHub');
        if (suggested) await dismiss(true);
        if (kind === 'reply-resolve') {
          try {
            await publish({ kind: 'resolve', thread: thread!.id! });
            setPublicStatus('Replied and resolved on GitHub');
          } catch {
            setPublicStatus('Reply posted. Resolution failed. Retry with Resolve on GitHub.');
          }
        }
        if (lines) onCancel?.();
        void revalidate();
      }
      resetComposer();
    },
  });
  function submit(kind: Action) {
    if (!client.isMutating({ mutationKey })) mutation.mutate(kind);
  }
  const reply = thread ? 'Reply on GitHub' : 'Post to GitHub';
  const replyLabel = thread && !thread.id ? 'Reply in the PR conversation on GitHub' : reply;
  const label = suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Private instructions for your workspace agent' : replyLabel;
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
  return <fieldset disabled={pending} className="min-w-0 space-y-2">
    {sent && thread && <PrivateReceipt note={answer?.confirmed && sent.status === 'unconfirmed'
      ? { ...sent, status: 'sent' } : sent} />}
    {answer && !answer.summary && !sent && <p className="text-xs text-text-secondary">
      {answer.confirmed ? 'Waiting for workspace agent' : 'Delivery unconfirmed. Check the agent before sending again.'}
    </p>}
    {previous?.summary && <PrivateAnswer summary={previous.summary} earlier={!answer} />}
    {current && <label className="block text-xs font-medium">{label}
      <textarea autoFocus={!suggested} aria-label={suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Instructions for workspace agent' : reply} rows={3} maxLength={65536}
        value={text} onChange={e => {
          if (suggested && storage) {
            setEdit({ version, text: e.target.value });
            try { sessionStorage.setItem(storage, e.target.value); } catch {}
          }
          else if (quote != null) setQuote?.(e.target.value);
          else setDraft(e.target.value);
        }}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (text.trim() || (current === 'agent' && thread)) submit(current);
          }
        }} className="mt-1 block w-full rounded border border-border bg-bg p-2 text-sm font-normal" />
    </label>}
    <div className="flex flex-wrap gap-2">
      {current ? <>
        <button className={primary + (suggested && canResolve ? ' rounded-r-none' : '')} disabled={!text.trim() && !(current === 'agent' && thread)}
          onClick={() => submit(current)}>{current === 'agent' ? 'Send to agent' : reply}</button>
        {suggested && canResolve && <details className="relative -ml-2">
          <summary aria-label="More reply options" className={primary + ' cursor-pointer list-none rounded-l-none border-l border-white/40'}><ChevronDownIcon /></summary>
          <button className={secondary + ' absolute bottom-full right-0 z-10 whitespace-nowrap bg-bg'} disabled={!text.trim()}
            onClick={() => submit('reply-resolve')}>Reply and resolve</button>
        </details>}
        {suggested ? <button className={secondary} onClick={() => submit('dismiss')}>Dismiss</button>
          : <button className={secondary} onClick={cancel}>Cancel</button>}
      </> : <>
        {thread && agent && canAddress(thread) && canSend && <div className="flex">
          <button className={primary + ' rounded-r-none'} onClick={() => submit('agent')}>Address with agent</button>
          <button className={primary + ' group/instructions relative rounded-l-none border-l border-white/40'}
            aria-label="Add instructions" onClick={() => setMode('agent')}>
            <ChevronDownIcon />
            <span aria-hidden="true" className="pointer-events-none invisible absolute top-full left-1/2 z-30 mt-1 w-max -translate-x-1/2 rounded border border-border bg-bg-secondary px-2 py-1 text-xs text-text shadow-md group-hover/instructions:visible group-focus-visible/instructions:visible">
              Add instructions
            </span>
          </button>
        </div>}
        {(!thread?.id || thread.viewerCanReply) && <button className={secondary} onClick={() => setMode('github')}>{reply}</button>}
        {canResolve && <button className={secondary} onClick={() => submit('resolve')}>Resolve on GitHub</button>}
      </>}
    </div>
    {status}
  </fieldset>;
}
