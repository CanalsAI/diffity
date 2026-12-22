import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDiffFiles, getDiffSummary, getUntrackedSignature, resolveRef, revertFile } from '../src/diff.js';

const cwd = process.cwd();
let repo: string;

function git(...args: string[]) {
  execFileSync('git', args, { stdio: 'pipe' });
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'diffity-summary-'));
  process.chdir(repo);
  git('init', '-q');
  writeFileSync('[item].txt', 'before\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
  writeFileSync('[item].txt', 'after\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
});

it('preserves blank lines and indentation when reading a diff base', async () => {
  const { getFileContent, getFileLineCount } = await import('../src/diff.js');
  writeFileSync('test file.ts', '\n  start  \nend\n\n');
  git('add', 'test file.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'add file');

  expect(getFileContent('test file.ts')).toBe('\n  start  \nend\n');
  expect(getFileLineCount('test file.ts')).toBe(4);
});

it('uses the staged version to locate comments on unstaged changes', async () => {
  const { getFileContent, resolveBaseRef } = await import('../src/diff.js');
  git('add', '.');
  writeFileSync('[item].txt', 'another edit\n');

  expect(getFileContent('[item].txt', resolveBaseRef('unstaged'))).toBe('after');
});

it('rejects context from a newer index even if the unstaged line count stays the same', async () => {
  const { getFileContent } = await import('../src/diff.js');
  const blob = execFileSync('git', ['rev-parse', '--short', ':[item].txt'], { encoding: 'utf8' }).trim();
  expect(getFileContent('[item].txt', '', blob)).toBe('before');

  git('add', '.');
  writeFileSync('[item].txt', 'another edit\n');

  expect(() => getFileContent('[item].txt', '', blob)).toThrow('Diff base unavailable');
});

it('includes literal tracked paths and untracked files at the file limit', () => {
  writeFileSync('new.txt', 'new\n');

  const summary = getDiffSummary('work', 2, true);

  expect(summary).toEqual({ fileCount: 2, patch: resolveRef('work') });
});

it('preserves the patch when Git has global glob pathspecs enabled', () => {
  vi.stubEnv('GIT_GLOB_PATHSPECS', '1');

  const summary = getDiffSummary('work', 1, true);

  expect(summary.patch).toBe(resolveRef('work'));
});

it('preserves both sides of a rename in the working-tree patch', () => {
  writeFileSync('[item].txt', 'before\n');
  git('mv', '--', '[item].txt', 'renamed.txt');

  const summary = getDiffSummary('work', 1, true);

  expect(summary.fileCount).toBe(1);
  expect(summary.patch).toContain('rename from [item].txt\nrename to renamed.txt');
});

it('reports an unstaged move as a rename with its content changes', () => {
  writeFileSync('[item].txt', 'before\nmore\n');
  git('commit', '-qam', 'grow');
  mkdirSync('moved');
  renameSync('[item].txt', 'moved/item.txt');
  appendFileSync('moved/item.txt', 'extra\n');

  const summary = getDiffSummary('work', 5, true);

  expect(summary.fileCount).toBe(1);
  expect(summary.patch).toContain('rename from [item].txt\nrename to moved/item.txt');
  expect(summary.patch).toContain('+extra');
  expect(resolveRef('work')).toBe(summary.patch);
  expect(execFileSync('git', ['status', '--short']).toString()).toContain('?? moved/');
});

it('lists an unstaged move by its new path only', () => {
  writeFileSync('[item].txt', 'before\n');
  mkdirSync('moved');
  renameSync('[item].txt', 'moved/item.txt');

  expect(getDiffFiles('work')).toEqual(['moved/item.txt']);
});

it('changes the untracked signature when an untracked file is edited', () => {
  writeFileSync('new.txt', 'one\n');
  const before = getUntrackedSignature();

  writeFileSync('new.txt', 'one\ntwo\n');

  expect(getUntrackedSignature()).not.toBe(before);
});

it.each([
  { name: 'unstaged', stage: false },
  { name: 'staged', stage: true },
])('restores the original file when reverting a $name move', ({ stage }) => {
  writeFileSync('[item].txt', 'before\n');
  renameSync('[item].txt', 'renamed.txt');
  if (stage) git('add', '-A');

  revertFile('renamed.txt', !stage, '[item].txt');

  expect(execFileSync('git', ['status', '--short']).toString()).toBe('');
  expect(existsSync('renamed.txt')).toBe(false);
  expect(readFileSync('[item].txt', 'utf8')).toBe('before\n');
});

it.each([undefined, 0])('returns only the count with a patch limit of %s', limit => {
  expect(getDiffSummary('work', limit, true)).toEqual({ fileCount: 1 });
});
