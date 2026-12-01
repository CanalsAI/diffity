import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDiffSummary, resolveRef } from '../src/diff.js';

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

it.each([undefined, 0])('returns only the count with a patch limit of %s', limit => {
  expect(getDiffSummary('work', limit, true)).toEqual({ fileCount: 1 });
});
