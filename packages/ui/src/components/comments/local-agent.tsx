import { createContext, useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { reviewHost } from '../../hooks/use-review-host';
import { createThread, replyToThread } from '../../lib/api';
import { sendWorkspaceAgent, UnconfirmedDelivery } from '../../lib/pr-agent';
import { AddressWithAgent, AgentInstructionsDialog, AgentProgress, OpenAgent, useAgentInstructions, waitingForReply } from './agent-actions';
import { DEFAULT_AUTHOR, type CommentThread, type LineSelection } from './types';

export type LocalTarget = (LineSelection & { anchorContent?: string }) | CommentThread;
type Delivery = 'sending' | 'sent' | 'queued' | 'unconfirmed';
type Receipt = { version: string; status: Delivery; at: number };
type Receipts = Record<string, Receipt>;

export const LocalAgent = createContext<{
  busy: boolean;
  status: (thread: CommentThread) => Delivery | undefined;
  ask: (target: LocalTarget, body: string, saved: () => void) => Promise<void>;
  address: (thread: CommentThread, custom: boolean) => void;
} | null>(null);

function canAddress(thread: CommentThread) {
  return !!thread.version && thread.status === 'open' && thread.comments.at(-1)?.author.type === 'user';
}

function target(thread: CommentThread) {
  return `${thread.id}@${thread.version}`;
}

export function LocalAgentReview({ session, threads, hidden, children }: {
  session: string | null; threads: CommentThread[]; hidden: boolean; children: ReactNode;
}) {
  const host = reviewHost();
  if (!session || !host || new URLSearchParams(location.search).get('localAgent') !== '1') return children;
  return <Review key={session} session={session} threads={threads} hidden={hidden} origin={host.origin}>{children}</Review>;
}

function Review({ session, threads, hidden, origin, children }: {
  session: string; threads: CommentThread[]; hidden: boolean; origin: string; children: ReactNode;
}) {
  const client = useQueryClient();
  const draft = useAgentInstructions();
  const key = 'local-agent:' + session;
  const [receipts, setReceipts] = useState<Receipts>(() => {
    try {
      const saved: Receipts = JSON.parse(sessionStorage.getItem(key) || '{}');
      for (const receipt of Object.values(saved)) {
        if (receipt.status === 'sending') receipt.status = 'unconfirmed';
      }
      return saved;
    } catch { return {}; }
  });
  const latestReceipts = useRef(receipts);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<{ id?: string; key: string; count: number }>();
  const [error, setError] = useState<Error | null>(null);

  function status(thread: CommentThread) {
    const receipt = receipts[thread.id];
    if (receipt && canAddress(thread) && receipt.version === thread.version) return receipt.status;
  }

  function persist(next: Receipts) {
    latestReceipts.current = next;
    try { sessionStorage.setItem(key, JSON.stringify(next)); } catch {}
    setReceipts(next);
  }

  useEffect(() => {
    const pending = Object.values(receipts);
    if (!pending.length) return;
    const deadline = Math.min(...pending.map(r => r.at)) + 600_000;
    const timer = setTimeout(() => persist(Object.fromEntries(
      Object.entries(latestReceipts.current).filter(([, r]) => r.at + 600_000 > Date.now())
    )), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [receipts]);

  const eligible = threads.filter(t => canAddress(t) && !status(t));
  const targets = !selection ? [] : selection.id ? eligible.filter(t => t.id === selection.id) : eligible;
  const blocked = selection && selection.key !== targets.map(target).join(',')
    ? 'The selected threads changed. Review them before sending again.' : undefined;
  const waiting = threads.some(t => { const state = status(t); return state && state !== 'unconfirmed'; });

  async function deliver(batch: CommentThread[], instructions: string, save?: () => Promise<CommentThread>) {
    if (sending.current || hidden) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    function mark(status?: Delivery) {
      if (status && status !== 'sending') {
        try { sessionStorage.setItem('local-resolve:' + session, String(Date.now())); } catch {}
      }
      const next = { ...latestReceipts.current };
      for (const t of batch) {
        if (status && t.version) next[t.id] = { version: t.version, status, at: Date.now() };
        else delete next[t.id];
      }
      persist(next);
    }
    try {
      if (save) batch = [await save()];
      if (!batch.length) return;
      mark('sending');
      const result = await sendWorkspaceAgent('local', { session, threads: batch.map(target), instructions });
      mark(result);
      if (draft.dialog.current?.open) close();
    } catch (err) {
      const uncertain = err instanceof UnconfirmedDelivery;
      mark(uncertain ? 'unconfirmed' : undefined);
      const failure = err instanceof Error ? err : new Error(String(err));
      if (uncertain) close();
      if (draft.dialog.current?.open) setError(failure);
      else toast.error(failure.message);
    } finally {
      if (batch.length) void client.invalidateQueries({ queryKey: ['threads', session] });
      sending.current = false;
      setBusy(false);
    }
  }

  function ask(target: LocalTarget, body: string, saved: () => void) {
    return deliver([], '', async () => {
      let thread: CommentThread;
      if ('id' in target) {
        const reply = await replyToThread(target.id, body, DEFAULT_AUTHOR);
        thread = { ...target, version: reply.threadVersion, status: 'open', comments: [...target.comments, reply] };
      } else {
        thread = await createThread({ ...target, sessionId: session, body, author: DEFAULT_AUTHOR });
      }
      saved();
      void client.invalidateQueries({ queryKey: ['threads', session] });
      return thread;
    });
  }

  function close() {
    draft.close();
    setSelection(undefined);
  }

  function address(custom: boolean, thread?: CommentThread) {
    if (busy || !eligible.length || draft.dialog.current?.open) return;
    const batch = thread ? [thread] : eligible;
    if (!custom) return void deliver(batch, '');
    setError(null);
    setSelection({ id: thread?.id, key: batch.map(target).join(','), count: batch.length });
    draft.open();
  }

  const addressAll = useEffectEvent((custom: boolean) => address(custom));
  useEffect(() => {
    if (hidden) return;
    const label = busy ? 'Sending…' : !eligible.length && waiting ? 'Waiting for agent' : '';
    window.parent.postMessage({ source: 'diffity', kind: 'local-bulk', count: eligible.length, status: label, head: session }, origin);
    const receive = (event: MessageEvent) => {
      const m = event.data;
      if (event.source === window.parent && event.origin === origin && m?.source === 'diffity-host' &&
          m.kind === 'address-all' && m.head === session) addressAll(m.custom);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [hidden, busy, eligible.length, waiting, session, origin]);

  return <LocalAgent.Provider value={{ busy, status, ask, address: (t, custom) => address(custom, t) }}>
    {children}
    <AgentInstructionsDialog draft={draft} count={selection?.count ?? 0} blocked={busy ? undefined : blocked}
      pending={busy} error={error} onSend={text => void deliver(targets, text.trim())} onCancel={close} />
  </LocalAgent.Provider>;
}

export function LocalThreadAction({ thread }: { thread: CommentThread }) {
  const agent = useContext(LocalAgent);
  if (!agent || !canAddress(thread)) return null;
  const state = agent.status(thread);
  return <div className="px-4 pb-2 text-xs text-text-secondary">
    {state ? <div role="status" className="flex items-center gap-2">
      {state === 'unconfirmed' ? 'Delivery unconfirmed. Check the agent before sending again.'
        : <AgentProgress>{state === 'sending' ? 'Sending to workspace agent…'
          : state === 'queued' ? 'Queued · ' + waitingForReply : waitingForReply}</AgentProgress>}
      <OpenAgent />
    </div> : <AddressWithAgent disabled={false} sending={agent.busy}
      onSend={() => agent.address(thread, false)} onInstructions={() => agent.address(thread, true)} />}
  </div>;
}
