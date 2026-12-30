import { createContext, useContext, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import type { PublishedAction, PublishedReview, PublishedThread } from '@diffity/github';
import { apiFetch } from '../../lib/api';
import { AgentAnswers, ReviewStale, type Answer } from './pr-agent-review';
import { UnconfirmedDelivery, canAddress, canReply, conversationVersion, addressReview, answersUrl, privateAction, reviewDraftsEnabled, reviewerAgentEnabled, agentMessage, defaultRequest, sendAgent, type Lines, type ThreadFollowUp } from '../../lib/pr-agent';
import { reviewHost } from '../../hooks/use-review-host';
import { ProgressLabel } from '../icons/spinner';
import { CommentEditor } from './comment-form';
import { commentLineLabel } from './comment-form-row';
import { primaryActionClass, AgentProgress, SendToAgent, OpenAgent } from './agent-actions';
import { CommentBubble, CommentCard } from './comment-bubble';
import { DEFAULT_AUTHOR, type Comment } from './types';
import { useCommentDraftState } from './comment-drafts';

export const ReviewContext = createContext<PublishedReview | null>(null);
const secondary = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover disabled:opacity-50';
type Mode = 'agent' | 'github' | 'unconfirmed' | null;
type Action = 'agent' | 'github' | 'resolve' | 'unresolve' | 'dismiss' | 'regenerate';

export interface QuoteDraft { text: string; unconfirmed?: boolean }
export interface Receipt extends Comment { status: 'sent' | 'queued' | 'unconfirmed' }

export function postGitHubAction(review: PublishedReview, action: PublishedAction, draft?: Pick<Answer, 'request' | 'thread'> & { manual?: boolean }) {
  return apiFetch('/api/github/published-review?' + new URLSearchParams({ pr: review.url }), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Diffity-Action': 'github' },
    body: JSON.stringify({ head: review.head, base: review.base, action, draft: draft && { ...draft, revision: review.revision } }),
  });
}

function PrivateAnswer({ summary, earlier, onReply }: { summary: string; earlier?: boolean; onReply?: () => void }) {
  return <CommentCard
    onReplyToAgent={onReply}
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
  </CommentCard>;
}

const waitingForReply = <AgentProgress />;
const unconfirmedReply = 'GitHub may have received your comment. Check the PR before posting again.';

export function savedReceipt(answer: Answer): Receipt | undefined {
  if (!answer.instructions || !answer.created) return;
  return {
    id: answer.request, author: DEFAULT_AUTHOR, body: answer.instructions,
    createdAt: new Date(answer.created * 1000).toISOString(),
    status: answer.confirmed ? 'sent' : 'unconfirmed',
  };
}

function PrivateReceipt({ note, answer, earlier, onReply }: { note: Receipt; answer?: Answer; earlier?: boolean; onReply?: () => void }) {
  const uncertain = note.status === 'unconfirmed' && !answer?.confirmed;
  let label: React.ReactNode = note.status === 'queued' ? 'Queued for workspace agent' : 'Sent to workspace agent';
  if (uncertain) label = earlier
    ? 'Delivery unconfirmed. This thread changed, so retry is unavailable. Check the agent before sending a new request.'
    : 'Delivery unconfirmed. Check the agent before sending again.';
  else if (answer?.confirmed && answer.summary === null) {
    label = <AgentProgress queued={note.status === 'queued'} />;
  }
  return <div role="status" className="rounded-lg bg-bg-tertiary">
    <CommentBubble comment={note} />
    {answer?.summary ? <div className="px-1.5 pt-1 pb-1.5">
      <PrivateAnswer summary={answer.summary} earlier={earlier} onReply={onReply} />
    </div> : <p role={uncertain ? 'alert' : undefined} className="flex items-center gap-2 px-4 pb-2 text-xs text-text-secondary">{label} <OpenAgent /></p>}
  </div>;
}

function RetryFollowUp({ request }: { request: string }) {
  const review = useContext(ReviewContext)!;
  const stale = useContext(ReviewStale);
  const client = useQueryClient();
  const url = answersUrl(review);
  const retry = useMutation({
    mutationKey: ['retry-follow-up', request], retry: false,
    mutationFn: async () => {
      // The original delivery may have succeeded since the last poll.
      const answers = await apiFetch<Answer[]>(url);
      if (!answers.some(a => a.followUps?.at(-1) === request) ||
          !answers.some(a => a.request === request && !a.confirmed)) return;
      await sendAgent(review, '', request);
      await privateAction(review, { delivered: request });
    },
    onSettled: () => client.invalidateQueries({ queryKey: [url] }),
  });
  return <div className="flex items-center gap-2 text-xs">
    <button className={secondary} disabled={!!stale || retry.isPending} onClick={() => retry.mutate()}>
      {retry.isPending ? 'Sending…' : 'Retry delivery'}
    </button>
    {retry.error && <span role="alert" className="text-deleted">{retry.error.message}</span>}
  </div>;
}

export function PrivateConversation(props:
  | { lines: Lines; note: Receipt; replies?: Receipt[]; onReply?: (reply: Receipt) => void }
  | { thread: PublishedThread; answer: Answer; note?: Receipt; earlier: boolean; followUp?: [string | null, (id: string | null) => void] }
) {
  const answers = useContext(AgentAnswers);
  const root = 'thread' in props ? props.answer : answers?.get(props.note.id);
  const earlier = 'thread' in props && props.earlier;
  const id = 'thread' in props ? props.thread.url + ':' + props.answer.request : props.note.id;
  const lineFollowUp = useCommentDraftState<string | null>('lines' in props ? 'follow-up:' + id + ':open' : undefined, null);
  const [replyTo, setReplyTo] = 'thread' in props && props.followUp ? props.followUp : lineFollowUp;
  const editor = useRef<HTMLTextAreaElement>(null);
  const turns = [{ note: props.note, answer: root }];
  if ('thread' in props) {
    for (const request of root?.followUps ?? []) {
      const answer = answers?.get(request);
      if (answer) turns.push({ note: savedReceipt(answer), answer });
    }
  } else {
    for (const note of props.replies ?? []) turns.push({ note, answer: answers?.get(note.id) });
  }
  const latest = turns.at(-1)!;
  const conversation = turns.flatMap(({ note, answer }) =>
    answer?.summary ? [{ question: note?.body ?? defaultRequest, answer: answer.summary }] : []);
  const reviewer = 'lines' in props && props.lines.reviewer;
  const authorActions = useContext(ReviewContext)!.viewerDidAuthor && reviewDraftsEnabled();
  const ready = !earlier && (reviewer ? reviewerAgentEnabled() : authorActions) && conversation.length === turns.length;
  const editing = ready && replyTo === latest.answer?.request;
  const open = ready && !editing ? () => setReplyTo(latest.answer!.request) : undefined;
  return <div className="space-y-2">
    {turns.map(turn => turn.note
      ? <PrivateReceipt key={turn.note.id} note={turn.note} answer={turn.answer} earlier={earlier}
          onReply={turn === latest ? open : undefined} />
      : turn.answer?.summary && <PrivateAnswer key={turn.answer.request} summary={turn.answer.summary}
          earlier={earlier} onReply={turn === latest ? open : undefined} />)}
    {'thread' in props && !earlier && authorActions && latest.answer && !latest.answer.confirmed &&
      <RetryFollowUp request={latest.answer.request} />}
    {editing && <PrActions followUpTo={id} textareaRef={editor} {...('thread' in props
      ? { threadReply: { replyTo: latest.answer!.request, thread: { ...props.thread, version: conversationVersion(props.thread) } } }
      : { lines: { ...props.lines, conversation } })}
      onCancel={() => setReplyTo(null)} onSent={reply => { if ('lines' in props) props.onReply?.(reply); setReplyTo(null); }} />}
  </div>;
}

export function PrActions({ thread, lines, followUpTo, threadReply, textareaRef, quote, setQuote, onSent, onCancel, onAsk }: {
  onAsk?: () => void;
  followUpTo?: string;
  threadReply?: ThreadFollowUp;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  thread?: PublishedThread; lines?: Lines; quote?: QuoteDraft | null; setQuote?: (value: QuoteDraft | null) => void;
  onSent?: (note: Receipt) => void; onCancel?: () => void;
}) {
  const review = useContext(ReviewContext)!;
  const agent = lines?.reviewer ? reviewerAgentEnabled() : review.viewerDidAuthor && !!reviewHost() && new URLSearchParams(location.search).get('workspaceAgent') === '1';
  const key = JSON.stringify(['review-action', review.url, review.revision, followUpTo ?? thread?.url ?? lines ?? 'general']);
  const version = thread && conversationVersion(thread);
  const receiptKey = JSON.stringify([key, version]);
  const initialMode = followUpTo ? 'agent' : lines ? (agent ? 'agent' : 'github') : null;
  const [mode, setMode] = useCommentDraftState<Mode>(key + ':mode', initialMode);
  const target = followUpTo ? 'follow-up:' + followUpTo
    : lines?.reviewer ? 'ask:' + (lines.reviewer.finding?.id ?? lines.reviewer.threadUrl ?? lines.path)
    : thread ? 'thread:' + thread.url : lines ? 'line:' + lines.path : 'general';
  const [draft, setDraft] = useCommentDraftState(target + ':draft', '');
  const [receipt, setReceipt] = useState<{ key: string; note: Receipt; replaces?: string } | null>(() => {
    try { return JSON.parse(sessionStorage.getItem(receiptKey) ?? 'null'); } catch { return null; }
  });
  const local = receipt?.key === receiptKey ? receipt : undefined;
  const client = useQueryClient();
  const [publicStatus, setPublicStatus] = useState('');
  const answers = useContext(AgentAnswers);
  const cached = answers?.get(thread?.url ?? '');
  // A just-sent question may have replaced the cached answer before the refetch finishes.
  const previous = cached && cached.request === local?.replaces && !(cached.summary && cached.version === version) ? undefined : cached;
  const sent = previous && previous.request !== local?.note.id ? savedReceipt(previous) : local?.note;
  const answer = previous?.version === version ? previous : undefined;
  const earlier = !!previous && !answer;
  const canSend = reviewDraftsEnabled() ? answers && !answer?.confirmed : !sent;
  const [replyTo, setReplyTo] = useCommentDraftState<string | null>(thread && 'follow-up:' + thread.url + ':open', null);
  const lastTurn = answer?.followUps?.at(-1);
  const latest = lastTurn ? answers?.get(lastTurn) : answer;
  const draftId = answer?.suggestionRequest ?? answer?.request;
  const storage = answer && JSON.stringify(['pr-suggestion', draftId, answer.thread]);
  const [dismissed, setDismissed] = useState('');
  const suggestion = review.viewerDidAuthor && answer?.suggestion && dismissed !== draftId && !thread?.isResolved &&
    canReply(thread) ? answer.suggestion : null;
  const [edit, setEdit] = useCommentDraftState<{ storage: string; text: string } | null>(thread && 'suggestion:' + thread.url, null);
  const outdatedEdit = edit && !!edit.text.trim() && answers && (!suggestion || edit.storage !== storage);
  const suggested = !outdatedEdit && !!suggestion && !mode && quote == null;
  const current = quote != null || suggested || mode === 'unconfirmed' ? 'github' : mode;
  const stale = useContext(ReviewStale);
  const needsRefresh = !!stale && (current === 'agent' || suggested);
  const edited = edit && edit.storage === storage ? edit.text : undefined;
  let replyDraft = edited ?? suggestion;
  if (storage && suggestion && edited === undefined) {
    try { replyDraft = sessionStorage.getItem(storage) ?? suggestion; } catch {}
  }
  const text = suggested ? replyDraft! : quote?.text ?? draft;
  const regeneration = review.viewerDidAuthor && thread && canAddress(thread) && canReply(thread) && reviewDraftsEnabled() &&
    latest?.summary && !answer?.replied && replyTo !== latest.request && !outdatedEdit &&
    (!current || (suggested && (!text.trim() || text === suggestion)))
    ? { replyTo: latest.request, thread: { ...thread, version }, regenerate: true }
    : null;
  async function dismiss(posted = false) {
    if (!answer || !storage || !draftId) return;
    if (!posted) await privateAction(review, { dismiss: draftId, thread: answer.thread });
    try {
      sessionStorage.removeItem(storage);
    } catch {}
    client.setQueryData<Answer[]>([answersUrl(review)], rows => rows?.map(row =>
      (row.suggestionRequest ?? row.request) === draftId && row.thread === answer.thread
        ? { ...row, suggestion: null, replied: posted ? 1 : row.replied } : row));
    setDismissed(draftId);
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
      if (answer) void client.invalidateQueries({ queryKey: [answersUrl(review)] });
    },
    mutationFn: async (kind: Action) => {
      setPublicStatus('');
      if (kind === 'dismiss') return dismiss();
      if (kind === 'agent' || kind === 'regenerate') {
        if (thread && client.isMutating({ mutationKey: bulkKey })) return;
        if (kind === 'regenerate' && !regeneration) return;
        const followUp = kind === 'regenerate' ? regeneration : threadReply;
        const text = kind === 'regenerate'
          ? 'Suggest a fresh GitHub reply based on our discussion and the current code. No edits or posting.'
          : draft.trim();
        let delivery: { status: Receipt['status']; id: string };
        try {
          delivery = lines?.reviewer || reviewDraftsEnabled()
            ? await addressReview(review, followUp ?? (thread ? [thread] : { ...lines!, revision: review.revision, replyTo: followUpTo }), text)
                .finally(() => client.invalidateQueries({ queryKey: [answersUrl(review)] }))
            : { id: crypto.randomUUID(), status: await sendAgent(review, agentMessage(review, (thread ?? lines)!, text)) };
        } catch (error) {
          if (!(error instanceof UnconfirmedDelivery) || !error.request) throw error;
          delivery = { id: error.request, status: 'unconfirmed' };
        }
        // PrivateConversation renders this follow-up. Keep the original receipt and composer intact.
        if (kind === 'regenerate') return;
        const note = { ...delivery, author: DEFAULT_AUTHOR, body: text || defaultRequest, createdAt: new Date().toISOString() };
        const receipt = { key: receiptKey, note, replaces: cached?.request };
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
        const draft = kind === 'github' && review.viewerDidAuthor && answer?.summary && !answer.replied && draftId
          ? { request: draftId, thread: answer.thread, manual: !suggested } : undefined;
        try {
          await postGitHubAction(review, action, draft);
        } catch (error) {
          const status = error instanceof Error ? error.cause : undefined;
          if ((!draft && !quote) || (typeof status === 'number' && status < 500)) throw error;
          // A quote has its own editor over the existing draft. Leave both intact.
          if (quote) {
            setQuote?.({ ...quote, unconfirmed: true });
          } else {
            setEdit(null);
            setDraft(text);
            setMode('unconfirmed');
          }
          void client.invalidateQueries({ queryKey: [answersUrl(review)] });
          return;
        }
        setPublicStatus({ resolve: 'Resolved on GitHub', unresolve: 'Unresolved on GitHub', github: 'Posted on GitHub' }[kind]);
        if (draft) await dismiss(true);
        if (lines) onCancel?.();
        void client.invalidateQueries({ queryKey: ['published-review', review.url] });
      }
      resetComposer();
    },
  });
  function submit(kind: Action) {
    if (kind === 'github' && answer?.regenerating) return;
    if (stale && (kind === 'agent' || kind === 'regenerate' || (kind === 'github' && suggested))) return;
    if (!client.isMutating({ mutationKey })) mutation.mutate(kind);
  }
  const reply = thread ? 'Reply on GitHub' : 'Post to GitHub';
  const replyLabel = thread && !thread.id ? 'Reply in the PR conversation on GitHub' : reply;
  const label = suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Private instructions for your workspace agent' : replyLabel;
  function resetComposer() {
    if (quote) return setQuote?.(null);
    setMode(initialMode);
    setDraft('');
  }
  function cancel() {
    mutation.reset();
    resetComposer();
    onCancel?.();
  }
  const status = <>
    {pending && <p role="status" className="text-xs"><ProgressLabel>
      {(mutation.variables ?? current) === 'agent' ? 'Sending to workspace agent…' : 'Sending…'}
    </ProgressLabel></p>}
    {(quote ? quote.unconfirmed : mode === 'unconfirmed') && <p role="alert" className="text-xs text-deleted">
      {unconfirmedReply}
    </p>}
    {mutation.error && <p role="alert" className="text-xs text-deleted">{mutation.error.message}</p>}
    {publicStatus && <p role="status" className="text-xs">{publicStatus}</p>}
  </>;
  if (lines?.reviewer && (!agent || current !== 'agent')) return null;
  if ((lines || threadReply) && current) {
    return <fieldset disabled={pending} className="min-w-0 space-y-2">
      <CommentEditor
        key={current}
        textareaRef={textareaRef}
        autoFocus
        maxLength={65536}
        lineLabel={followUpTo || !lines || lines.reviewer ? undefined : commentLineLabel(lines.start, lines.end)}
        ariaLabel={current === 'agent' ? 'Instructions for workspace agent' : reply}
        placeholder={followUpTo ? 'Ask a follow-up privately' : current === 'agent' ? 'Ask your workspace agent privately' : 'Leave a comment on GitHub'}
        submitLabel={lines?.reviewer ? 'Ask agent' : current === 'agent' ? 'Send to agent' : reply}
        submitDisabled={needsRefresh}
        body={draft}
        onChange={setDraft}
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
        {agent && !lines?.reviewer && !followUpTo && !draft.trim() && (
          <button className={secondary} onClick={() => setMode(current === 'agent' ? 'github' : 'agent')}>
            {current === 'agent' ? 'Write on GitHub instead' : 'Ask agent privately'}
          </button>
        )}
      </CommentEditor>
      {status}
    </fieldset>;
  }
  return <fieldset disabled={pending || (sendingAll && current === 'agent')} className="min-w-0 space-y-2">
    {thread && previous?.earlier?.length && <details className="space-y-2">
      <summary className="cursor-pointer text-xs text-text-secondary">Earlier private conversations ({previous.earlier.length})</summary>
      {previous.earlier.map(answer => <PrivateConversation key={answer.request} thread={thread}
        answer={answer} note={savedReceipt(answer)} earlier />)}
    </details>}
    {thread && previous?.summary
      ? <PrivateConversation key={previous.request} thread={thread} answer={previous} note={sent} earlier={earlier} followUp={[replyTo, setReplyTo]} />
      : sent && thread && <PrivateReceipt note={sent} answer={previous} earlier={earlier} />}
    {answer && !answer.summary && !sent && !pending && <p role="status" className="text-xs text-text-secondary">
      {answer.confirmed ? waitingForReply : 'Delivery unconfirmed. Check the agent before sending again.'}
    </p>}
    {outdatedEdit && <div className="space-y-2 text-xs">
      <p>The suggestion changed. Copy your draft before discarding it.</p>
      <textarea readOnly aria-label="Previous draft" value={edit.text} className="w-full rounded border border-border bg-bg p-2 text-sm" />
      <button className={secondary} onClick={() => {
        try { sessionStorage.removeItem(edit.storage); } catch {}
        setEdit(null);
      }}>Discard draft</button>
    </div>}
    {current && <label className="block text-xs font-medium">{label}
      <textarea readOnly={suggested && answer?.regenerating} autoFocus={!suggested} aria-label={suggested ? 'Suggested GitHub reply' : current === 'agent' ? 'Instructions for workspace agent' : reply} rows={3} maxLength={65536}
        value={text} onChange={e => {
          if (suggested && storage) {
            setEdit(e.target.value === suggestion ? null : { storage, text: e.target.value });
            try { sessionStorage.setItem(storage, e.target.value); } catch {}
          }
          else if (quote) setQuote?.({ ...quote, text: e.target.value });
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
        <button className={primaryActionClass} disabled={needsRefresh || answer?.regenerating || (!text.trim() && !(current === 'agent' && thread))}
          onClick={() => submit(current)}>{current === 'agent' ? 'Send to agent' : reply}</button>
        {suggested ? <button className={secondary} disabled={answer?.regenerating} onClick={() => submit('dismiss')}>Dismiss</button>
          : <button className={secondary} onClick={cancel}>Cancel</button>}
      </> : <>
        {thread && agent && canAddress(thread) && canSend && <SendToAgent
          disabled={!!stale || sendingAll} onClick={() => submit('agent')}
          instructionsDisabled={sendingAll} onInstructions={() => setMode('agent')}
        />}
        {onAsk && <button className={secondary} disabled={!!stale} onClick={onAsk}>Ask agent privately</button>}
        {canReply(thread) && <button className={secondary} onClick={() => setMode('github')}>{reply}</button>}
        {thread?.id && thread.viewerCanResolve && !thread.isResolved && <button className={secondary} onClick={() => submit('resolve')}>Resolve on GitHub</button>}
        {thread?.id && thread.viewerCanUnresolve && thread.isResolved && <button className={secondary} onClick={() => submit('unresolve')}>Unresolve on GitHub</button>}
      </>}
      {regeneration && <button className={secondary} disabled={!!stale || sendingAll}
        onClick={() => submit('regenerate')}>Regenerate reply</button>}
    </div>
    {status}
  </fieldset>;
}
