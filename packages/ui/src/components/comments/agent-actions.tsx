import { useCallback, useRef } from 'react';
import { useCommentDraftState } from './comment-drafts';
import { Spinner } from '../icons/spinner';
import { ChevronDownIcon } from '../icons/chevron-down-icon';
import { reviewHost } from '../../hooks/use-review-host';

export function OpenAgent() {
  const host = reviewHost();
  return host && <button className="text-xs text-accent hover:underline" onClick={() =>
    window.parent.postMessage({ source: 'diffity', kind: 'open-agent' }, host.origin)}>Open agent</button>;
}

export function AgentProgress({ children, queued }: { children?: string; queued?: boolean }) {
  return <span className="inline-flex items-center gap-1.5"><Spinner className="size-3 motion-reduce:animate-none" />{queued && 'Queued · '}{children ?? 'Waiting for the agent’s reply here…'}</span>;
}

export const primaryActionClass = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50';

export function AddressWithAgent({ disabled, sending, onSend, onInstructions }: {
  disabled: boolean; sending: boolean; onSend: () => void; onInstructions: () => void;
}) {
  return <div className="flex">
    <button disabled={disabled || sending} className={primaryActionClass + ' rounded-r-none'} onClick={onSend}>Address with agent</button>
    <button className={primaryActionClass + ' group/instructions relative rounded-l-none border-l border-white/40'}
      aria-label="Add instructions" disabled={sending} onClick={onInstructions}>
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

export function AgentInstructionsDialog({ draft, count, blocked, pending, error, onSend, onCancel }: {
  draft: ReturnType<typeof useAgentInstructions>;
  count: number;
  blocked?: string;
  pending: boolean;
  error: Error | null;
  onSend: (text: string) => void;
  onCancel: () => void;
}) {
  const { dialog, text, setText } = draft;
  return <dialog ref={dialog} onCancel={e => { e.preventDefault(); if (!pending) onCancel(); }}
    className="m-auto w-lg max-w-full rounded-lg border border-border bg-bg p-4 text-text backdrop:bg-black/50">
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (!blocked && !pending && count) onSend(text); }}>
      <label className="block text-sm">Private instructions for {count} open {count === 1 ? 'thread' : 'threads'}
        <textarea autoFocus disabled={pending} rows={4} className="mt-2 block w-full rounded border border-border bg-bg-secondary p-2"
          value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }} />
      </label>
      {blocked && !pending && <p role="status" className="text-sm">{blocked}</p>}
      {error && <p role="alert" className="text-sm text-deleted">{error.message}</p>}
      <div className="flex gap-2 text-sm">
        <button disabled={pending || !!blocked || !count} className="rounded bg-accent px-3 py-1 text-white">Send to agent</button>
        <button type="button" disabled={pending} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </dialog>;
}
