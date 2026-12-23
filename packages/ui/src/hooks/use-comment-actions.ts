import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CommentAuthor, CommentSide, CommentThread, LineSelection } from '../components/comments/types';
import * as api from '../lib/api';

export function useCommentActions(sessionId: string | null, enabled: boolean) {
  const queryClient = useQueryClient();

  const invalidateThreads = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['threads', sessionId] });
  }, [queryClient, sessionId]);

  const saveComment = useCallback(async (target: { id: string } | (LineSelection & { anchorContent?: string }), body: string, author: CommentAuthor) => {
    if (!enabled) return;
    if ('id' in target) {
      const { threadVersion, ...reply } = await api.replyToThread(target.id, body, author);
      // Address all must see the saved version before the next poll.
      const queryKey = ['threads', sessionId];
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<CommentThread[]>(queryKey, threads => threads?.map(thread => {
        if (thread.id !== target.id || thread.comments.some(c => c.id === reply.id)) return thread;
        return {
          ...thread, version: threadVersion, updatedAt: reply.createdAt,
          status: author.type === 'user' ? 'open' : thread.status,
          comments: [...thread.comments, reply],
        };
      }));
      invalidateThreads();
      return { id: target.id, version: threadVersion };
    }
    if (!sessionId) return;
    const thread = await api.createThread({ sessionId, ...target, body, author });
    invalidateThreads();
    return thread;
  }, [enabled, sessionId, invalidateThreads, queryClient]);

  const addThread = useCallback((filePath: string, side: CommentSide, startLine: number, endLine: number, body: string, author: CommentAuthor, anchorContent?: string) => {
    void saveComment({ filePath, side, startLine, endLine, anchorContent }, body, author);
  }, [saveComment]);

  const addReply = useCallback((id: string, body: string, author: CommentAuthor) => {
    void saveComment({ id }, body, author);
  }, [saveComment]);

  const resolveThread = useCallback((threadId: string) => {
    if (!enabled) {
      return;
    }
    api.updateThreadStatus(threadId, 'resolved').then(() => {
      invalidateThreads();
    });
  }, [enabled, invalidateThreads]);

  const unresolveThread = useCallback((threadId: string) => {
    if (!enabled) {
      return;
    }
    api.updateThreadStatus(threadId, 'open').then(() => {
      invalidateThreads();
    });
  }, [enabled, invalidateThreads]);

  const dismissThread = useCallback((threadId: string) => {
    if (!enabled) {
      return;
    }
    api.updateThreadStatus(threadId, 'dismissed').then(() => {
      invalidateThreads();
    });
  }, [enabled, invalidateThreads]);

  const editComment = useCallback((commentId: string, body: string) => {
    if (!enabled) {
      return;
    }
    api.editComment(commentId, body).then(() => {
      invalidateThreads();
    });
  }, [enabled, invalidateThreads]);

  const deleteComment = useCallback((threadId: string, commentId: string) => {
    if (!enabled) {
      return;
    }
    api.deleteComment(commentId).then(() => {
      invalidateThreads();
    });
  }, [enabled, invalidateThreads]);

  const deleteThread = useCallback((threadId: string) => {
    if (!enabled) {
      return;
    }
    api.deleteThread(threadId).then(() => {
      invalidateThreads();
    });
  }, [enabled, invalidateThreads]);

  const deleteAllThreads = useCallback(() => {
    if (!enabled || !sessionId) {
      return;
    }
    api.deleteAllThreads(sessionId).then(() => {
      invalidateThreads();
    });
  }, [enabled, sessionId, invalidateThreads]);

  return {
    saveComment,
    addThread,
    addReply,
    resolveThread,
    unresolveThread,
    dismissThread,
    editComment,
    deleteComment,
    deleteThread,
    deleteAllThreads,
  };
}

export type CommentActions = ReturnType<typeof useCommentActions>;
