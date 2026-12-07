import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPublishedReview } from '../src/published-review.js';

function page<T>(nodes: T[], endCursor: string | null = null) {
  return { nodes, pageInfo: { endCursor, hasNextPage: endCursor !== null } };
}

const revision = { headRefOid: 'head', baseRefOid: 'base' };
const initial = {
  ...revision, url: 'https://github.com/org/repo/pull/1', title: 'Title', headRefName: 'feature', changedFiles: 1,
  comments: page([]), reviews: page([]), reviewThreads: page([]),
};
const response = (pullRequest: object) => JSON.stringify({ data: { repository: { pullRequest } } });

for (const field of ['headRefOid', 'baseRefOid']) {
  test('rejects a patch if ' + field + ' changed during loading', async () => {
    const read = async (...args: string[]) => {
      if (args[0] === '-H') return 'patch';
      return response(args.join(' ').includes('changedFiles') ? initial : { ...revision, [field]: 'updated' });
    };

    await assert.rejects(getPublishedReview('org', 'repo', 1, read), /PR changed/);
  });
}

test('keeps submitted replies across pages and excludes private review drafts', async () => {
  const submitted = { author: { login: 'Ben' }, body: 'published', createdAt: '2026-01-01', url: 'root', diffHunk: '@@', state: 'SUBMITTED' };
  const pending = { ...submitted, body: 'draft', state: 'PENDING' };
  const threads = [{ id: 'one', comments: page([submitted], 'next') }, { id: 'two', comments: page([pending]) }];
  const read = async (...args: string[]) => {
    if (args[0] === '-H') return 'patch';
    const query = args.join(' ');
    if (query.includes('node(id:')) {
      assert.ok(query.includes('cursor=next'));
      return JSON.stringify({ data: { node: { comments: page([pending, { ...submitted, body: 'published reply' }]) } } });
    }
    if (query.includes('changedFiles')) {
      assert.match(query, /diffHunk state/);
      return response({ ...initial, reviewThreads: page(threads), reviews: page([pending]) });
    }
    return response(revision);
  };

  const review = await getPublishedReview('org', 'repo', 1, read);

  assert.deepEqual(review.threads.map(t => [t.url, t.comments.map(c => c.body)]), [['root', ['published', 'published reply']]]);
});

test('keeps originalLine when a deleted line has no line', async () => {
  const submitted = { author: { login: 'Ben' }, body: 'deleted', createdAt: '2026-01-02', url: 'root', diffHunk: '@@ -4 +3,0 @@', state: 'SUBMITTED' };
  const thread = { id: 'one', path: 'a.ts', line: null, originalLine: 4, diffSide: 'LEFT', isOutdated: false, isResolved: false, comments: page([submitted]) };
  const read = async (...args: string[]) => {
    if (args[0] === '-H') return 'patch';
    const query = args.join(' ');
    if (query.includes('changedFiles')) {
      assert.match(query, /originalLine/);
      return response({ ...initial, reviewThreads: page([thread]) });
    }
    return response(revision);
  };

  const review = await getPublishedReview('org', 'repo', 1, read);
  const [published] = review.threads;

  assert.equal(published.line, null);
  assert.equal(published.originalLine, 4);
  assert.equal(published.diffSide, 'LEFT');
  assert.equal(published.path, 'a.ts');
});
