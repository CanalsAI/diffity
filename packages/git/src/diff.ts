import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, execLarge, execLines, execWithStdin } from './exec.js';

export function getDiff(args: string[] = []): string {
  const cmd = ['git', 'diff', ...args].join(' ');
  return execLarge(cmd);
}

function isCommitRange(args: string[]): boolean {
  return args.some(arg => arg.includes('..'));
}

function gitDiffWithEnv(env: NodeJS.ProcessEnv, args: string[]): string {
  return execFileSync('git', ['diff', ...args], {
    encoding: 'utf8', stdio: 'pipe', maxBuffer: 50 * 1024 * 1024, env,
  });
}

// Marks untracked files as intent-to-add in a throwaway copy of the index so Git's rename
// detection can pair them with deleted files, without touching the real index.
function withUntrackedInIndex<T>(run: (env: NodeJS.ProcessEnv) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'diffity-index-'));
  try {
    const index = join(dir, 'index');
    const realIndex = exec('git rev-parse --git-path index');
    if (existsSync(realIndex)) copyFileSync(realIndex, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    execFileSync('git', ['add', '-A', '-N'], { stdio: 'pipe', env });
    return run(env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function getDiffWithUntracked(args: string[] = []): string {
  const untracked = getUntrackedFiles();
  if (untracked.length === 0) return getDiff(args);
  if (!isCommitRange(args)) {
    try {
      return withUntrackedInIndex(env => gitDiffWithEnv(env, args));
    } catch {}
  }
  return getDiff(args) + '\n' + getUntrackedDiff(untracked);
}

export function getUntrackedFiles(): string[] {
  return execLines('git ls-files --others --exclude-standard');
}

export function getUntrackedDiff(files: string[]): string {
  const diffs: string[] = [];

  for (const file of files) {
    try {
      execLarge(`git diff --no-index -- /dev/null "${file}"`);
    } catch (err: unknown) {
      const error = err as { stdout?: string; status?: number };
      if (error.status === 1 && error.stdout) {
        diffs.push(error.stdout);
      }
    }
  }

  return diffs.join('\n');
}

function fileSignature(file: string) {
  try {
    const { size, mtimeMs } = lstatSync(file);
    return `${file}\t${size}\t${mtimeMs}`;
  } catch {
    return file;
  }
}

export function getUntrackedSignature(): string {
  return execLarge('git ls-files --others --exclude-standard -z').split('\0').filter(Boolean).map(fileSignature).join('\0');
}

export type RefDiffArgs = { type: 'args'; args: string[]; includeUntracked: boolean };

export function resolveDiffArgs(ref: string): RefDiffArgs {
  switch (ref) {
    case 'staged':
      return { type: 'args', args: ['--staged'], includeUntracked: false };
    case 'unstaged':
      return { type: 'args', args: [], includeUntracked: false };
    case '.':
    case 'work':
      return { type: 'args', args: ['HEAD'], includeUntracked: true };
    default:
      return { type: 'args', args: [normalizeRef(ref)], includeUntracked: true };
  }
}

export function resolveRef(ref: string, extraArgs: string[] = []): string {
  const resolved = resolveDiffArgs(ref);

  const args = [...resolved.args, ...extraArgs];
  return resolved.includeUntracked ? getDiffWithUntracked(args) : getDiff(args);
}

export function getDiffFiles(ref: string): string[] {
  const resolved = resolveDiffArgs(ref);
  const untracked = resolved.includeUntracked ? getUntrackedFiles() : [];

  if (untracked.length && !isCommitRange(resolved.args)) {
    try {
      const names = withUntrackedInIndex(env => gitDiffWithEnv(env, ['--name-only', ...resolved.args]));
      return names.split('\n').filter(Boolean);
    } catch {}
  }

  const tracked = execLines(`git diff --name-only ${resolved.args.join(' ')}`.trim());
  if (resolved.includeUntracked) {
    return [...new Set([...tracked, ...untracked])];
  }
  return tracked;
}

export function getDiffSummary(ref: string, patchLimit: number | undefined, atRepoRoot: boolean) {
  const { args, includeUntracked } = resolveDiffArgs(ref);
  const changes = execLarge(['git diff --name-status', ...args].join(' ')).split('\n').filter(Boolean);
  const tracked = changes.map(change => change.slice(change.lastIndexOf('\t') + 1));
  const untracked = includeUntracked ? getUntrackedFiles() : [];

  // An untracked file next to a deleted one may be a move, which Git only reports as a rename when both sides are in the index.
  if (untracked.length && !isCommitRange(args) && changes.some(change => change.startsWith('D'))) {
    try {
      return withUntrackedInIndex(env => {
        const fileCount = gitDiffWithEnv(env, ['--name-status', ...args]).split('\n').filter(Boolean).length;
        if (patchLimit === undefined || fileCount > patchLimit) return { fileCount };
        return { fileCount, patch: gitDiffWithEnv(env, args) };
      });
    } catch {}
  }

  const fileCount = includeUntracked ? new Set([...tracked, ...untracked]).size : tracked.length;
  if (patchLimit === undefined || fileCount > patchLimit) return { fileCount };

  // Only a working-tree diff benefits from avoiding a second checkout scan.
  // Keep Git's full candidate set for renames and copies, and let Git decode quoted paths.
  const canScope = atRepoRoot && ref !== 'staged' && !ref.includes('..')
    && changes.every(change => /^M\t[^"]/.test(change) && !change.includes('\uFFFD'));
  const patch = canScope ? getDiffForPaths(args, tracked) : getDiff(args);
  return { fileCount, patch: untracked.length ? patch + getUntrackedDiff(untracked) : patch };
}

function getDiffForPaths(args: string[], paths: string[]): string {
  if (!paths.length) return '';
  try {
    return execFileSync('git', ['--literal-pathspecs', 'diff', ...args, '--', ...paths], {
      encoding: 'utf8', stdio: 'pipe', maxBuffer: 50 * 1024 * 1024,
    });
  } catch {
    // Git pathspec settings or OS argument limits can reject the scoped command.
    return getDiff(args);
  }
}

function isWorktreeDiff(args: string[]): boolean {
  let refs = 0;
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--staged' || arg === '--cached' || arg.includes('..')) return false;
    if (!arg.startsWith('-')) refs++;
  }
  return refs < 2;
}

export function getDiffStat(args: string[] = [], repoRoot = process.cwd()): string {
  try {
    // Without rename detection, each raw record has one header and one NUL-delimited path.
    const raw = gitDiffWithEnv(process.env, ['--raw', '-z', '--no-renames', '--no-abbrev', '--no-relative', ...args]);
    if (!isWorktreeDiff(args)) return raw;
    const fields = raw.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      // Git reports a blob ID when a working-tree file matches the index and zeros otherwise.
      // Normalize destination IDs and stat the file so staging/unstaging doesn't look like an edit.
      if (/ [0-9a-f]+ [AMTU]$/.test(fields[i])) {
        fields[i] = fields[i].replace(/ [0-9a-f]+ ([AMTU])$/, ' 0 $1');
        fields[i + 1] = fileSignature(join(repoRoot, fields[i + 1]));
      }
    }
    return fields.join('\0');
  } catch {
    return '';
  }
}

export function getDiffStatForRef(ref: string, repoRoot?: string): string {
  const resolved = resolveDiffArgs(ref);

  let stat = getDiffStat(resolved.args, repoRoot);
  if (resolved.includeUntracked) {
    stat += '\n' + getUntrackedSignature();
  }
  return stat;
}

// For a renamed file, oldPath restores the original from HEAD and removes the new path, undoing the whole move.
export function revertFile(filePath: string, isUntracked: boolean, oldPath?: string): void {
  if (oldPath && oldPath !== filePath) {
    execFileSync('git', ['checkout', 'HEAD', '--', oldPath], { stdio: 'pipe' });
    if (isUntracked) {
      rmSync(filePath, { force: true });
    } else {
      execFileSync('git', ['rm', '-f', '--', filePath], { stdio: 'pipe' });
    }
    return;
  }
  if (isUntracked) {
    exec(`rm "${filePath}"`);
  } else {
    exec(`git checkout HEAD -- "${filePath}"`);
  }
}

export function revertHunk(patch: string): void {
  execWithStdin('git apply --reverse --unidiff-zero', patch);
}

export function getMergeBase(a: string, b: string): string {
  return exec(`git merge-base ${a} ${b}`);
}

export function normalizeRef(ref: string): string {
  if (ref.includes('...')) {
    return ref;
  }
  const idx = ref.indexOf('..');
  if (idx !== -1) {
    const left = ref.slice(0, idx);
    const right = ref.slice(idx + 2);
    const base = getMergeBase(left, right);
    return `${base}..${right}`;
  }
  return getMergeBase(ref, 'HEAD');
}

export const WORKING_TREE_REFS = new Set(['work', '.', 'staged', 'unstaged']);

export function resolveBaseRef(ref: string): string {
  // :path reads the index, the base for unstaged changes.
  if (ref === 'unstaged') return '';
  if (WORKING_TREE_REFS.has(ref)) {
    return 'HEAD';
  }

  const threeDotsIdx = ref.indexOf('...');
  if (threeDotsIdx !== -1) {
    const left = ref.slice(0, threeDotsIdx);
    const right = ref.slice(threeDotsIdx + 3);
    return getMergeBase(left, right);
  }

  const twoDotsIdx = ref.indexOf('..');
  if (twoDotsIdx !== -1) {
    const left = ref.slice(0, twoDotsIdx);
    const right = ref.slice(twoDotsIdx + 2);
    return getMergeBase(left, right);
  }

  return getMergeBase(ref, 'HEAD');
}

export function getFileContent(path: string, ref = 'HEAD', expectedBlob?: string): string {
  // Read the ID and content together. The index or HEAD can change after the diff loads.
  const result = execFileSync('git', ['cat-file', '--batch', '-z'], {
    input: `${ref}:${path}\0`, encoding: 'utf8', stdio: 'pipe',
  });
  const header = /^([a-f0-9]+) blob \d+\n/.exec(result);
  if (!header || (expectedBlob && !header[1].startsWith(expectedBlob))) throw new Error('Diff base unavailable');
  // Git appends a newline after the blob. Remove it and at most one file terminator.
  return result.slice(header[0].length, -1).replace(/\n$/, '');
}

export function getFileLineCount(path: string, ref = 'HEAD'): number | null {
  try {
    return getFileContent(path, ref).split('\n').length;
  } catch {
    return null;
  }
}
