import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { UnconfirmedComment } from '@diffity/github';
import { closeDb, getDb } from '../src/db.js';
import { answerRequest, createRequest, getAnswers, publishSuggestion } from '../src/pr-requests.js';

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

test('only recently submitted, unanswered requests need fast polling', () => {
  const selection = { path: 'a.ts', side: 'new' as const, start: 1, end: 1, snippet: 'return a;' };
  const ask = () => createRequest(pr, head, { instructions: 'Why?', selection }).id;
  const older = ask();
  getDb().prepare('UPDATE pr_requests SET created = created - 31 WHERE request = ?').run(older);
  const current = ask();
  const recent = () => getAnswers(pr, head).filter(row => row.recent).map(row => row.request);
  assert.deepEqual(recent(), [current]);
  answerRequest(current, '1', 'Explained');
  assert.deepEqual(recent(), []);
  assert.equal(getAnswers(pr, head).find(row => row.request === older)?.summary, null);
});

function suggestion(threadNumber: number) {
  const thread = pr + '#discussion_r' + threadNumber;
  const { id } = createRequest(pr, head, { instructions: '', threads: [{
    url: thread, version: '1', comments: [{ body: 'Review this', author: 'alex', at: '2026-01-01' }],
  }] });
  answerRequest(id, '1', 'Reviewed', 'My reply');
  return { request: id, thread };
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
