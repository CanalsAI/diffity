import { createContext, useContext, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useRevalidator } from 'react-router';
import type { PublishedAction, PublishedReview, PublishedThread } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { AgentAnswers } from './pr-agent-review';
import { ChevronDownIcon } from '../icons/chevron-down-icon';
import { addressThreads, answersUrl, privateAction, reviewDraftsEnabled, agentMessage, defaultRequest, sendAgent, type Lines } from '../../lib/pr-agent';
import { reviewHost } from '../../hooks/use-review-host';
import { CommentBubble } from './comment-bubble';
import { DEFAULT_AUTHOR, type Comment } from './types';
import { useCommentDraftState } from './comment-drafts';

export const ReviewContext = createContext<PublishedReview | null>(null);
const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';
const primary = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50';
type Action = 'agent' | 'github' | 'resolve' | 'reply-resolve' | 'dismiss';
type Mode = 'agent' | 'github' | null;
export interface Receipt extends Comment { status: 'sent' | 'queued' }

export function PrivateReceipt({ note }: { note: Receipt }) {
  const host = reviewHost();
  return <div role="status" className="rounded-lg bg-bg-tertiary">
    <CommentBubble comment={note} />
    <p className="px-4 pb-2 text-xs text-text-secondary">{note.status === 'sent' ? 'Sent to workspace agent' : 'Queued for workspace agent'}
      {host && <button className="ml-2 text-accent" onClick={() =>
        window.parent.postMessage({ source: 'diffity', kind: 'open-agent' }, host.origin)}>Open agent</button>}</p>
  </div>;
}

export function PrActions({ thread, lines, quote, clearQuote, onSent, onCancel }: {
  thread?: PublishedThread; lines?: Lines; quote?: string | null; clearQuote?: () => void;
  onSent?: (note: Receipt) => void; onCancel?: () => void;
}) {
  const review = useContext(ReviewContext)!;
  const agent = !!reviewHost() && new URLSearchParams(location.search).get('workspaceAgent') === '1';
  const key = JSON.stringify(['review-action', review.url, review.base, review.head, thread?.url ?? lines ?? 'general']);
  const initialMode = lines ? (agent ? 'agent' : 'github') : null;
  const [mode, setMode] = useCommentDraftState<Mode>(key + ':mode', initialMode);
  const [draft, setDraft] = useCommentDraftState(key + ':draft', '');
  const [sent, setSent] = useState<Receipt | null>(() => {
    try { return JSON.parse(sessionStorage.getItem(key) ?? 'null'); } catch { return null; }
  });
  const client = useQueryClient();
  const { revalidate } = useRevalidator();
  const [publicStatus, setPublicStatus] = useState('');
  const answer = useContext(AgentAnswers).get(thread?.url ?? '');
  const [dismissed, setDismissed] = useState('');
  const canResolve = thread?.id && thread.viewerCanResolve && !thread.isResolved;
  const suggestion = answer?.suggestion && dismissed !== answer.request && !thread?.isResolved &&
    (!thread?.id || thread.viewerCanReply) ? answer.suggestion : null;
  const [edit, setEdit] = useCommentDraftState<{ request: string; text: string } | null>(key + ':edit', null);
  const suggested = !!suggestion && !mode && quote == null;
  const current = quote != null || suggested ? 'github' : mode;
  const replyDraft = edit && edit.request === answer?.request ? edit.text : suggestion;
  const text = suggested ? replyDraft! : quote ?? draft;
  async function dismiss() {
    if (!answer) return;
    await privateAction(review, { dismiss: answer.request, thread: answer.thread });
    setDismissed(answer.request);
    setEdit(null);
    void client.invalidateQueries({ queryKey: [answersUrl(review)] });
  }
  function publish(action: PublishedAction) {
    return apiFetch('/api/github/published-review?' + new URLSearchParams({ pr: review.url }), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'github' },
      body: JSON.stringify({ head: review.head, base: review.base, action }),
    });
  }
  const mutationKey = ['published-action', key];
  const pending = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey, retry: false,
    mutationFn: async (kind: Action) => {
      if (kind === 'dismiss') return dismiss();
      if (kind === 'agent') {
        const text = draft.trim() || defaultRequest;
        const status = thread && reviewDraftsEnabled()
          ? await addressThreads(review, [thread], draft.trim())
          : await sendAgent(review, agentMessage(review, (thread ?? lines)!, text));
        const note = { id: crypto.randomUUID(), author: DEFAULT_AUTHOR, body: text, createdAt: new Date().toISOString(), status };
        if (thread) { try { sessionStorage.setItem(key, JSON.stringify(note)); } catch {} }
        setSent(note);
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
        if (suggested) {
          setDismissed(answer!.request);
          await dismiss().catch(() => setPublicStatus('Reply posted. Could not clear the local draft.'));
        }
        if (kind === 'reply-resolve') {
          try {
            await publish({ kind: 'resolve', thread: thread!.id! });
            setPublicStatus('Replied and resolved on GitHub');
          } catch {
            setPublicStatus('Reply posted. Resolution failed. Retry with Resolve on GitHub.');
          }
        }
        clearQuote?.();
        if (lines) onCancel?.();
        void revalidate();
      }
      setDraft('');
      setMode(initialMode);
    },
  });
  function submit(kind: Action) {
    if (!client.isMutating({ mutationKey })) mutation.mutate(kind);
  }
  const reply = thread ? 'Reply on GitHub' : 'Post to GitHub';
  const replyLabel = thread && !thread.id ? 'Reply in the PR conversation on GitHub' : reply;
  const label = suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Private instructions for your workspace agent' : replyLabel;
  function cancel() {
    clearQuote?.();
    setMode(initialMode);
    setDraft('');
    onCancel?.();
  }
  return <fieldset disabled={pending} className="min-w-0 space-y-2">
    {sent && thread && <PrivateReceipt note={sent} />}
    {answer && <div className="rounded-md bg-bg-secondary p-3 text-sm">
      <strong className="text-xs">Workspace agent · Private</strong>
      <p className="mt-1 whitespace-pre-wrap break-words">{answer.summary}</p>
    </div>}
    {current && <label className="block text-xs font-medium">{label}
      <textarea autoFocus={!suggested} aria-label={suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Instructions for workspace agent' : reply} rows={3} maxLength={65536}
        value={text} onChange={e => {
          if (suggested) setEdit({ request: answer!.request, text: e.target.value });
          else { setDraft(e.target.value); clearQuote?.(); setMode(current); }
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
        {lines && agent && !draft.trim() && <button className={secondary} onClick={() => setMode(current === 'agent' ? 'github' : 'agent')}>{current === 'agent' ? 'Write on GitHub instead' : 'Ask agent privately'}</button>}
        {suggested && canResolve && <details className="relative -ml-2">
          <summary aria-label="More reply options" className={primary + ' cursor-pointer list-none rounded-l-none border-l border-white/40'}><ChevronDownIcon /></summary>
          <button className={secondary + ' absolute bottom-full right-0 z-10 whitespace-nowrap bg-bg'} disabled={!text.trim()}
            onClick={() => submit('reply-resolve')}>Reply and resolve</button>
        </details>}
        {suggested ? <button className={secondary} onClick={() => submit('dismiss')}>Dismiss</button>
          : <button className={secondary} onClick={cancel}>Cancel</button>}
      </> : <>
        {thread && agent && !thread.comments[0]?.own && !sent && !answer && !thread.isResolved && <div className="flex">
          <button className={primary + ' rounded-r-none'} onClick={() => submit('agent')}>Address with agent</button>
          <button className={primary + ' rounded-l-none border-l border-white/40'} title="Add instructions" aria-label="Add instructions"
            onClick={() => setMode('agent')}><ChevronDownIcon /></button></div>}
        {(!thread?.id || thread.viewerCanReply) && <button className={secondary} onClick={() => setMode('github')}>{reply}</button>}
        {canResolve && <button className={secondary} onClick={() => submit('resolve')}>Resolve on GitHub</button>}
      </>}
    </div>
    {pending && <p role="status" className="text-xs">Sending…</p>}
    {mutation.error && <p role="alert" className="text-xs text-deleted">{mutation.error.message}</p>}
    {publicStatus && <p role="status" className="text-xs">{publicStatus}</p>}
  </fieldset>;
}
