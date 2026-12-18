import { useRef, useEffect } from 'react';
import { useCommentDraftState } from './comment-drafts';

interface CommentFormProps {
  onSubmit: (body: string) => void;
  onCancel: () => void;
  placeholder?: string;
  submitLabel?: string;
  autoFocus?: boolean;
  lineLabel?: string;
  draftKey?: string;
  focusRequest?: object;
}

export function CommentForm(props: CommentFormProps) {
  const { onSubmit, onCancel, autoFocus = true, draftKey, focusRequest } = props;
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

  return (
    <CommentEditor
      textareaRef={textareaRef}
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

interface CommentEditorProps extends Omit<CommentFormProps, 'draftKey' | 'focusRequest'> {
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
  placeholder = 'Leave a comment', submitLabel = 'Comment',
}: CommentEditorProps) {
  const handleSubmit = () => {
    const trimmed = body.trim();
    if (!trimmed || submitDisabled) {
      return;
    }
    onSubmit(trimmed);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSubmit();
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
          onClick={onCancel}
          className="px-3 py-1.5 text-xs font-medium rounded-md text-text-secondary hover:bg-hover transition-colors cursor-pointer"
        >
          Cancel
        </button>
        <button
          onClick={handleSubmit}
          disabled={!body.trim() || submitDisabled}
          className="px-3 py-1.5 text-xs font-medium rounded-md bg-accent text-white hover:bg-accent-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}
