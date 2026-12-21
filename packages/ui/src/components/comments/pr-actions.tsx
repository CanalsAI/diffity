import { createContext, useContext, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import type { PublishedAction, PublishedReview, PublishedThread } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { Spinner } from '../icons/spinner';
import { ChevronDownIcon } from '../icons/chevron-down-icon';
import { AgentAccess, AgentAnswers, ReviewStale, type Answer, type ReviewAnswers } from './pr-agent-review';
import { UnconfirmedDelivery, canAddress, canReply, conversationVersion, addressReview, answersUrl, privateAction, agentMessage, defaultRequest, sendAgent, type Lines } from '../../lib/pr-agent';
import { reviewHost } from '../../hooks/use-review-host';
import { CommentEditor } from './comment-form';
import { commentLineLabel } from './comment-form-row';
import { CommentBubble, CommentCard } from './comment-bubble';
import { DEFAULT_AUTHOR, type Comment } from './types';
import { useCommentDraftState } from './comment-drafts';

export const ReviewContext = createContext<PublishedReview | null>(null);
const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';
const primary = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50';
type Mode = 'agent' | 'github' | 'unconfirmed' | null;
type Action = 'agent' | 'github' | 'resolve' | 'unresolve' | 'dismiss';
export interface Receipt extends Comment { status: 'sent' | 'queued' | 'unconfirmed' }

export function postGitHubAction(review: PublishedReview, action: PublishedAction, draft?: Pick<Answer, 'request' | 'thread'>) {
  return apiFetch('/api/github/published-review?' + new URLSearchParams({ pr: review.url }), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'github' },
    body: JSON.stringify({ head: review.head, base: review.base, action, draft }),
  });
}

function OpenAgent() {
  const host = reviewHost();
  return host && <button className="text-xs text-accent hover:underline" onClick={() =>
    window.parent.postMessage({ source: 'diffity', kind: 'open-agent' }, host.origin)}>Open agent</button>;
}

function PrivateAnswer({ summary, earlier, onReply }: { summary: string; earlier?: boolean; onReply?: () => void }) {
  return <CommentCard
    author={{ name: 'Workspace agent', type: 'agent' }}
    header={<>
      <span className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
        <svg aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <rect x="3" y="7" width="10" height="8" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>
        </svg>
        Private{earlier && ' · Earlier conversation'}
      </span>
      <div className="ml-auto"><OpenAgent /></div>
    </>}
  >
    <p className="whitespace-pre-wrap break-words">{summary}</p>
    {onReply && <button className="mt-2 rounded-md border border-accent/30 bg-bg/50 px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-accent/10" onClick={onReply}>Reply to agent</button>}
  </CommentCard>;
}

function AgentProgress({ children }: { children: string }) {
  return <span className="inline-flex items-center gap-1.5"><Spinner className="size-3 motion-reduce:animate-none" />{children}</span>;
}

const waitingForReply = 'Waiting for the agent’s reply here…';

export function savedReceipt(answer: Answer): Receipt | undefined {
  if (!answer.instructions || !answer.created) return;
  return {
    id: answer.request, author: DEFAULT_AUTHOR, body: answer.instructions,
    createdAt: new Date(answer.created * 1000).toISOString(),
    status: answer.confirmed ? 'sent' : 'unconfirmed',
  };
}

function otherBranchLabel(branch: string) {
  return `The agent can only reply to this request on branch ${branch}.`;
}

function PrivateReceipt({ note, answer, earlier, onReply }: {
  note: Receipt; answer?: Answer; earlier?: boolean; onReply?: () => void;
}) {
  const uncertain = note.status === 'unconfirmed' && !answer?.confirmed;
  let label: React.ReactNode = note.status === 'queued' ? 'Queued for workspace agent' : 'Sent to workspace agent';
  if (answer?.pendingBranch) label = otherBranchLabel(answer.pendingBranch);
  else if (uncertain) label = 'Delivery unconfirmed. Check the agent before sending again.';
  else if (answer?.confirmed && answer.summary === null) {
    label = <AgentProgress>{note.status === 'queued' ? 'Queued · ' + waitingForReply : waitingForReply}</AgentProgress>;
  }
  return <div role="status" className="rounded-lg bg-bg-tertiary">
    <CommentBubble comment={note} />
    {answer?.summary ? <div className="px-1.5 pt-1 pb-1.5">
      <PrivateAnswer summary={answer.summary} earlier={earlier} onReply={onReply} />
    </div> : <p role={uncertain ? 'alert' : undefined} className="flex items-center gap-2 px-4 pb-2 text-xs text-text-secondary">{label} <OpenAgent /></p>}
  </div>;
}

export function LineConversation({ note, replies = [], lines, onReply }: {
  note: Receipt; replies?: Receipt[]; lines: Lines; onReply?: (reply: Receipt) => void;
}) {
  const answers = useContext(AgentAnswers);
  const [replyTo, setReplyTo] = useCommentDraftState<string | null>('follow-up:' + note.id + ':open', null);
  const latest = replies.at(-1) ?? note;
  const turns = [note, ...replies];
  const conversation = turns.flatMap(turn => {
    const answer = answers?.get(turn.id)?.summary;
    return answer ? [{ question: turn.body, answer }] : [];
  });
  const ready = useContext(AgentAccess) === 'drafts' && onReply && conversation.length === turns.length;
  return <div className="space-y-2">
    {turns.map(turn => <PrivateReceipt key={turn.id} note={turn} answer={answers?.get(turn.id)}
      onReply={ready && turn === latest && replyTo !== latest.id ? () => setReplyTo(latest.id) : undefined} />)}
    {ready && replyTo === latest.id && <PrActions lines={{ ...lines, conversation }} followUpTo={note.id}
      onCancel={() => setReplyTo(null)} onSent={reply => { onReply?.(reply); setReplyTo(null); }} />}
  </div>;
}

export function PrActions({ thread, lines, followUpTo, textareaRef, quote, setQuote, onSent, onCancel }: {
  followUpTo?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  thread?: PublishedThread; lines?: Lines; quote?: string | null; setQuote?: (text: string | null) => void;
  onSent?: (note: Receipt) => void; onCancel?: () => void;
}) {
  const review = useContext(ReviewContext)!;
  const access = useContext(AgentAccess);
  const agent = access === 'drafts' || access === 'direct';
  const key = JSON.stringify(['review-action', review.url, review.revision, followUpTo ?? thread?.url ?? lines ?? 'general']);
  const version = thread && conversationVersion(thread);
  const receiptKey = JSON.stringify([key, version]);
  const initialMode = lines ? (agent ? 'agent' : 'github') : null;
  const [savedMode, setMode] = useCommentDraftState<Mode>(key + ':mode', null);
  const mode = savedMode ?? initialMode;
  const target = followUpTo ? 'follow-up:' + followUpTo : thread ? 'thread:' + thread.url : lines ? 'line:' + lines.path : 'general';
  const [draft, setDraft] = useCommentDraftState(target + ':draft', '');
  const [receipt, setReceipt] = useState<{
    key: string; note: Receipt; replaces?: string; replacedBranch?: string | null;
  } | null>(() => {
    try { return JSON.parse(sessionStorage.getItem(receiptKey) ?? 'null'); } catch { return null; }
  });
  const client = useQueryClient();
  const [publicStatus, setPublicStatus] = useState('');
  const answers = useContext(AgentAnswers);
  const local = receipt?.key === receiptKey ? receipt : undefined;
  const cached = answers?.get(thread?.url ?? '');
  // Suppress the stale answer during a refetch, but show it again if we
  // return to its branch or the agent has since replied to this version.
  const replaced = local && cached && cached.request === local.replaces && cached.pendingBranch === local.replacedBranch;
  const previous = replaced && !(cached.summary && cached.version === version) ? undefined : cached;
  const answer = previous?.version === version ? previous : undefined;
  const sent = previous && previous.request !== local?.note.id ? savedReceipt(previous) : local?.note;
  const canSend = access === 'drafts' ? answers && (!answer?.confirmed || !!answer.pendingBranch) : !sent;
  const storage = answer && JSON.stringify(['pr-suggestion', answer.request, answer.thread]);
  const [dismissed, setDismissed] = useState('');
  const suggestion = access === 'drafts' && answer?.suggestion && dismissed !== answer.request && !thread?.isResolved &&
    canReply(thread) ? answer.suggestion : null;
  const [edit, setEdit] = useCommentDraftState<{ storage: string; text: string } | null>(thread && 'suggestion:' + thread.url, null);
  const outdatedEdit = edit && answers && (!suggestion || edit.storage !== storage);
  const suggested = !outdatedEdit && !!suggestion && !mode && quote == null;
  const current = quote != null || suggested || mode === 'unconfirmed' ? 'github' : mode;
  const stale = useContext(ReviewStale);
  const needsRefresh = !!stale && (current === 'agent' || suggested);
  const edited = edit && edit.storage === storage ? edit.text : undefined;
  let replyDraft = edited ?? suggestion;
  if (storage && suggestion && edited === undefined) {
    try { replyDraft = sessionStorage.getItem(storage) ?? suggestion; } catch {}
  }
  const text = suggested ? replyDraft! : quote ?? draft;
  async function dismiss(posted = false) {
    if (!answer || !storage) return;
    if (!posted) await privateAction(review, { dismiss: answer.request, thread: answer.thread });
    try {
      sessionStorage.removeItem(storage);
    } catch {}
    client.setQueryData<ReviewAnswers>([answersUrl(review)], data => data && ({ ...data, answers: data.answers.map(row =>
      row.request === answer.request && row.thread === answer.thread ? { ...row, suggestion: null } : row) }));
    setDismissed(answer.request);
    setEdit(null);
    void client.invalidateQueries({ queryKey: [answersUrl(review)] });
  }
  const mutationKey = ['published-action', key];
  const pending = useIsMutating({ mutationKey }) > 0;
  const bulkKey = ['address-all', answersUrl(review)];
  const sendingAll = useIsMutating({ mutationKey: bulkKey }) > 0;
  const mutation = useMutation({
    meta: { threadPr: thread && review.url },
    mutationKey, retry: false,
    onError: () => {
      if (suggestion) void client.invalidateQueries({ queryKey: [answersUrl(review)] });
    },
    mutationFn: async (kind: Action) => {
      setPublicStatus('');
      if (kind === 'dismiss') return dismiss();
      if (kind === 'agent') {
        if (thread && client.isMutating({ mutationKey: bulkKey })) return;
        const text = draft.trim() || defaultRequest;
        let delivery: { status: Receipt['status']; id: string };
        try {
          delivery = access === 'drafts'
            ? await addressReview(review, thread ? [thread] : { ...lines!, revision: review.revision, replyTo: followUpTo }, draft.trim(), access)
                .finally(() => client.invalidateQueries({ queryKey: [answersUrl(review)] }))
            : { id: crypto.randomUUID(), status: await sendAgent(review, agentMessage(review, (thread ?? lines)!, text), undefined, access) };
        } catch (error) {
          if (!(error instanceof UnconfirmedDelivery) || !error.request) throw error;
          delivery = { id: error.request, status: 'unconfirmed' };
        }
        const note = { ...delivery, author: DEFAULT_AUTHOR, body: text, createdAt: new Date().toISOString() };
        const receipt = { key: receiptKey, note, replaces: cached?.request, replacedBranch: cached?.pendingBranch };
        if (thread) { try { sessionStorage.setItem(receiptKey, JSON.stringify(receipt)); } catch {} }
        setReceipt(receipt);
        onSent?.(note);
      } else {
        const body = text.trim();
        let action: PublishedAction;
        if (kind === 'resolve' || kind === 'unresolve') action = { kind, thread: thread!.id! };
        else if (thread?.id) action = { kind: 'reply', thread: thread.id, body };
        else if (lines) action = { kind: 'line', body, path: lines.path, side: lines.side === 'old' ? 'LEFT' : 'RIGHT', start: lines.start, end: lines.end };
        else action = { kind: 'comment', body };
        const draft = kind === 'github' && suggested && answer ? { request: answer.request, thread: answer.thread } : undefined;
        try {
          await postGitHubAction(review, action, draft);
        } catch (error) {
          const status = error instanceof Error ? error.cause : undefined;
          if (!draft || (typeof status === 'number' && status < 500)) throw error;
          // GitHub may have accepted the reply even if the connection dropped.
          setEdit(null);
          setDraft(text);
          setMode('unconfirmed');
          void client.invalidateQueries({ queryKey: [answersUrl(review)] });
          return;
        }
        setPublicStatus({ resolve: 'Resolved on GitHub', unresolve: 'Unresolved on GitHub', github: 'Posted on GitHub' }[kind]);
        if (draft) await dismiss(true);
        else if (kind === 'github' && suggestion) {
          // A manual reply also supersedes this suggestion, even if another tab already cleared it.
          await dismiss().catch(() => client.invalidateQueries({ queryKey: [answersUrl(review)] }));
        }
        if (lines) onCancel?.();
        void client.invalidateQueries({ queryKey: ['published-review', review.url] });
      }
      resetComposer();
    },
  });
  function submit(kind: Action) {
    if (kind === 'agent' && !agent) return;
    if (stale && (kind === 'agent' || (kind === 'github' && suggested))) return;
    if (!client.isMutating({ mutationKey })) mutation.mutate(kind);
  }
  const reply = thread ? 'Reply on GitHub' : 'Post to GitHub';
  const replyLabel = thread && !thread.id ? 'Reply in the PR conversation on GitHub' : reply;
  const label = suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Private instructions for your workspace agent' : replyLabel;
  function resetComposer() {
    if (quote != null) return setQuote?.(null);
    setMode(null);
    setDraft('');
  }
  function cancel() {
    mutation.reset();
    resetComposer();
    onCancel?.();
  }
  const status = <>
    {pending && <p role="status" className="text-xs">{(mutation.variables ?? current) === 'agent'
      ? <AgentProgress>Sending to workspace agent…</AgentProgress> : 'Sending…'}</p>}
    {mode === 'unconfirmed' && quote == null && <p role="alert" className="text-xs text-deleted">
      GitHub may have received your comment. Check the PR before posting again.
    </p>}
    {mutation.error && <p role="alert" className="text-xs text-deleted">{mutation.error.message}</p>}
    {publicStatus && <p role="status" className="text-xs">{publicStatus}</p>}
  </>;
  if (lines && current) {
    return <fieldset disabled={pending} className="min-w-0 space-y-2">
      <CommentEditor
        key={current}
        textareaRef={textareaRef}
        autoFocus
        maxLength={65536}
        lineLabel={followUpTo ? undefined : commentLineLabel(lines.start, lines.end)}
        ariaLabel={current === 'agent' ? 'Instructions for workspace agent' : reply}
        placeholder={followUpTo ? 'Ask a follow-up privately' : current === 'agent' ? 'Ask your workspace agent privately' : 'Leave a comment on GitHub'}
        submitLabel={current === 'agent' ? 'Send to agent' : reply}
        submitDisabled={needsRefresh || (current === 'agent' && !agent)}
        body={draft}
        onChange={body => {
          // Remember the intended recipient even if the file remounts on another branch.
          if (!savedMode) setMode(current);
          setDraft(body);
        }}
        onSubmit={() => submit(current)}
        onCancel={cancel}
      >
        {stale === 'revision' && draft.trim() && (
          <button className={secondary} onClick={async () => {
            try {
              await navigator.clipboard.writeText(draft);
            } catch {
              textareaRef?.current?.select();
              setPublicStatus('Copy the selected text manually, then cancel and refresh.');
              return;
            }
            if (textareaRef?.current?.value !== draft) return;
            cancel();
            void client.invalidateQueries({ queryKey: ['published-review', review.url] });
          }}>Copy draft and refresh</button>
        )}
        {agent && !followUpTo && !draft.trim() && (
          <button className={secondary} onClick={() => setMode(current === 'agent' ? 'github' : 'agent')}>
            {current === 'agent' ? 'Write on GitHub instead' : 'Ask agent privately'}
          </button>
        )}
      </CommentEditor>
      {status}
    </fieldset>;
  }
  return <fieldset disabled={pending || (sendingAll && current === 'agent')} className="min-w-0 space-y-2">
    {sent && thread && <PrivateReceipt note={sent} answer={previous} earlier={!answer} />}
    {answer && !answer.summary && !sent && !pending && <p role="status" className="text-xs text-text-secondary">
      {answer.pendingBranch ? otherBranchLabel(answer.pendingBranch)
        : answer.confirmed ? <AgentProgress>{waitingForReply}</AgentProgress>
        : 'Delivery unconfirmed. Check the agent before sending again.'}
    </p>}
    {previous?.summary && !sent && <PrivateAnswer summary={previous.summary} earlier={!answer} />}
    {outdatedEdit && <div className="space-y-2 text-xs">
      <p>The suggestion changed. Copy your draft before discarding it.</p>
      <textarea readOnly aria-label="Previous draft" value={edit.text} className="w-full rounded border border-border bg-bg p-2 text-sm" />
      <button className={secondary} onClick={() => {
        try { sessionStorage.removeItem(edit.storage); } catch {}
        setEdit(null);
      }}>Discard draft</button>
    </div>}
    {current && <label className="block text-xs font-medium">{label}
      <textarea autoFocus={!suggested} aria-label={suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Instructions for workspace agent' : reply} rows={3} maxLength={65536}
        value={text} onChange={e => {
          if (suggested && storage) {
            setEdit({ storage, text: e.target.value });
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
        <button className={primary} disabled={needsRefresh || (current === 'agent' && !agent) || (!text.trim() && !(current === 'agent' && thread))}
          onClick={() => submit(current)}>{current === 'agent' ? 'Send to agent' : reply}</button>
        {suggested ? <button className={secondary} onClick={() => submit('dismiss')}>Dismiss</button>
          : <button className={secondary} onClick={cancel}>Cancel</button>}
      </> : <>
        {thread && agent && canAddress(thread) && canSend && <div className="flex">
          <button disabled={!!stale || sendingAll} className={primary + ' rounded-r-none'} onClick={() => submit('agent')}>Address with agent</button>
          <button className={primary + ' group/instructions relative rounded-l-none border-l border-white/40'}
            aria-label="Add instructions" disabled={sendingAll} onClick={() => setMode('agent')}>
            <ChevronDownIcon />
            <span aria-hidden="true" className="pointer-events-none invisible absolute top-full left-1/2 z-30 mt-1 w-max -translate-x-1/2 rounded border border-border bg-bg-secondary px-2 py-1 text-xs text-text shadow-md group-hover/instructions:visible group-focus-visible/instructions:visible">
              Add instructions
            </span>
          </button>
        </div>}
        {canReply(thread) && <button className={secondary} onClick={() => setMode('github')}>{reply}</button>}
        {thread?.id && thread.viewerCanResolve && !thread.isResolved && <button className={secondary} onClick={() => submit('resolve')}>Resolve on GitHub</button>}
        {thread?.id && thread.viewerCanUnresolve && thread.isResolved && <button className={secondary} onClick={() => submit('unresolve')}>Unresolve on GitHub</button>}
      </>}
    </div>
    {status}
  </fieldset>;
}
