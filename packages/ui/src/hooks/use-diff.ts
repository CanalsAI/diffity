import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { diffOptions } from '../queries/diff';

export function useDiff(hideWhitespace = false, ref?: string) {
  const { data, error } = useQuery({
    ...diffOptions(hideWhitespace, ref),
    refetchOnMount: false,
    placeholderData: keepPreviousData,
    throwOnError: (_, query) => query.state.data === undefined,
  });
  return { data, error: error?.message ?? null };
}
