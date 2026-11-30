import { useQuery } from '@tanstack/react-query';
import { diffOptions } from '../queries/diff';

export function useDiff(hideWhitespace = false, ref?: string) {
  const { data, error } = useQuery({ ...diffOptions(hideWhitespace, ref), refetchOnMount: false, throwOnError: true });
  return { data, error: error?.message ?? null };
}
