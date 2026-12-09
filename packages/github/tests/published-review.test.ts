import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPublishedReview } from '../src/published-review.js';

const revision = { headRefOid: 'head', baseRefOid: 'base' };
const initial = {
  ...revision, url: 'https://github.com/org/repo/pull/1', title: 'Title', headRefName: 'feature', changedFiles: 1,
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
