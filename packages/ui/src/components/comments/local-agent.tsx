import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { skipToken, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { reviewHost } from '../../hooks/use-review-host';
import type { CommentActions } from '../../hooks/use-comment-actions';
import { sendWorkspaceAgent, UnconfirmedDelivery } from '../../lib/pr-agent';
import { AgentInstructionsDialog, AgentProgress, OpenAgent, reportBulkSent, useAgentInstructions } from './agent-actions';
import { DEFAULT_AUTHOR, type CommentThread, type LineSelection } from './types';

export type LocalTarget = (LineSelection & { anchorContent?: string }) | CommentThread;
type Delivery = 'sending' | 'sent' | 'queued' | 'unconfirmed';
type Receipts = Record<string, { status: Delivery; expires: number }>;
type Message = { target: LocalTarget; body: string; saved: () => void } | { threads: string[]; instructions: string };

export const LocalAgent = createContext<{
  busy: boolean;
  status: (thread: CommentThread) => Delivery | undefined;
  ask: (target: LocalTarget, body: string, saved: () => void) => Promise<void>;
} | null>(null);

function canAddress(thread: CommentThread) {
  return !!thread.version && thread.status === 'open';
}

function expectsReply(thread: CommentThread) {
  return thread.comments.at(-1)?.author.type === 'user';
}

function target({ id, version }: Pick<CommentThread, 'id' | 'version'>) {
  return `${id}@${version}`;
}

function useReceipts(session: string) {
  const client = useQueryClient();
  const key = 'local-agent:' + session;
  const { data: receipts = {} } = useQuery<Receipts>({
    queryKey: [key], queryFn: skipToken,
    initialData: () => {
      try {
        const saved: Receipts = JSON.parse(sessionStorage.getItem(key) || '{}');
        for (const [id, receipt] of Object.entries(saved)) {
          if (!receipt.expires || receipt.expires <= Date.now()) delete saved[id];
          else if (receipt.status === 'sending') receipt.status = 'unconfirmed';
        }
        return saved;
      } catch { return {}; }
    },
  });

  function updateReceipts(ids: string[] = [], status?: Delivery) {
    const now = Date.now();
    const next = { ...client.getQueryData<Receipts>([key]) };
    for (const [id, receipt] of Object.entries(next)) {
      if (receipt.expires <= now) delete next[id];
    }
    for (const id of ids) {
      if (status) next[id] = { status, expires: now + 10 * 60_000 };
      else delete next[id];
    }
    client.setQueryData([key], next);
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
      if (status && status !== 'sending') sessionStorage.setItem('local-resolve:' + session, String(now));
    } catch {}
  }

  useEffect(() => {
    const deadline = Math.min(...Object.values(receipts).map(r => r.expires));
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => updateReceipts(), deadline - Date.now());
    return () => clearTimeout(timer);
  }, [receipts]);

  return { receipts, mark: updateReceipts };
}

type ReviewProps = { threads: CommentThread[]; hidden: boolean; saveComment: CommentActions['saveComment']; children: ReactNode };

export function LocalAgentReview({ session, ...props }: ReviewProps & { session: string | null }) {
  if (!session || !reviewHost() || new URLSearchParams(location.search).get('localAgent') !== '1') return props.children;
  return <Review key={session} session={session} {...props} />;
}

function Review({ session, threads, hidden, saveComment, children }: ReviewProps & { session: string }) {
  const client = useQueryClient();
  const draft = useAgentInstructions();
  const mutationKey = ['local-agent', session];
  const { receipts, mark } = useReceipts(session);
  const targets = threads.filter(canAddress);
  const eligible = targets.filter(t => !receipts[target(t)]).map(target);
  const waiting = targets.some(t => {
    const receipt = receipts[target(t)];
    return receipt && receipt.status !== 'unconfirmed' && expectsReply(t);
  });

  function status(thread: CommentThread) {
    if (canAddress(thread)) return receipts[target(thread)]?.status;
  }

  const busy = useIsMutating({ mutationKey }) > 0;
  const { mutateAsync, error, reset } = useMutation({
    mutationKey, retry: false, networkMode: 'always',
    mutationFn: async (message: Message) => {
      let batch: string[];
      if ('target' in message) {
        const thread = await saveComment(message.target, message.body, DEFAULT_AUTHOR);
        if (!thread?.version) throw new Error('Refresh the review before sending.');
        message.saved();
        batch = [target(thread)];
      } else batch = message.threads;
      mark(batch, 'sending');
      try {
        const instructions = 'instructions' in message ? message.instructions : '';
        const result = await sendWorkspaceAgent('local', { session, threads: batch, instructions });
        mark(batch, result);
      } catch (err) {
        mark(batch, err instanceof UnconfirmedDelivery ? 'unconfirmed' : undefined);
        throw err;
      }
    },
    onSettled: () => { void client.invalidateQueries({ queryKey: ['threads', session] }); },
  });

  async function deliver(message: Message) {
    if (hidden || client.isMutating({ mutationKey })) return;
    try {
      await mutateAsync(message);
      if (draft.dialog.current?.open) draft.close();
      if ('threads' in message) reportBulkSent();
    } catch (err) {
      if (err instanceof UnconfirmedDelivery && draft.dialog.current?.open) draft.close();
      if (!draft.dialog.current?.open) toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return <LocalAgent.Provider value={{ busy, status, ask: (target, body, saved) => deliver({ target, body, saved }) }}>
    {children}
    <AgentInstructionsDialog draft={draft} head={hidden ? undefined : session} target={eligible.join(',')}
      count={eligible.length} waiting={waiting} pending={busy} error={error} reset={reset}
      onSend={text => void deliver({ threads: eligible, instructions: text.trim() })} />
  </LocalAgent.Provider>;
}

export function LocalThreadStatus({ thread }: { thread: CommentThread }) {
  const state = useContext(LocalAgent)?.status(thread);
  if (!state) return null;
  return <div role="status" className="flex items-center gap-2 px-4 pb-2 text-xs text-text-secondary">
    {state === 'unconfirmed' ? 'Delivery unconfirmed. Check the agent before sending again.'
      : !expectsReply(thread) && state !== 'sending'
        ? (state === 'queued' ? 'Queued' : 'Sent to agent')
        : <AgentProgress queued={state === 'queued'}>{state === 'sending' ? 'Sending to workspace agent…' : undefined}</AgentProgress>}
    <OpenAgent />
  </div>;
}
