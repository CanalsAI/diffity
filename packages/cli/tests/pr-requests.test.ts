import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { UnconfirmedComment } from '@diffity/github';
import { startReview, recordFinding, completeReview, reviewDrafts, saveDraft } from '../src/review-drafts.js';
import { closeDb, getDb } from '../src/db.js';
import { answerRequest, createRequest, dismissSuggestion, getAnswers, publishSuggestion, readRequest } from '../src/pr-requests.js';

const cwd = process.cwd();
const previousHome = process.env.DIFFITY_HOME;
const dir = mkdtempSync(join(tmpdir(), 'diffity-suggestions-'));
const pr = 'https://github.com/example/project/pull/42';
const head = 'a'.repeat(40);

before(() => {
  execFileSync('git', ['init', '--quiet', dir]);
  process.chdir(dir);
  process.env.DIFFITY_HOME = dir;
});

after(() => {
  closeDb();
  process.chdir(cwd);
  if (previousHome === undefined) delete process.env.DIFFITY_HOME;
  else process.env.DIFFITY_HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
});

const patch = [
  'diff --git a/removed.ts b/removed.ts', 'deleted file mode 100644', '--- a/removed.ts', '+++ /dev/null',
  '@@ -1,2 +0,0 @@', '-a', '-b',
  'diff --git a/before.ts b/after.ts', 'rename from before.ts', 'rename to after.ts', '--- a/before.ts', '+++ b/after.ts',
  '@@ -2 +2 @@', '-old', '+new', '@@ -9 +9 @@', '-old', '+new',
].join('\n');
const review = { url: pr, head, patch, revision: '1'.repeat(64) };

test('agent retries preserve private edits and selection across restarts and review rounds', () => {
  const run = startReview(review, head, 1);
  const finding = { body: 'Is this intended?', anchor: { path: 'removed.ts', side: 'old' as const, start: 1, end: 2 } };
  const id = recordFinding(run.id, finding);
  const [draft] = reviewDrafts(pr, review.revision).drafts;
  assert.equal(draft.status, 'pending');
  saveDraft(pr, review.revision, { ...draft, body: 'Edited', status: 'dismissed' });
  closeDb();

  const resumed = startReview(review, head, 1);
  assert.equal(resumed.id, run.id);
  assert.deepEqual(resumed.findings, [{ anchor: finding.anchor, body: 'Edited', status: 'dismissed' }]);
  assert.equal(recordFinding(run.id, finding), id);
  completeReview(run.id);
  const next = startReview(review, head, 2);
  assert.equal(recordFinding(next.id, finding), id);

  assert.deepEqual(reviewDrafts(pr, review.revision).drafts, [{ ...draft, body: 'Edited', status: 'dismissed', version: 2 }]);
  assert.throws(() => saveDraft(pr, review.revision, draft), /changed/);
});

test('a new revision retires the previous run and starts without its findings', () => {
  const url = pr + '9';
  const first = startReview({ ...review, url }, head, 1);
  recordFinding(first.id, { body: 'Old finding' });
  const revision = '2'.repeat(64);
  saveDraft(url, revision, { body: 'Private note', anchor: null });

  const next = startReview({ ...review, url, revision }, head, 2);

  assert.deepEqual(next.findings, []);
  assert.equal(reviewDrafts(url, review.revision).run?.complete, true);
});

test('only the active round accepts findings on the published side and hunk', () => {
  const snapshot = { ...review, url: pr + '1' };
  const first = startReview(snapshot, head, 1);
  const next = startReview(snapshot, head, 2);
  const anchor = { path: 'after.ts', side: 'new' as const, start: 2, end: 2 };

  assert.throws(() => recordFinding(first.id, { body: 'Stale' }), /superseded/);
  assert.throws(() => recordFinding(next.id, { body: 'Across hunks', anchor: { ...anchor, end: 9 } }), /hunk/);
  assert.throws(() => recordFinding(next.id, { body: 'Deleted', anchor: { ...anchor, path: 'removed.ts' } }), /hunk/);
  recordFinding(next.id, { body: 'Renamed', anchor });
  recordFinding(next.id, { body: 'General' });
  completeReview(next.id);

  assert.throws(() => recordFinding(next.id, { body: 'Too late' }), /complete/);
  assert.deepEqual(reviewDrafts(snapshot.url, review.revision).drafts.map(d => d.anchor), [anchor, null]);
});

test('a completed review with no findings is distinct from a missing or stale review', () => {
  const snapshot = { ...review, url: pr + '2' };
  const run = startReview(snapshot, head, 1);

  completeReview(run.id);

  assert.deepEqual(reviewDrafts(snapshot.url, review.revision), { run: { round: 1, complete: true }, drafts: [] });
  assert.throws(() => startReview(snapshot, 'wrong', 2), /head changed/);
  assert.throws(() => startReview({ ...snapshot, revision: 'different' }, head, 1), /new review round/);
  assert.throws(() => recordFinding('other checkout', { body: 'Wrong' }), /missing/);
});

test('manual comments are included by default and scoped to the exact PR and patch', () => {
  const url = pr + '3';
  saveDraft(url, review.revision, { body: 'My draft', anchor: null });
  const [draft] = reviewDrafts(url, review.revision).drafts;

  assert.equal(draft.status, 'included');
  assert.equal(draft.source, 'user');
  assert.throws(() => saveDraft(pr, review.revision, draft), /changed/);
  assert.throws(() => saveDraft(url, 'stale', draft), /changed/);
  assert.deepEqual(reviewDrafts(url, 'stale').drafts, []);
});

test('reports request age using the database clock for polling backoff', () => {
  const selection = { path: 'a.ts', side: 'new' as const, start: 1, end: 1, snippet: 'return a;' };
  const ask = () => createRequest(pr, head, { instructions: 'Why?', selection }).id;
  const older = ask();
  getDb().prepare('UPDATE pr_requests SET created = created - 31 WHERE request = ?').run(older);
  const current = ask();
  const pending = (id: string) => getAnswers(pr, head).find(row => row.request === id)!.pendingSeconds;
  assert.ok(pending(older)! >= 31);
  assert.ok(pending(current)! < 30);
  answerRequest(current, '1', 'Explained');
  assert.equal(pending(current), null);
});

function conversation(threadNumber: number) {
  const url = pr + '#discussion_r' + threadNumber;
  return { url, version: '1', comments: [{ body: 'Review this', author: 'alex', at: '2026-01-01' }] };
}

function suggestion(threadNumber: number) {
  const thread = conversation(threadNumber);
  const { id } = createRequest(pr, head, { instructions: '', threads: [thread] });
  answerRequest(id, '1', 'Reviewed', 'My reply');
  return { request: id, thread: thread.url };
}

test('a second submission cannot post while the first is pending', async () => {
  const draft = suggestion(1);
  let finish!: () => void;
  const first = publishSuggestion(pr, head, draft, () => new Promise(resolve => { finish = resolve; }));

  try {
    await assert.rejects(publishSuggestion(pr, head, draft, async () => assert.fail('duplicate post')), /no longer available/);
  } finally {
    finish();
    await first;
  }
});

for (const [threadNumber, name, error, expected] of [
  [2, 'a definite rejection restores the suggestion', new Error('Forbidden'), 'My reply'],
  [3, 'an unconfirmed post leaves the suggestion claimed', new UnconfirmedComment(), null],
] as const) {
  test(name, async () => {
    const draft = suggestion(threadNumber);

    await assert.rejects(publishSuggestion(pr, head, draft, async () => { throw error; }), error);
    assert.equal(getAnswers(pr, head).find(row => row.request === draft.request)?.suggestion, expected);
  });
}

test('only explicit regeneration replaces a suggestion, using the latest private discussion', async () => {
  const thread = conversation(4);
  const original = suggestion(4);
  const current = () => getAnswers(pr, head).find(row => row.thread === thread.url)!;
  const ask = (replyTo: string, regenerate = false) => createRequest(pr, head, {
    instructions: regenerate ? 'Draft a fresh reply' : 'Fix it', followUp: { thread, replyTo, regenerate },
  }).id;

  const fix = ask(original.request);
  assert.equal(readRequest(fix, '42').threads[0].canSuggest, false);
  answerRequest(fix, '1', 'Fixed', 'Unexpected draft');
  assert.equal(current().suggestion, 'My reply');
  dismissSuggestion(pr, original.request, thread.url);

  const fresh = ask(fix, true);
  const [item] = readRequest(fresh, '42').threads;
  assert.equal(item.canSuggest, true);
  assert.deepEqual(item.thread.privateConversation.at(-1), { question: 'Fix it', answer: 'Fixed' });
  assert.throws(() => ask(fix, true), /changed/);
  answerRequest(fresh, '1', 'Drafted', 'Fixed in the latest commit.');
  assert.equal(current().suggestion, 'Fixed in the latest commit.');
  assert.equal(current().suggestionRequest, fresh);
  assert.deepEqual(current().followUps, [fix, fresh]);

  const next = ask(fresh, true);
  answerRequest(next, '1', 'Updated', 'Revised reply');
  const publish = (request: string) => publishSuggestion(pr, head, { request, thread: thread.url }, async () => { throw new Error('Rejected'); });
  await assert.rejects(publish(fresh), /no longer available/);
  await assert.rejects(publish(next), /Rejected/);
  assert.equal(current().suggestion, 'Revised reply');
  assert.equal(getAnswers(pr, head).find(row => row.thread === fresh)?.suggestion, null);
  const skipped = ask(next, true);
  answerRequest(skipped, '1', 'No new suggestion');
  assert.equal(current().suggestion, 'Revised reply');
  await publishSuggestion(pr, head, { request: next, thread: thread.url }, async () => {});
  await assert.rejects(publish(next), /no longer available/);
  assert.equal(current().suggestion, null);
});

test('a draft regenerated here can be posted even if the conversation started on another branch', async () => {
  const thread = conversation(5);
  const original = suggestion(5);
  getDb().prepare("UPDATE pr_requests SET branch = 'previous' WHERE request = ?").run(original.request);
  const { revision } = review;
  const { id } = createRequest(pr, head, {
    instructions: 'Draft a reply', followUp: { thread, replyTo: original.request, regenerate: true },
  }, revision);
  answerRequest(id, '1', 'Drafted', 'Updated reply');

  await assert.rejects(publishSuggestion(pr, head, { ...original, revision }, async () => assert.fail()), /no longer available/);
  await publishSuggestion(pr, head, { request: id, thread: thread.url, revision }, async () => {});
  assert.equal(getAnswers(pr, head, false, revision).find(row => row.thread === thread.url)?.suggestion, null);
});
