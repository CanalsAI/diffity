import { useRef, useEffect } from 'react';
import { useCommentDraftState } from './comment-drafts';
import type { Comment, CommentAuthor } from './types';
import { PencilIcon } from '../icons/pencil-icon';
import { TrashIcon } from '../icons/trash-icon';
import { MarkdownContent } from '../layout/markdown-content';

interface CommentBubbleProps {
  comment: Comment;
  onEdit?: (body: string) => void;
  onDelete?: () => void;
  onReplyToAgent?: () => void;
}

export function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHr = Math.floor(diffMin / 60);
  const diffDays = Math.floor(diffHr / 24);

  if (diffSec < 60) {
    return 'just now';
  }
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  if (diffHr < 24) {
    return `${diffHr}h ago`;
  }
  if (diffDays < 30) {
    return `${diffDays}d ago`;
  }
  return date.toLocaleDateString();
}

function AuthorAvatar(props: CommentAuthor) {
  const { name, avatarUrl, type } = props;

  if (avatarUrl) {
    return (
      <img src={avatarUrl} alt={name} className="w-5 h-5 rounded-full" />
    );
  }

  if (type === 'agent') {
    return <span className="flex size-5 items-center justify-center rounded-full bg-accent/20 text-accent">
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <path d="M12 7V3H9M2 13h2m16 0h2M9 12v2m6-2v2" />
        <rect x="4" y="7" width="16" height="13" rx="4" />
      </svg>
    </span>;
  }
  const initial = name.charAt(0).toUpperCase();

  return (
    <div className="w-5 h-5 rounded-full bg-text-muted flex items-center justify-center text-white text-[10px] font-medium">
      {initial}
    </div>
  );
}

export function CommentCard({ author, header, children, onReplyToAgent }: {
  onReplyToAgent?: () => void;
  author: CommentAuthor;
  header: React.ReactNode;
  children: React.ReactNode;
}) {
  const background = author.type === 'agent' ? 'bg-accent/8 ring-1 ring-inset ring-accent/30' : 'bg-bg';
  return <div className={`rounded-lg px-3 py-2.5 ${background}`}>
    <div className="mb-1.5 flex flex-wrap items-center gap-2">
      <AuthorAvatar {...author} />
      <span className="text-xs font-semibold text-text">{author.name}</span>
      {header}
    </div>
    <div className="pl-7 text-sm text-text">
      {children}
      {onReplyToAgent && <button className="mt-2 rounded-md border border-accent/30 bg-bg/50 px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-accent/10" onClick={onReplyToAgent}>Reply to agent</button>}
    </div>
  </div>;
}

export function CommentBubble(props: CommentBubbleProps) {
  const { comment, onEdit, onDelete } = props;
  const [editDraft, setEditDraft, restored] = useCommentDraftState<{ body: string } | null>(`edit:${comment.id}`, null);
  const isEditing = editDraft !== null;
  const editBody = editDraft?.body ?? comment.body;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const skipInitialFocus = useRef(restored);

  useEffect(() => {
    if (skipInitialFocus.current) {
      return;
    }
    if (isEditing && textareaRef.current) {
      textareaRef.current.focus();
      textareaRef.current.selectionStart = textareaRef.current.value.length;
    }
  }, [isEditing]);

  const handleSave = () => {
    const trimmed = editBody.trim();
    if (!trimmed || trimmed === comment.body) {
      setEditDraft(null);
      return;
    }
    onEdit?.(trimmed);
    setEditDraft(null);
  };

  const handleCancel = () => {
    setEditDraft(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSave();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCancel();
    }
  };

  return (
    <div className="px-1.5 py-1 first:pt-1.5 last:pb-1.5 group">
      <CommentCard
        author={comment.author}
        onReplyToAgent={props.onReplyToAgent}
        header={<>
          {comment.author.type === 'agent' && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-accent/15 text-accent font-medium">bot</span>
          )}
          <span className="text-[11px] text-text-muted">{formatRelativeTime(comment.createdAt)}</span>
          {!isEditing && onEdit && onDelete && (
            <div className="ml-auto flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              {comment.author.type === 'user' && (
                <button
                  onClick={() => {
                    skipInitialFocus.current = false;
                    setEditDraft({ body: comment.body });
                  }}
                  className="text-text-muted hover:text-text cursor-pointer"
                  title="Edit comment"
                >
                  <PencilIcon className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                onClick={onDelete}
                className="text-text-muted hover:text-deleted cursor-pointer"
                title="Delete comment"
              >
                <TrashIcon className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </>}
      >
        {isEditing ? (
          <div>
            <textarea
              ref={textareaRef}
              value={editBody}
              onChange={(e) => setEditDraft({ body: e.target.value })}
              onKeyDown={handleKeyDown}
              rows={3}
              className="w-full px-3 py-2 text-sm bg-bg-tertiary text-text resize-y outline-none rounded-md min-h-[60px]"
            />
            <div className="flex items-center gap-2 mt-1.5">
              <div className="flex-1" />
              <button
                onClick={handleCancel}
                className="px-3 py-1 text-xs font-medium rounded-md text-text-secondary hover:bg-hover transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handleSave}
                disabled={!editBody.trim()}
                className="px-3 py-1 text-xs font-medium rounded-md bg-accent text-white hover:bg-accent-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                Save
              </button>
            </div>
          </div>
        ) : (
          <MarkdownContent content={comment.body} />
        )}
      </CommentCard>
    </div>
  );
}
