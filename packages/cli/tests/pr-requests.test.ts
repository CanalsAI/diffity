import { publishDrafts, resolveSubmission } from '../src/submit-review.js';
import { getPublishedReview, UnconfirmedReview } from '@diffity/github';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { UnconfirmedComment } from '@diffity/github';
import { useStoredRevision, startReview, recordFinding, completeReview, earlierDrafts, reviewDrafts, saveDraft } from '../src/review-drafts.js';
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

test('upgrading a database without restore_status preserves existing drafts', () => {
  const url = pr + '82';
  saveDraft(url, review.revision, { body: 'Before upgrade', anchor: null });
  getDb().exec('ALTER TABLE pr_review_drafts DROP COLUMN restore_status');
  closeDb();

  const [draft] = reviewDrafts(url, review.revision).drafts;
  assert.equal(draft.body, 'Before upgrade');
  saveDraft(url, review.revision, { ...draft, status: 'dismissed' });

  assert.equal(reviewDrafts(url, review.revision).drafts[0].restoreStatus, 'included');
});

test('agent retries preserve private edits and selection across restarts and review rounds', () => {
  const run = startReview(review, head, 1);
  const finding = { body: 'Is this intended?', anchor: { path: 'removed.ts', side: 'old' as const, start: 1, end: 2 } };
  const id = recordFinding(run.id, finding);
  const [draft] = reviewDrafts(pr, review.revision).drafts;
  assert.equal(draft.status, 'pending');
  saveDraft(pr, review.revision, { ...draft, body: 'Edited', status: 'dismissed' });
  getDb().prepare("UPDATE pr_review_drafts SET anchor = json_remove(anchor, '$.snippet') WHERE id = ?").run(id);
  closeDb();

  const resumed = startReview(review, head, 1);
  assert.equal(resumed.id, run.id);
  assert.deepEqual(resumed.findings, [{ anchor: finding.anchor, body: 'Edited', status: 'dismissed' }]);
  assert.equal(recordFinding(run.id, finding), id);
  assert.equal(earlierDrafts(pr, 'later')[0].anchor?.snippet, 'a\nb');
  completeReview(run.id);
  const next = startReview(review, head, 2);
  assert.equal(recordFinding(next.id, finding), id);

  assert.deepEqual(reviewDrafts(pr, review.revision).drafts, [{ ...draft, body: 'Edited', status: 'dismissed', restoreStatus: 'pending', version: 2 }]);
  assert.throws(() => saveDraft(pr, review.revision, draft), /changed/);
});

test('resuming a review with only hunk bounds restores the original snippet', () => {
  const url = pr + '80';
  const snapshot = { ...review, url };
  const run = startReview(snapshot, head, 1);
  getDb().prepare('UPDATE pr_review_runs SET ranges = ? WHERE id = ?')
    .run('[{"path":"removed.ts","oldStart":1,"oldCount":2}]', run.id);

  const finding = { body: 'Why?', anchor: { path: 'removed.ts', side: 'old' as const, start: 2, end: 2 } };
  assert.throws(() => recordFinding(run.id, finding), /review-start/);
  assert.deepEqual(reviewDrafts(url, snapshot.revision).drafts, []);
  const resumed = startReview(snapshot, head, 1);
  recordFinding(resumed.id, finding);

  assert.equal(resumed.id, run.id);
  assert.equal(earlierDrafts(url, 'later')[0].anchor?.snippet, 'b');
});

test('dismissed drafts retain their selection across reloads', () => {
  const url = pr + '81';
  saveDraft(url, review.revision, { body: 'Manual', anchor: null });
  const [draft] = reviewDrafts(url, review.revision).drafts;

  saveDraft(url, review.revision, { ...draft, status: 'dismissed' });
  closeDb();
  const [dismissed] = reviewDrafts(url, review.revision).drafts;

  assert.equal(dismissed.restoreStatus, 'included');
  saveDraft(url, review.revision, { ...dismissed, status: dismissed.restoreStatus! });
  assert.equal(reviewDrafts(url, review.revision).drafts[0].status, 'included');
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

  assert.deepEqual(reviewDrafts(snapshot.url, review.revision), { earlierCount: 0, run: { round: 1, complete: true }, drafts: [] });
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

test('earlier drafts retain original code after a push without entering the current review', () => {
  const url = pr + '5';
  const run = startReview({ ...review, url }, head, 1);
  const anchor = { path: 'removed.ts', side: 'old' as const, start: 2, end: 2 };
  recordFinding(run.id, { body: 'Why remove this?', anchor });
  saveDraft(url, review.revision, { body: 'Manual note', anchor: { ...anchor, snippet: 'b' } });
  completeReview(run.id);
  const next = '2'.repeat(64);
  saveDraft(url, next, { body: 'Current', anchor: null });

  const current = reviewDrafts(url, next);
  const earlier = earlierDrafts(url, next);

  assert.equal(current.earlierCount, 2);
  assert.deepEqual(current.drafts.map(d => d.body), ['Current']);
  assert.deepEqual(earlier.map(d => [d.body, d.status]), [['Manual note', 'included'], ['Why remove this?', 'pending']]);
  for (const draft of earlier) {
    assert.deepEqual(draft.anchor, { ...anchor, snippet: 'b' });
    assert.equal(draft.head, head);
  }
});

test('private reviewer questions keep finding context and answers separate from the draft', () => {
  const url = pr + '4';
  const id = saveDraft(url, review.revision, { body: 'My proposal', anchor: null });
  const selection = { path: '__general__', side: 'new' as const, start: 0, end: 0, snippet: '',
    revision: review.revision, reviewer: { finding: { id, body: 'My proposal' } } };

  const request = createRequest(url, head, { instructions: 'Is this accurate?', selection }, review.revision);
  const question = readRequest(request.id, '424');
  answerRequest(request.id, '1', 'Private response', 'Not a public reply');

  assert.deepEqual(question.threads[0].thread.selection, selection);
  const [answer] = getAnswers(url, head, false, review.revision);
  assert.equal(answer.summary, 'Private response');
  assert.equal(answer.suggestion, null);
  assert.equal(reviewDrafts(url, review.revision).drafts[0].body, 'My proposal');
  assert.deepEqual(getAnswers(url, head, false, 'stale'), []);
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

test('submits only selected inline drafts once, pinned to the preview', async () => {
  const url = pr + '101';
  const target = { ...review, url, state: 'OPEN' as const, viewerDidAuthor: false, pendingReview: false };
  const run = startReview(target, head, 1);
  recordFinding(run.id, { body: 'Private finding' });
  const anchor = { path: 'removed.ts', side: 'old' as const, start: 1, end: 2 };
  const id = saveDraft(url, review.revision, { body: 'Keep this?', anchor });
  const input = { body: 'Summary', event: 'COMMENT' as const, drafts: [{ id, version: 1 }] };
  const fail = async () => { throw new Error('Unexpected write'); };
  await assert.rejects(publishDrafts(target, 'old', input, fail), /changed/);
  await assert.rejects(publishDrafts({ ...target, pendingReview: true }, review.revision, input, fail), /pending GitHub/);
  await assert.rejects(publishDrafts(target, review.revision, { ...input, drafts: [] }, fail), /drafts changed/);
  await publishDrafts(target, review.revision, input, async (pr, sha, preview, comments) => {
    assert.equal(pr, url);
    assert.equal(sha, head);
    assert.equal(preview.body, 'Summary');
    assert.deepEqual(comments, [{ anchor, body: 'Keep this?' }]);
    const { submitting, drafts: [other, selected] } = reviewDrafts(url, review.revision);
    assert.ok(submitting && selected.locked);
    assert.throws(() => saveDraft(url, review.revision, { ...selected, body: 'Edit while sending' }), /pending submission/);
    saveDraft(url, review.revision, { ...other, body: 'Updated private finding' });
    await assert.rejects(publishDrafts(target, review.revision, input, fail), /awaiting confirmation/);
  });
  assert.deepEqual(reviewDrafts(url, review.revision).drafts.map(d => d.body), ['Updated private finding']);
  assert.deepEqual(earlierDrafts(url, 'new').map(d => d.body), ['Updated private finding']);
  await assert.rejects(publishDrafts(target, review.revision, input, fail), /drafts changed/);
});

test('distinguishes a declined write from an uncertain approval, even across restarts', async () => {
  const target = { ...review, url: pr + '102', state: 'OPEN' as const, viewerDidAuthor: false, pendingReview: false };
  const input = { body: '', event: 'APPROVE' as const, drafts: [] };
  const send = async () => {};
  await assert.rejects(publishDrafts({ ...target, viewerDidAuthor: true }, review.revision, input, send), /unavailable/);
  await assert.rejects(publishDrafts(target, review.revision, input, async () => { throw new Error('Denied'); }), /Denied/);
  await assert.rejects(publishDrafts(target, review.revision, input, async () => { throw new UnconfirmedReview(); }), /uncertain/);
  closeDb();
  const attempt = reviewDrafts(target.url, review.revision).unconfirmed!;
  assert.ok(attempt);
  await assert.rejects(publishDrafts(target, review.revision, input, send), /awaiting confirmation/);
  resolveSubmission(target.url, review.revision, attempt, 'missing');
  await publishDrafts(target, review.revision, input, send);
  assert.throws(() => resolveSubmission(target.url, review.revision, attempt, 'missing'), /submission changed/);
  await assert.rejects(publishDrafts(target, review.revision, input, send), /already sent/);
});

test('confirming a review after restart only consumes intact general comments from that attempt', async () => {
  const target = { ...review, url: pr + '103', state: 'OPEN' as const, viewerDidAuthor: false, pendingReview: false };
  const { url, revision } = target;
  const sent = saveDraft(url, revision, { body: 'Check retries.', anchor: null });
  const edited = saveDraft(url, revision, { body: 'Check the API.\n\nCheck errors.', anchor: null });
  const input = { body: 'Check the API.\n\nCheck retries.\n\nCheck errors.', event: 'COMMENT' as const,
    drafts: [sent, edited].map(id => ({ id, version: 1 })) };

  await assert.rejects(publishDrafts(target, revision, input, async () => { throw new UnconfirmedReview(); }), /uncertain/);
  closeDb();
  const { unconfirmed, drafts } = reviewDrafts(url, revision);
  assert.ok(unconfirmed);
  assert.throws(() => saveDraft(url, revision, { ...drafts[0], status: 'dismissed' }), /pending submission/);
  const later = saveDraft(url, revision, { body: 'Another question', anchor: null });
  resolveSubmission(url, revision, unconfirmed, 'posted');

  assert.deepEqual(reviewDrafts(url, revision).drafts.map(d => [d.id, d.status, !!d.locked]),
    [[edited, 'pending', false], [later, 'included', false]]);
});

test('a shorter draft stays pending when only the longer comment containing it was posted', async () => {
  const target = { ...review, url: pr + '104', state: 'OPEN' as const, viewerDidAuthor: false, pendingReview: false };
  const { url, revision } = target;
  const body = 'Check the API.\n\nCheck retries.\n\nCheck errors.';
  const short = saveDraft(url, revision, { body: 'Check retries.', anchor: null });
  const long = saveDraft(url, revision, { body, anchor: null });
  const drafts = [short, long].map(id => ({ id, version: 1 }));

  await publishDrafts(target, revision, { body, event: 'COMMENT', drafts }, async () => {});

  assert.deepEqual(reviewDrafts(url, revision).drafts.map(d => [d.id, d.status]), [[short, 'pending']]);
});

test('normalizing blob abbreviations keeps drafts, runs, and submission locks on the same patch', async () => {
  const url = 'https://github.com/example/project/pull/270';
  const indexed = [
    'diff --git a/app.ts b/app.ts',
    'index 0985951e82fa..d2439aa2255d 100644',
    '--- a/app.ts',
    '+++ b/app.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const longer = indexed.replace('0985951e82fa..d2439aa2255d', '0985951e82fa8..d2439aa2255dc');
  const load = (body: string) => {
    const pull = {
      headRefOid: head, baseRefOid: 'b'.repeat(40), viewerDidAuthor: false, url, title: 'Title', state: 'OPEN',
      headRefName: 'feature', changedFiles: 1, mergeable: 'MERGEABLE', baseRefName: 'main',
      comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    };
    return getPublishedReview('example', 'project', 270, async (...args: string[]) => args[0] === 'graphql'
      ? JSON.stringify({ data: { repository: { pullRequest: pull } } })
      : args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\n' + body : body);
  };

  const loaded = await load(indexed);
  assert.equal(loaded.patch, indexed);
  assert.ok(loaded.revision);
  const legacy = createHash('sha256').update(head).update(loaded.patch).digest('hex');
  assert.notEqual(loaded.revision, legacy);
  const again = await load(longer);
  assert.equal(again.revision, loaded.revision);
  assert.notEqual(again.patch, indexed);

  const started = startReview({ url, head, patch: indexed, revision: legacy }, head, 1);
  const finding = recordFinding(started.id, { body: 'Check the hash' });
  getDb().prepare("UPDATE pr_review_drafts SET status = 'submitted' WHERE id = ?").run(finding);
  saveDraft(url, legacy, { body: 'Manual note', anchor: null });
  getDb().prepare('INSERT INTO pr_submissions (pr, revision, digest, started, attempt, drafts) VALUES (?, ?, ?, unixepoch(), ?, ?)')
    .run(url, legacy, 'digest', 'attempt-1', '[]');
  saveDraft(url, 'e'.repeat(64), { body: 'Older diff', anchor: null });

  assert.throws(() => startReview({ url, head, patch: indexed + '\n', revision: loaded.revision! }, head, 1), /new review round/);
  const adopted = useStoredRevision({ url, head, patch: indexed, revision: loaded.revision! });
  assert.equal(adopted.revision, legacy);
  const current = reviewDrafts(url, adopted.revision);
  assert.equal(current.submitting, true);
  assert.equal(current.earlierCount, 1);
  assert.equal(current.run?.round, 1);
  assert.deepEqual(current.drafts.map(d => d.body), ['Manual note']);
  assert.equal(reviewDrafts(url, loaded.revision!).drafts.length, 0);

  const resumed = startReview({ url, head, patch: indexed, revision: loaded.revision! }, head, 1);
  assert.equal(resumed.revision, legacy);
  assert.equal(resumed.id, started.id);
  assert.equal(resumed.complete, false);
  assert.deepEqual(resumed.findings, [{ anchor: null, body: 'Check the hash', status: 'submitted' }]);
  const continued = startReview({ url, head, patch: longer, revision: again.revision! }, head, 1);
  assert.equal(continued.revision, legacy);
  assert.equal(continued.id, started.id);
  assert.equal(reviewDrafts(url, continued.revision).submitting, true);

  const next = startReview({ url, head, patch: indexed, revision: loaded.revision! }, head, 2);
  assert.equal(next.revision, legacy);
  assert.deepEqual(next.findings, [{ anchor: null, body: 'Check the hash', status: 'submitted' }]);
  const target = { ...adopted, state: 'OPEN' as const, viewerDidAuthor: false, pendingReview: false };
  const [note] = current.drafts;
  await assert.rejects(publishDrafts(target, adopted.revision, {
    body: 'Manual note', event: 'COMMENT', drafts: [{ id: note.id, version: note.version }],
  }, async () => { throw new Error('should not send'); }), /awaiting confirmation/);
});
