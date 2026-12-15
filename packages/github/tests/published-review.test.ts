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

test('previews available file patches when GitHub rejects an oversized diff', async () => {
  const read = async (...args: string[]) => {
    if (args[0] === 'graphql') return response({ ...initial, changedFiles: 301 });
    if (args[0] === '-H') throw Object.assign(new Error('406'), { stdout: '{"errors":[{"code":"too_large"}]}' });
    assert.equal(args[0], 'repos/org/repo/pulls/1/files?per_page=100');
    return JSON.stringify([
      { filename: 'new file.ts', status: 'added', patch: '@@ -0,0 +1 @@\n+hello' },
      { filename: 'app.svelte', sha: 'abc1234', status: 'modified', patch: '@@ -5 +5 @@\n-old\n+new' },
      { filename: 'no-patch.bin', status: 'modified' },
    ]);
  };

  const review = await getPublishedReview('org', 'repo', 1, read);

  assert.equal(review.fileCount, 301);
  assert.equal(review.patch, [
    'diff --git "a/new file.ts" "b/new file.ts"\n--- /dev/null\n@@ -0,0 +1 @@\n+hello',
    'diff --git "a/app.svelte" "b/app.svelte"\nindex 0000000..abc1234\n@@ -5 +5 @@\n-old\n+new',
  ].join('\n'));
});

test('preserves unrelated GitHub errors instead of requesting a partial diff', async () => {
  const read = async (...args: string[]) => {
    if (args[0] === 'graphql') return response(initial);
    if (args[0] === '-H') throw Object.assign(new Error('Forbidden'), { stdout: '{"message":"Forbidden"}' });
    assert.fail('Unexpected request');
  };

  await assert.rejects(getPublishedReview('org', 'repo', 1, read), /Forbidden/);
});
