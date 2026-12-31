import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPublishedBlob, getPublishedReview, matchesPublishedRepository } from '../src/published-review.js';

test('published blobs preserve blank lines without inventing one at EOF', async () => {
  const lines = (text: string) => getPublishedBlob('org', 'repo', '1234', async () =>
    JSON.stringify({ data: { repository: { object: { text, isTruncated: false } } } }));

  assert.deepEqual(await lines('first\n\ncontext\nfirst\n'), ['first', '', 'context', 'first']);
  assert.deepEqual(await lines('first\n\n'), ['first', '']);
  assert.deepEqual(await lines('first'), ['first']);
  assert.deepEqual(await lines(''), []);
});

test('a renamed checkout must still resolve to the published repository or its fork', async () => {
  const read = async (...args: string[]) => {
    assert.deepEqual(args, ['repos/team/old', '--jq', '.full_name']);
    return 'Team/Shop\n';
  };

  assert.equal(await matchesPublishedRepository('team/old', 'upstream/shop', 'team/shop', read), true);
  assert.equal(await matchesPublishedRepository('team/old', 'unrelated/shop', undefined, read), false);
});

function page<T>(nodes: T[], endCursor: string | null = null) {
  return { nodes, pageInfo: { endCursor, hasNextPage: endCursor !== null } };
}

const revision = { headRefOid: 'head', baseRefOid: 'base' };
const initial = {
  ...revision, viewerDidAuthor: false, url: 'https://github.com/org/repo/pull/1', title: 'Title', headRefName: 'feature', changedFiles: 1,
  comments: page([]), reviews: page([]), reviewThreads: page([]),
};
const response = (pullRequest: object) => JSON.stringify({ data: { repository: { pullRequest } } });

const earlyPatch = 'HTTP/2.0 200 OK\nEtag: "first"\r\n\r\nold patch\n\nsecond hunk';

test('starts the patch with the PR details and accepts an unchanged patch', async () => {
  let fetchingDetails = false;
  const read = async (...args: string[]) => {
    if (args[0] === 'graphql') {
      if (!args[2].includes('changedFiles')) return response(revision);
      assert.match(args[2], /headRefName viewerDidAuthor/);
      fetchingDetails = true;
      await Promise.resolve();
      fetchingDetails = false;
      return response(initial);
    }
    if (!args.includes('If-None-Match: "first"')) {
      assert.ok(fetchingDetails);
      return earlyPatch;
    }
    assert.ok(!fetchingDetails);
    assert.ok(args.includes('--include'));
    throw Object.assign(new Error('304'), { stdout: 'HTTP/2.0 304 Not Modified\n' });
  };

  const review = await getPublishedReview('org', 'repo', 1, read);

  assert.equal(review.viewerDidAuthor, false);
  assert.equal(review.patch, 'old patch\n\nsecond hunk');
});

test('different blob abbreviation lengths keep the same revision and preserve the original patch', async () => {
  const short = 'index 0985951e82fa..d2439aa2255d 100644';
  const long = 'index 0985951e82fa8..d2439aa2255dc 100644';
  const load = (header: string, content = short) => getPublishedReview('org', 'repo', 1, async (...args) => {
    if (args[0] === 'graphql') return response(initial);
    const index = args.includes('If-None-Match: "first"') ? short : header;
    return earlyPatch.replace('old patch', index + '\n@@ -0,0 +1 @@\n+' + content);
  });

  const first = await load(short);
  const second = await load(long);

  assert.equal(second.revision, first.revision);
  assert.ok(second.patch?.startsWith(long));
  assert.notEqual((await load(short, long)).revision, first.revision);
});

test('rejects a patch fetched before a push even when both PR queries saw the new commit', async () => {
  const read = async (...args: string[]) => {
    if (args[0] === 'graphql') return response(initial);
    return args.includes('If-None-Match: "first"') ? earlyPatch.replace('old patch', 'new patch') : earlyPatch;
  };

  await assert.rejects(getPublishedReview('org', 'repo', 1, read), /PR changed/);
});

test('reads the patch again after the snapshot when GitHub omits the ETag', async () => {
  const read = async (...args: string[]) => {
    if (args[0] === 'graphql') return response(initial);
    return args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\nold patch' : 'new patch';
  };

  const review = await getPublishedReview('org', 'repo', 1, read);

  assert.equal(review.patch, 'new patch');
});

test('refreshes comments in one request when the browser has the current patch', async () => {
  const comment = { url: 'new', body: 'New feedback', createdAt: '2026-12-18' };
  const requests: string[] = [];
  const read = async (endpoint: string) => {
    requests.push(endpoint);
    return response({ ...initial, comments: page([comment]) });
  };

  const review = await getPublishedReview('org', 'repo', 1, read, 'base..head');

  assert.deepEqual(requests, ['graphql']);
  assert.equal(review.patch, null);
  assert.equal(review.threads[0].comments[0].body, comment.body);
});

test('checks for pushes during a paginated refresh even when reusing the patch', async () => {
  const read = async (...args: string[]) => {
    assert.equal(args[0], 'graphql');
    if (args.includes('cursor=next')) return response({ comments: page([]) });
    if (args[2].includes('changedFiles')) return response({ ...initial, comments: page([], 'next') });
    return response({ ...revision, headRefOid: 'new' });
  };

  await assert.rejects(getPublishedReview('org', 'repo', 1, read, 'base..head'), /PR changed/);
});

for (const field of ['headRefOid', 'baseRefOid']) {
  test('downloads a fresh patch when ' + field + ' changed since the last open', async () => {
    const read = async (endpoint: string) => endpoint === 'graphql'
      ? response({ ...initial, [field]: 'new' }) : 'new patch';

    const review = await getPublishedReview('org', 'repo', 1, read, 'base..head');

    assert.equal(review.patch, 'new patch');
  });

  test('rejects a patch if ' + field + ' changed during loading', async () => {
    const read = async (...args: string[]) => {
      if (args[0] === '-H') return earlyPatch;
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

test('only offers actions on comments by the viewer, even with moderation permissions', async () => {
  const comment = { body: 'Text', createdAt: '2026-01-01', updatedAt: '2026-01-02', viewerCanUpdate: true, viewerCanDelete: true };
  const comments = page([
    { ...comment, id: 'another', url: 'other', viewerDidAuthor: false },
    { ...comment, id: 'mine', url: 'own', viewerDidAuthor: true, viewerCanDelete: false },
  ]);
  const read = async (...args: string[]) => args[0] === '-H' ? 'patch' : response({ ...initial, comments });

  const review = await getPublishedReview('org', 'repo', 1, read);

  assert.deepEqual(review.threads.map(t => t.comments[0].actions), [
    undefined, { id: 'mine', updatedAt: comment.updatedAt, canEdit: true, canDelete: false },
  ]);
});

test('keeps an original line anchor only for current deleted-side line comments', async () => {
  const reply = { state: 'SUBMITTED', url: 'root', body: 'review', createdAt: '2026-01-01' };
  const left = { subjectType: 'LINE', line: null, originalLine: 12, diffSide: 'LEFT', isOutdated: false, comments: page([reply]) };
  const threads = [left, { ...left, line: 7 }, { ...left, subjectType: 'FILE' }, { ...left, isOutdated: true }, { ...left, diffSide: 'RIGHT' }];
  const read = async (...args: string[]) => {
    if (args[0] === '-H') return 'patch';
    const selection = args.join(' ');
    if (!selection.includes('changedFiles')) return response(revision);
    assert.match(selection, /originalLine subjectType/);
    return response({ ...initial, reviewThreads: page(threads) });
  };

  const review = await getPublishedReview('org', 'repo', 1, read);

  assert.deepEqual(review.threads.map(thread => thread.line), [12, 7, null, null, null]);
});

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

  assert.equal(review.partial, true);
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
