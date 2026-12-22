import { queryOptions } from '@tanstack/react-query';
import { fetchFileContent } from '../lib/api';

export function fileContentOptions(filePath: string, enabled: boolean, ref?: string, blob?: string) {
  return queryOptions({
    queryKey: ['file-content', filePath, ref, blob],
    staleTime: blob ? Infinity : 0,
    queryFn: () => fetchFileContent(filePath, ref, blob),
    enabled,
  });
}
