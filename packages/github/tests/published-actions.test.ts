import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UnconfirmedComment, writePublishedReview } from '../src/published-actions.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40);
const pull = { id: 'PR', headRefOid: head, baseRefOid: base };
const thread = { pullRequest: { id: 'PR' }, viewerCanReply: true, viewerCanResolve: true, comments: { nodes: [{ fullDatabaseId: '4800000000' }] } };
function github(pullRequest = pull, node: object = thread) {
  const writes: string[][] = [];
  return {
    writes,
    api: async (...args: string[]) => {
      if (args[2]?.startsWith('query=query(')) return JSON.stringify({ data: { repository: { pullRequest }, node } });
      writes.push(args);
      return '{}';
    },
  };
}

test('posts a left-side range against the reviewed commit', async () => {
  const { api, writes } = github();

  await writePublishedReview('org', 'repo', 7, head, base,
    { kind: 'line', body: 'Consider changing this', path: 'a.ts', side: 'LEFT', start: 4, end: 6 }, api);

  assert.deepEqual(writes, [['repos/org/repo/pulls/7/comments', '-f', 'commit_id=' + head, '-f', 'body=Consider changing this',
    '-f', 'path=a.ts', '-f', 'side=LEFT', '-F', 'line=6', '-F', 'start_line=4', '-f', 'start_side=LEFT']]);
});

test('replies directly to the first comment of an inline thread', async () => {
  const { api, writes } = github();

  await writePublishedReview('org', 'repo', 7, head, base, { kind: 'reply', thread: 'T', body: 'Fixed' }, api);

  assert.deepEqual(writes, [['repos/org/repo/pulls/7/comments/4800000000/replies', '-f', 'body=Fixed']]);
});

test('posts a general comment to the PR conversation', async () => {
  const { api, writes } = github();

  await writePublishedReview('org', 'repo', 7, head, base, { kind: 'comment', body: 'Hello' }, api);

  assert.deepEqual(writes, [['repos/org/repo/issues/7/comments', '-f', 'body=Hello']]);
});

for (const [stderr, expected] of [
  ['connection reset', UnconfirmedComment],
  ['gh: Validation Failed (HTTP 422)', /Post failed/],
] as const) {
  test('handles a GitHub reply failure with ' + stderr, async () => {
    const { api } = github();
    const reply = { kind: 'reply', thread: 'T', body: 'Fixed' } as const;

    const result = writePublishedReview('org', 'repo', 7, head, base, reply, async (...args) => {
      if (args[0] === 'graphql') return api(...args);
      throw Object.assign(new Error('Post failed'), { stderr });
    });

    await assert.rejects(result, expected);
  });
}

test('resolves only the requested GitHub thread', async () => {
  const { api, writes } = github();

  await writePublishedReview('org', 'repo', 7, head, base, { kind: 'resolve', thread: 'T' }, api);

  assert.equal(writes.length, 1);
  assert.match(writes[0][2], /resolveReviewThread/);
  assert.equal(writes[0].at(-1), 'thread=T');
});

test('unresolves a resolved thread with separate permission from resolving', async () => {
  const { api, writes } = github(pull, { ...thread, isResolved: true, viewerCanResolve: false, viewerCanUnresolve: true });

  await writePublishedReview('org', 'repo', 7, head, base, { kind: 'unresolve', thread: 'T' }, api);

  assert.equal(writes.length, 1);
  assert.match(writes[0][2], /unresolveReviewThread/);
  assert.equal(writes[0].at(-1), 'thread=T');
});

test('requires permission to reopen a conversation', async () => {
  const { api, writes } = github(pull, { ...thread, isResolved: true, viewerCanUnresolve: false });

  await assert.rejects(writePublishedReview('org', 'repo', 7, head, base, { kind: 'unresolve', thread: 'T' }, api), /cannot unresolve/);

  assert.deepEqual(writes, []);
});

const target = { comment: 'C', updatedAt: '2026-12-17T12:00:00Z' };
const reply = {
  __typename: 'PullRequestReviewComment', pullRequest: { id: 'PR' }, state: 'SUBMITTED',
  viewerDidAuthor: true, viewerCanUpdate: true, viewerCanDelete: true, fullDatabaseId: '4952865742', updatedAt: target.updatedAt,
};

test('edits the selected inline reply by its own ID', async () => {
  const { api, writes } = github(pull, reply);

  await writePublishedReview('org', 'repo', 7, head, base, { kind: 'edit', ...target, body: 'Updated' }, api);

  assert.deepEqual(writes, [['-X', 'PATCH', 'repos/org/repo/pulls/comments/4952865742', '-f', 'body=Updated']]);
});

test('deletes a general conversation comment using the issue comments endpoint', async () => {
  const { api, writes } = github(pull, { ...reply, __typename: 'IssueComment' });

  await writePublishedReview('org', 'repo', 7, head, base, { kind: 'delete', ...target }, api);

  assert.deepEqual(writes, [['-X', 'DELETE', 'repos/org/repo/issues/comments/4952865742']]);
});

for (const [reason, override] of [
  ['another author', { viewerDidAuthor: false }],
  ['another PR', { pullRequest: { id: 'other' } }],
  ['a pending review', { state: 'PENDING' }],
  ['a newer edit', { updatedAt: '2026-12-17T13:00:00Z' }],
  ['missing permission', { viewerCanDelete: false }],
] as const) {
  test('blocks comment deletion for ' + reason, async () => {
    const { api, writes } = github(pull, { ...reply, ...override });

    await assert.rejects(writePublishedReview('org', 'repo', 7, head, base, { kind: 'delete', ...target }, api), /cannot delete|comment changed/);

    assert.deepEqual(writes, []);
  });
}

for (const [description, pr, node, error] of [
  ['a new head', { ...pull, headRefOid: 'c'.repeat(40) }, thread, /PR changed/],
  ['a new base', { ...pull, baseRefOid: 'c'.repeat(40) }, thread, /PR changed/],
  ['a thread on another PR', pull, { ...thread, pullRequest: { id: 'other' } }, /does not belong/],
  ['missing permission', pull, { ...thread, viewerCanResolve: false }, /cannot resolve/],
] as const) {
  test('does not resolve after ' + description, async () => {
    const { api, writes } = github(pr, node);

    await assert.rejects(writePublishedReview('org', 'repo', 7, head, base, { kind: 'resolve', thread: 'T' }, api), error);

    assert.deepEqual(writes, []);
  });
}
