import { useContext, useRef } from 'react';
import { useCommentDraftState } from './comment-drafts';
import type { CommentThread as CommentThreadType } from './types';
import { isThreadResolved } from './types';
import { CommentBubble } from './comment-bubble';
import { LocalAgent, LocalThreadStatus } from './local-agent';
import { CommentForm } from './comment-form';
import { TrashIcon } from '../icons/trash-icon';
import { cn } from '../../lib/cn';

interface ThreadCardProps {
  thread: CommentThreadType;
  onEditComment: (commentId: string, body: string) => void;
  onDeleteComment: (commentId: string) => void;
  onDeleteThread: () => void;
  onReply?: (body: string) => void;
  onResolve?: () => void;
  onUnresolve?: () => void;
  headerLeft?: React.ReactNode;
  headerRight?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}

export function ThreadCard(props: ThreadCardProps) {
  const {
    thread,
    onEditComment,
    onDeleteComment,
    onDeleteThread,
    onReply,
    onResolve,
    onUnresolve,
    headerLeft,
    headerRight,
    className,
    children,
  } = props;
  const [replyMode, setReplyMode, restored] = useCommentDraftState<'agent' | 'comment' | null>(`reply-open:${thread.id}`, null);
  const skipInitialFocus = useRef(restored);
  const resolved = isThreadResolved(thread);
  const agent = useContext(LocalAgent);
  const latest = thread.comments.at(-1);
  const agentReply = agent && latest?.author.type === 'agent';
  function openReply() {
    skipInitialFocus.current = false;
    setReplyMode(agentReply ? 'agent' : 'comment');
  }

  return (
    <div className={cn('rounded-lg overflow-hidden', className)} data-thread-id={thread.id}>
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5">
        <div className="flex items-center gap-2">
          {headerLeft}
        </div>
        <div className="flex items-center gap-1">
          {onResolve && onUnresolve && (
            resolved ? (
              <button
                onClick={onUnresolve}
                className="text-[11px] text-text-muted hover:text-text-secondary transition-colors cursor-pointer"
              >
                Reopen
              </button>
            ) : (
              <button
                onClick={onResolve}
                className="text-[11px] text-text-muted hover:text-text-secondary transition-colors cursor-pointer"
              >
                Resolve
              </button>
            )
          )}
          {headerRight}
          <button
            onClick={onDeleteThread}
            className="text-text-muted hover:text-deleted transition-colors cursor-pointer ml-1"
            title="Delete thread"
          >
            <TrashIcon className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      {children}
      <div className="px-1.5">
        {thread.comments.map((comment) => (
          <CommentBubble
            key={comment.id}
            comment={comment}
            onReplyToAgent={onReply && agentReply && comment === latest && !replyMode ? openReply : undefined}
            onEdit={(body) => onEditComment(comment.id, body)}
            onDelete={() => onDeleteComment(comment.id)}
          />
        ))}
      </div>
      {!replyMode && <LocalThreadStatus thread={thread} />}
      {onReply && (
        replyMode ? (
          <div className="px-3 pb-2">
            <CommentForm
              agentTarget={thread}
              draftKey={`reply:${thread.id}`}
              autoFocus={!skipInitialFocus.current}
              onSubmit={(body) => {
                onReply(body);
                setReplyMode(null);
              }}
              onCancel={() => setReplyMode(null)}
              agentShortcut={replyMode === 'agent'}
              placeholder={replyMode === 'agent' ? 'Ask a follow-up privately' : 'Reply...'}
              submitLabel={replyMode === 'agent' ? 'Comment' : 'Reply'}
            />
          </div>
        ) : !agentReply && (
          <div className="px-4 pb-2">
            <button
              onClick={openReply}
              className="text-xs text-accent hover:text-accent-hover transition-colors cursor-pointer"
            >
              Reply
            </button>
          </div>
        )
      )}
    </div>
  );
}
