// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider, useLoaderData } from 'react-router';
import { parseDiff } from '../../parser/src/parse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/lib/api';
import { queryClient } from '../src/lib/query-client';
import { diffOptions } from '../src/queries/diff';
import DiffRoute, { clientLoader } from '../src/routes/diff';
import type { CommentThread } from '../src/components/comments/types';

const path = 'file name.txt';
const diff = {
  ...parseDiff([
    'diff --git a/file name.txt b/file name.txt',
    '--- a/file name.txt\t',
    '+++ b/file name.txt\t',
    '@@ -1 +1 @@',
    '-before',
    '+after',
  ].join('\n')),
  viewedState: { viewed: [], viewedAt: {} },
};

function renderReview() {
  const router = createMemoryRouter([{
    path: '/diff',
    loader: ({ request }) => clientLoader({ request } as Parameters<typeof clientLoader>[0]),
    Component: () => <DiffRoute loaderData={useLoaderData<typeof clientLoader>()} />,
  }], { initialEntries: ['/diff?ref=work'] });
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);
  vi.spyOn(api, 'fetchRepoInfo').mockResolvedValue({
    root: '/repo', name: 'repo', branch: 'feature', hostname: 'local', description: '',
    github: { owner: 'example', repo: 'repo' }, sessionId: 'session',
    capabilities: { reviews: true, staleness: true, revert: true },
  });
  vi.spyOn(api, 'fetchDiffSummary').mockResolvedValue({ files: [path], fileCount: 1, threshold: 500 });
  vi.spyOn(api, 'fetchDiff').mockResolvedValue(diff);
  vi.spyOn(api, 'fetchDiffFingerprint').mockResolvedValue({ fingerprint: 'current', hasChanges: true });
  vi.spyOn(api, 'fetchThreads').mockResolvedValue([]);
  vi.spyOn(api, 'fetchGitHubDetails').mockResolvedValue({
    prNumber: 42, prTitle: 'Example', prUrl: 'https://github.com/example/repo/pull/42',
    headSha: 'abc', prCreatedAt: '2026-01-01',
  });
  vi.spyOn(api, 'fetchReviewCommentCount').mockResolvedValue(0);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('progressive review', () => {
  it('keeps Pull available if the count refresh fails after a successful push', async () => {
    vi.mocked(api.fetchReviewCommentCount).mockResolvedValueOnce(0).mockRejectedValue(new Error('Unavailable'));
    vi.mocked(api.fetchThreads).mockResolvedValue([{
      id: 'thread', filePath: path, status: 'open', side: 'new', startLine: 1, endLine: 1,
      comments: [{ id: 'comment', body: 'Review note', author: { name: 'Reviewer', type: 'user' }, createdAt: '2026-01-01' }],
    }]);
    vi.spyOn(api, 'pushCommentsToGitHub').mockResolvedValue({ pushed: 1, failed: 0, skipped: 0, errors: [] });

    renderReview();
    fireEvent.click(await screen.findByRole('button', { name: '#42' }));
    await screen.findByText('0 comments on GitHub');
    fireEvent.click(screen.getByRole('button', { name: 'Push to PR' }));

    await screen.findByText('Comment count unavailable');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pull from PR' }).disabled).toBe(false);
  });

  it('selects a file with spaces while loading and opens the PR dialog before comments arrive', async () => {
    const patch = Promise.withResolvers<typeof diff>();
    const threads = Promise.withResolvers<CommentThread[]>();
    const count = Promise.withResolvers<number>();
    vi.mocked(api.fetchDiff).mockReturnValueOnce(patch.promise);
    vi.mocked(api.fetchThreads).mockReturnValue(threads.promise);
    vi.mocked(api.fetchReviewCommentCount).mockReturnValue(count.promise);
    vi.spyOn(api, 'pullCommentsFromGitHub').mockResolvedValue({ pulled: 0, skipped: 0 });
    vi.stubGlobal('CSS', { escape: (id: string) => id.replace(/\W/g, '\\$&') });
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: scrollIntoView, configurable: true });
    try {
      queryClient.setQueryData(diffOptions(false, 'work').queryKey, { ...diff, files: [], requestStartedAt: 0 });
      renderReview();
      const filter = await screen.findByPlaceholderText('Filter files...');
      fireEvent.change(filter, { target: { value: 'file name' } });
      fireEvent.click(screen.getByRole('button', { name: path }));
      await act(async () => patch.resolve(diff));

      await waitFor(() => expect(scrollIntoView.mock.contexts).toContain(document.getElementById('file-' + encodeURIComponent(diff.files[0].newPath))));
      expect(screen.getByPlaceholderText('Filter files...')).toBe(filter);
      expect((filter as HTMLInputElement).value).toBe('file name');
      fireEvent.click(await screen.findByRole('button', { name: '#42' }));
      expect(screen.getByText('Loading local comments…')).toBeDefined();
      expect(screen.queryByText('0 local comments')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Pull from PR' }));
      await waitFor(() => expect(api.pullCommentsFromGitHub).toHaveBeenCalledWith('session'));
      await act(async () => { threads.resolve([]); count.resolve(0); });

      expect(await screen.findByText('0 local comments')).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Pull from PR' })).toBeNull();
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('keeps a newer Viewed click across an older filtered refresh, then accepts a fresh snapshot', async () => {
    vi.spyOn(api, 'markFileViewed').mockResolvedValue();
    renderReview();
    const original = await screen.findByRole('checkbox', { name: 'Viewed' });
    const filtered = Promise.withResolvers<typeof diff>();
    vi.mocked(api.fetchDiff).mockReturnValueOnce(filtered.promise);
    fireEvent.click(screen.getByTitle('More options'));
    fireEvent.click(screen.getByText('Hide whitespace'));
    await waitFor(() => expect(api.fetchDiff).toHaveBeenCalledWith(true, 'work'));
    expect(screen.getByRole('checkbox', { name: 'Viewed' })).toBe(original);
    await act(async () => filtered.resolve(diff));
    const checkbox = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Viewed' });
    const oldSnapshot = Promise.withResolvers<typeof diff>();
    vi.mocked(api.fetchDiff).mockClear().mockReturnValueOnce(oldSnapshot.promise);
    let refresh!: Promise<void>;
    act(() => { refresh = queryClient.invalidateQueries({ queryKey: ['diff'] }); });
    await waitFor(() => expect(api.fetchDiff).toHaveBeenCalledTimes(1));
    expect(api.fetchDiff).toHaveBeenCalledWith(true, 'work');

    fireEvent.click(checkbox);
    await waitFor(() => expect(api.markFileViewed).toHaveBeenCalledWith(diff.files[0].newPath, 'work'));
    await act(async () => { oldSnapshot.resolve(diff); await refresh; });

    expect(checkbox.checked).toBe(true);
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['diff'] }); });
    await waitFor(() => expect(checkbox.checked).toBe(false));
  });

  it('shows a refresh action if the first edit arrives after an empty summary', async () => {
    const oldPatch = Promise.withResolvers<typeof diff>();
    vi.mocked(api.fetchDiff).mockReturnValueOnce(oldPatch.promise);
    const pending = queryClient.prefetchQuery(diffOptions(false, 'work'));
    vi.mocked(api.fetchDiffSummary).mockResolvedValueOnce({ files: [], fileCount: 0, threshold: 500 });
    renderReview();

    expect(await screen.findByText('No changes found')).toBeDefined();
    await act(async () => { oldPatch.resolve(diff); await pending; });
    expect(screen.getByText('No changes found')).toBeDefined();
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));

    expect(await screen.findByRole('checkbox', { name: 'Viewed' })).toBeDefined();
  });
});
