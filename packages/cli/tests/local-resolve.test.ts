import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Command } from 'commander';
import { registerAgentCommands } from '../src/agent.js';
import { closeDb, getDb } from '../src/db.js';
import { findOrCreateSession } from '../src/session.js';
import { addReply, createThread, editComment, getThread, threadVersion, updateThreadStatus } from '../src/threads.js';

function setupSession(t: TestContext) {
  const cwd = process.cwd();
  const home = process.env.DIFFITY_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'diffity-local-'));
  t.after(() => {
    closeDb();
    process.chdir(cwd);
    if (home === undefined) delete process.env.DIFFITY_HOME;
    else process.env.DIFFITY_HOME = home;
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.env.DIFFITY_HOME = dir;
  execFileSync('git', ['init', '--quiet']);
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-q', '--allow-empty', '-m', 'initial']);
  return findOrCreateSession('work').id;
}

test('the first review load includes the same thread versions as polling', async t => {
  const id = setupSession(t);
  const thread = createThread(id, 'a.ts', 'new', 1, 1, 'Why?', { type: 'user', name: 'You' });
  const { startServer } = await import('../src/server.js');
  const server = await startServer({ port: 0, diffArgs: [], effectiveRef: 'work' });
  try {
    const api = `http://127.0.0.1:${server.port}/api`;
    const info = await (await fetch(`${api}/info?ref=work&includeThreads=true`)).json();
    const polled = await (await fetch(`${api}/threads?session=${id}`)).json();
    assert.deepEqual(info.threads, polled);
    assert.equal(info.threads[0].version, threadVersion(thread));
  } finally {
    server.close();
  }
});

test('local Resolve previews pending conversations and replies only to unchanged questions', t => {
  const id = setupSession(t);
  const user = { type: 'user', name: 'You' } as const;
  const question = createThread(id, 'a.ts', 'old', 2, 2, 'Limit?', user, 'const limit = 50;');
  const other = createThread(id, '__general__', 'new', 0, 0, 'What changed?', user);
  const log = t.mock.method(console, 'log', () => {});
  function run(...args: string[]) {
    const program = new Command();
    registerAgentCommands(program);
    program.parse(['agent', ...args], { from: 'user' });
    return log.mock.calls.at(-1)!.arguments[0];
  }
  const preview = () => JSON.parse(run('prepare-resolve'));
  const reply = (version: string) => run('reply', question.id, '--if-unchanged', version, '--body', '50');
  const first = preview();
  assert.equal(first.length, 2);
  const selected = first.find((row: { id: string }) => row.id === question.id);
  assert.equal(selected.snippet, question.anchorContent);
  assert.equal(selected.side, 'old');
  editComment(question.comments[0].id, 'What is the limit?');
  assert.throws(() => reply(selected.version), /Thread changed/);
  updateThreadStatus(other.id, 'resolved');
  const [current] = preview();
  reply(current.version);
  assert.throws(() => reply(current.version), /Thread changed/);
  assert.equal(getThread(question.id)?.status, 'open');
  assert.deepEqual(preview(), []);
  addReply(question.id, 'Why?', user);
  getDb().prepare('UPDATE comments SET created_at = ? WHERE thread_id = ?').run(question.createdAt, question.id);
  const [followUp] = preview();
  assert.equal(followUp.version, threadVersion(getThread(question.id)!));
  assert.deepEqual(followUp.comments.map((c: { body: string }) => c.body), ['What is the limit?', '50', 'Why?']);
  updateThreadStatus(question.id, 'resolved');
  assert.throws(() => reply(followUp.version), /Thread changed/);
  assert.equal(getThread(question.id)?.comments.length, 3);

  updateThreadStatus(other.id, 'open');
  updateThreadStatus(question.id, 'open');
  const staged = findOrCreateSession('staged');
  const pin = (threadId: string) => threadId + '@' + threadVersion(getThread(threadId)!);
  const scope = ['--session', id, '--threads', pin(other.id)];
  const targets = JSON.parse(run('prepare-resolve', ...scope));
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.equal(target.id, other.id);
  assert.deepEqual(preview(), []);
  assert.throws(() => run('prepare-resolve', '--session', id, '--threads', ''), /Review changed/);
  assert.throws(() => run('prepare-resolve', '--session', staged.id, '--threads', pin(other.id)), /Review changed/);
  assert.throws(() => run('prepare-resolve', '--session', id), /together/);
  assert.throws(() => run('reply', other.id, '--session', id, '--body', 'No version'), /if-unchanged/);
  const both = ['--session', id, '--threads', [pin(other.id), pin(question.id)].join(',')];
  assert.equal(JSON.parse(run('prepare-resolve', ...both)).length, 2);
  editComment(question.comments[0].id, 'Updated after clicking');
  assert.throws(() => run('prepare-resolve', ...both), /Review changed/);
  run('reply', other.id, '--session', id, '--if-unchanged', target.version, '--body', 'Just the limit');
  assert.throws(() => run('prepare-resolve', ...scope), /Review changed/);

  const updated = [pin(other.id), pin(question.id)].join(',');
  const batch = JSON.parse(run('prepare-resolve', '--session', id, '--threads', updated));

  assert.equal(batch.length, 2);
  assert.deepEqual(batch.find((t: { id: string }) => t.id === other.id).comments, [
    { author: 'user', body: 'What changed?' },
    { author: 'agent', body: 'Just the limit' },
  ]);

  const resolve = (version: string) => run('resolve', question.id, '--session', id, '--if-unchanged', version, '--summary', 'Increased');
  assert.throws(() => resolve(selected.version), /Thread changed/);
  const [reopened] = JSON.parse(run('prepare-resolve', '--session', id, '--threads', pin(question.id)));
  resolve(reopened.version);
  assert.equal(getThread(question.id)?.status, 'resolved');
  assert.equal(getThread(other.id)?.comments.at(-1)?.body, 'Just the limit');
});
