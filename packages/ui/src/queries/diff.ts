import { queryOptions } from '@tanstack/react-query';
import { fetchDiff } from '../lib/api';

export function diffOptions(hideWhitespace: boolean, ref?: string) {
  return queryOptions({
    queryKey: ['diff', hideWhitespace, ref ?? null],
    queryFn: async () => {
      const requestStartedAt = performance.now();
      const diff = await fetchDiff(hideWhitespace, ref);
      return { ...diff, requestStartedAt };
    },
    refetchOnReconnect: false,
  });
}
