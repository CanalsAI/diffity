import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { repoInfoOptions } from '../src/queries/info';
import { reviewThreadsOptions } from '../src/hooks/use-review-threads';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([{ threads: [] }, { threads: [{ id: 'inline-comment' }] }])(
  'reuses the threads included with repo info ($threads)',
  async ({ threads }) => {
    const queryClient = new QueryClient();
    const fetch = vi.fn().mockResolvedValue(Response.json({ sessionId: 'review', threads }));
    vi.stubGlobal('fetch', fetch);

    await queryClient.ensureQueryData(repoInfoOptions('staged', true));
    const result = await queryClient.fetchQuery(reviewThreadsOptions('review'));

    expect(result).toEqual(threads);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('/api/info?ref=staged&includeThreads=true');
  },
);

it('uses the regular threads request when repo info omits them', async () => {
  const queryClient = new QueryClient();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ sessionId: 'review' }))
    .mockResolvedValueOnce(Response.json([{ id: 'inline-comment' }]));
  vi.stubGlobal('fetch', fetch);

  await queryClient.ensureQueryData(repoInfoOptions('work', true));
  expect(await queryClient.fetchQuery(reviewThreadsOptions('review'))).toEqual([{ id: 'inline-comment' }]);
  expect(fetch.mock.calls[1][0]).toBe('/api/threads?session=review');
});
