import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { submitReview } from '../src/submit-review.js';

test('confirms a deleted range when GitHub returns only its original lines', async t => {
  const pr = 'https://github.com/org/repo/pull/1';
  const url = pr + '#pullrequestreview-9';
  const head = 'a'.repeat(40);
  const review = { url, viewerDidAuthor: true, state: 'COMMENTED', body: '', commit: { oid: head }, comments: { totalCount: 1 } };
  const thread = {
    path: 'removed.ts', subjectType: 'LINE', isOutdated: false, diffSide: 'LEFT', startDiffSide: 'LEFT',
    line: null, startLine: null, originalLine: 4, originalStartLine: 2,
    comments: { nodes: [{ body: 'Keep this?', pullRequestReview: { url } }] },
  };
  const pullRequest = { reviews: { nodes: [review] }, reviewThreads: { nodes: [thread] } };
  const dir = mkdtempSync(join(tmpdir(), 'diffity-gh-'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
[ "$4" = graphql ] || exit 1
printf '%s' '${JSON.stringify({ data: { repository: { pullRequest } } })}'
`, { mode: 0o755 });
  process.env.PATH = dir;

  await submitReview(pr, head, { body: '', event: 'COMMENT', drafts: [] },
    [{ body: 'Keep this?', anchor: { path: thread.path, side: 'old', start: 2, end: 4 } }], []);
});
