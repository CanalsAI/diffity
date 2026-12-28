import { LocalAgent, type LocalTarget } from './local-agent';
import { SendToAgent } from './agent-actions';
import { useRef, useEffect, useContext, useState } from 'react';
import { CommentDraftContext, useCommentDraftState } from './comment-drafts';

interface CommentFormProps {
  onSubmit: (body: string) => void;
  onCancel: () => void;
  placeholder?: string;
  submitLabel?: string;
  autoFocus?: boolean;
  lineLabel?: string;
  draftKey?: string;
  agentTarget?: LocalTarget;
  agentShortcut?: boolean;
  focusRequest?: object;
}

export function CommentForm(props: CommentFormProps) {
  const { onSubmit, onCancel, autoFocus = true, draftKey, focusRequest, agentTarget } = props;
  const agent = useContext(LocalAgent);
  const drafts = useContext(CommentDraftContext);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft, restored] = useCommentDraftState<{ body: string; focusRequest?: object } | null>(draftKey, null);
  const body = draft?.body ?? '';
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusedRequestRef = useRef(draft?.focusRequest);

  useEffect(() => {
    setDraft((previous) => previous ?? { body: '' });
  }, [setDraft]);

  useEffect(() => {
    if (autoFocus && textareaRef.current && (focusRequest ? focusedRequestRef.current !== focusRequest : !restored)) {
      textareaRef.current.focus({ preventScroll: true });
      if (focusRequest) {
        focusedRequestRef.current = focusRequest;
        setDraft((previous) => ({ body: previous?.body ?? '', focusRequest }));
      }
    }
  }, [autoFocus, restored, focusRequest, setDraft]);

  const send = agent && agentTarget && !('id' in agentTarget && agent.status(agentTarget))
    ? async (text: string) => {
      setSaving(true);
      await agent.ask(agentTarget, text, () => {
        // The editor may have remounted with newer text while the save was in flight.
        const current = draftKey && drafts ? drafts.get(draftKey) as typeof draft | undefined : draft;
        if (current?.body !== body) return;
        setDraft(null);
        onCancel();
      });
      setSaving(false);
    } : undefined;

  return (
    <CommentEditor
      textareaRef={textareaRef}
      saving={saving}
      agentBusy={agent?.busy}
      agentShortcut={props.agentShortcut}
      onSendToAgent={send}
      placeholder={props.placeholder}
      submitLabel={props.submitLabel}
      lineLabel={props.lineLabel}
      body={body}
      onChange={body => setDraft(previous => ({ ...previous, body }))}
      onCancel={() => { setDraft(null); onCancel(); }}
      onSubmit={text => { onSubmit(text); setDraft(null); }}
    />
  );
}

interface CommentEditorProps extends Omit<CommentFormProps, 'draftKey' | 'focusRequest' | 'agentTarget'> {
  onSendToAgent?: (text: string) => void;
  saving?: boolean;
  agentBusy?: boolean;
  body: string;
  onChange: (body: string) => void;
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  ariaLabel?: string;
  maxLength?: number;
  submitDisabled?: boolean;
  children?: React.ReactNode;
}

export function CommentEditor({
  body, onChange, onCancel, onSubmit, lineLabel, textareaRef, autoFocus, ariaLabel, maxLength, submitDisabled, children,
  onSendToAgent, saving, agentBusy, agentShortcut,
  placeholder = 'Leave a comment', submitLabel = 'Comment',
}: CommentEditorProps) {
  const handleSubmit = () => {
    const trimmed = body.trim();
    if (!trimmed || saving || submitDisabled) {
      return;
    }
    onSubmit(trimmed);
  };

  const sendDisabled = saving || agentBusy || !body.trim();
  const handleSend = () => {
    if (!sendDisabled) onSendToAgent?.(body.trim());
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (agentShortcut || (e.shiftKey && onSendToAgent)) {
        handleSend();
      } else {
        handleSubmit();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="rounded-lg overflow-hidden bg-bg-tertiary pt-2">
      {lineLabel && (
        <div className="px-3 pb-1.5 -mt-0.5">
          <span className="text-xs text-text-secondary font-medium">{lineLabel}</span>
        </div>
      )}
      <div className="mx-1.5 mb-0.5 rounded-md overflow-hidden">
        <textarea
          ref={textareaRef}
          aria-label={ariaLabel}
          autoFocus={autoFocus}
          maxLength={maxLength}
          disabled={saving}
          value={body}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          rows={3}
          className="w-full px-3 py-2 text-sm bg-bg text-text resize-y outline-none placeholder:text-text-muted min-h-[80px]"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2 px-1.5 pb-1.5">
        {children}
        <div className="flex-1" />
        <button
          disabled={saving}
          onClick={onCancel}
          className="px-3 py-1.5 text-xs font-medium rounded-md text-text-secondary hover:bg-hover transition-colors cursor-pointer"
        >
          Cancel
        </button>
        <button
          onClick={handleSubmit}
          title={agentShortcut ? undefined : '⌘/Ctrl+Enter'}
          aria-keyshortcuts={agentShortcut ? undefined : 'Meta+Enter Control+Enter'}
          disabled={saving || !body.trim() || submitDisabled}
          className="px-3 py-1.5 text-xs font-medium rounded-md bg-accent text-white hover:bg-accent-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
        >
          {submitLabel}
        </button>
        {onSendToAgent && <SendToAgent disabled={sendDisabled} sending={saving}
          title={agentShortcut ? '⌘/Ctrl+Enter or ⌘/Ctrl+Shift+Enter' : '⌘/Ctrl+Shift+Enter'}
          aria-keyshortcuts={agentShortcut
            ? 'Meta+Enter Control+Enter Meta+Shift+Enter Control+Shift+Enter'
            : 'Meta+Shift+Enter Control+Shift+Enter'}
          onClick={handleSend} />}
      </div>
    </div>
  );
}
