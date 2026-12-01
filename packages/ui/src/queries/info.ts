import { queryOptions } from '@tanstack/react-query';
import { fetchRepoInfo } from '../lib/api';
import { reviewThreadsOptions } from '../hooks/use-review-threads';

export function repoInfoOptions(ref?: string, includeThreads = false) {
  return queryOptions({
    queryKey: ['repo-info', ref],
    queryFn: async ({ client }) => {
      const { threads, ...info } = await fetchRepoInfo(ref, includeThreads);
      if (threads && info.sessionId) {
        const key = reviewThreadsOptions(info.sessionId).queryKey;
        if (!client.getQueryData(key)) client.setQueryData(key, threads);
      }
      return info;
    },
  });
}
