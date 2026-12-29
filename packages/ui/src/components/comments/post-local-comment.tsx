import { createContext, useContext } from 'react';
import { skipToken, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { pushCommentsToGitHub, type GitHubDetails } from '../../lib/api';
import { ProgressLabel } from '../icons/spinner';
import { GENERAL_THREAD_FILE_PATH, isThreadResolved, type CommentThread } from './types';

export const LocalPullRequest = createContext<GitHubDetails | null>(null);

export function PostLocalComment({ thread }: { thread: CommentThread }) {
  const pr = useContext(LocalPullRequest);
  if (!pr || thread.comments.length !== 1 || isThreadResolved(thread) || thread.filePath === GENERAL_THREAD_FILE_PATH) return null;
  return <PostButton thread={thread} pr={pr} />;
}

function PostButton({ thread, pr }: { thread: CommentThread; pr: GitHubDetails }) {
  const key = ['post-local-comment', pr.prUrl, pr.headSha, thread.id];
  const pending = useIsMutating({ mutationKey: key }) > 0;
  const client = useQueryClient();
  const body = thread.comments[0].body;
  const receiptKey = JSON.stringify(key);
  const { data: posted } = useQuery<string | null>({
    queryKey: key, queryFn: skipToken, gcTime: Infinity,
    initialData: () => { try { return sessionStorage.getItem(receiptKey); } catch { return null; } },
  });
  const post = useMutation({
    mutationKey: key, retry: false,
    mutationFn: async () => {
      const result = await pushCommentsToGitHub([{ filePath: thread.filePath, side: thread.side === 'old' ? 'LEFT' : 'RIGHT',
        startLine: thread.startLine === thread.endLine ? null : thread.startLine, endLine: thread.endLine, body }], pr);
      if (result.failed) throw new Error(result.errors.join('\n'));
      client.setQueryData(key, body);
      try { sessionStorage.setItem(receiptKey, body); } catch {}
    },
  });
  return <div className="text-xs">
    {posted === body ? <a href={pr.prUrl} target="_blank" rel="noreferrer" className="text-accent">Posted on GitHub</a> :
      <button disabled={pending} className="text-accent hover:underline" onClick={() => {
        if (!client.isMutating({ mutationKey: key })) post.mutate();
      }}>{pending ? <ProgressLabel>Posting…</ProgressLabel> : 'Post to GitHub'}</button>}
    {post.error && <p role="alert" className="text-deleted">{post.error.message}</p>}
  </div>;
}
