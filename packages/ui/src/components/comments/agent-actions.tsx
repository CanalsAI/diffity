import { useCallback, useEffect, useEffectEvent, useRef, useState, type ComponentProps } from 'react';
import { useCommentDraftState } from './comment-drafts';
import { ProgressLabel } from '../icons/spinner';
import { ChevronDownIcon } from '../icons/chevron-down-icon';
import { reviewHost } from '../../hooks/use-review-host';

export function OpenAgent() {
  const host = reviewHost();
  return host && <button className="text-xs text-accent hover:underline" onClick={() =>
    window.parent.postMessage({ source: 'diffity', kind: 'open-agent' }, host.origin)}>Open agent</button>;
}

export function reportBulkSent() {
  const host = reviewHost();
  if (host) window.parent.postMessage({ source: 'diffity', kind: 'bulk-sent' }, host.origin);
}

export function AgentProgress({ children, queued }: { children?: string; queued?: boolean }) {
  return <ProgressLabel>{queued && 'Queued · '}{children ?? 'Waiting for the agent’s reply here…'}</ProgressLabel>;
}

export const primaryActionClass = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50';

export function SendToAgent({ onInstructions, instructionsDisabled, sending, ...button }: ComponentProps<'button'> & {
  onInstructions?: () => void;
  instructionsDisabled?: boolean;
  sending?: boolean;
}) {
  const send = <button {...button} className={primaryActionClass + (onInstructions ? ' rounded-r-none' : '')}>
    {sending ? 'Sending…' : 'Send to agent'}
  </button>;
  if (!onInstructions) return send;
  return <div className="flex">
    {send}
    <button className={primaryActionClass + ' group/instructions relative rounded-l-none border-l border-white/40'}
      aria-label="Add instructions" disabled={instructionsDisabled} onClick={onInstructions}>
      <ChevronDownIcon />
      <span aria-hidden="true" className="pointer-events-none invisible absolute top-full left-1/2 z-30 mt-1 w-max -translate-x-1/2 rounded border border-border bg-bg-secondary px-2 py-1 text-xs text-text shadow-md group-hover/instructions:visible group-focus-visible/instructions:visible">
        Add instructions
      </span>
    </button>
  </div>;
}

export function useAgentInstructions() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useCommentDraftState('bulk:draft', '');
  const close = useCallback(() => {
    dialog.current?.close();
    setText('');
  }, [setText]);
  const open = useCallback(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  return { dialog, text, setText, open, close };
}

export function AgentInstructionsDialog({ draft, head, pr, target, count, waiting, blocked, pending, error, onSend, reset }: {
  head?: string;
  pr?: string;
  target: string;
  waiting: boolean;
  draft: ReturnType<typeof useAgentInstructions>;
  count: number;
  blocked?: string;
  pending: boolean;
  error: Error | null;
  onSend: (text: string) => void;
  reset: () => void;
}) {
  const { dialog, text, setText, open, close } = draft;
  const [selection, setSelection] = useState<{ target: string; count: number }>();
  const status = pending ? 'Sending…' : !count && waiting ? 'Waiting for agent' : '';
  const addressAll = useEffectEvent((custom: boolean) => {
    if (!count || pending || dialog.current?.open) return;
    setSelection({ target, count });
    if (custom) {
      reset();
      open();
    } else onSend('');
  });
  useEffect(() => {
    const origin = reviewHost()?.origin;
    if (!origin || !head) return;
    const receive = (event: MessageEvent) => {
      const m = event.data;
      if (event.source === window.parent && event.origin === origin && m?.source === 'diffity-host' &&
          m.kind === 'address-all' && m.pr === pr && m.head === head) addressAll(m.custom);
    };
    window.addEventListener('message', receive);
    window.parent.postMessage({ source: 'diffity', kind: pr ? 'review-bulk' : 'local-bulk', pr, head, count, status }, origin);
    return () => window.removeEventListener('message', receive);
  }, [head, pr, count, status]);

  const onCancel = () => { close(); reset(); };
  const changed = selection && selection.target !== target;
  const warning = blocked ?? (changed ? 'The open threads changed. Copy your instructions and reopen Address all with agent.' : undefined);
  return <dialog ref={dialog} onCancel={e => { e.preventDefault(); if (!pending) onCancel(); }}
    className="m-auto w-lg max-w-full rounded-lg border border-border bg-bg p-4 text-text backdrop:bg-black/50">
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (!warning && !pending && count) onSend(text); }}>
      <label className="block text-sm">Private instructions for {selection?.count} open {selection?.count === 1 ? 'thread' : 'threads'}
        <textarea autoFocus disabled={pending} rows={4} className="mt-2 block w-full rounded border border-border bg-bg-secondary p-2"
          value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }} />
      </label>
      {warning && !pending && <p role="status" className="text-sm">{warning}</p>}
      {error && <p role="alert" className="text-sm text-deleted">{error.message}</p>}
      <div className="flex gap-2 text-sm">
        <SendToAgent type="submit" disabled={pending || !!warning || !count} />
        <button type="button" disabled={pending} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </dialog>;
}
