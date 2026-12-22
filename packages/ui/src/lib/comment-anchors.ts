import type { DiffFile, DiffHunk, DiffLine } from '@diffity/parser';
import type { CommentSide, CommentThread } from '../components/comments/types';
import { applyHunks } from './file-syntax';

export function indexLines(hunks: DiffHunk[], expanded: DiffLine[]) {
  const old = new Map<number, string>();
  const current = new Map<number, string>();
  function index(line: DiffLine) {
    if (line.oldLineNumber !== null) old.set(line.oldLineNumber, line.content);
    if (line.newLineNumber !== null) current.set(line.newLineNumber, line.content);
  }
  for (const hunk of hunks) hunk.lines.forEach(index);
  expanded.forEach(index);
  return { old, new: current };
}

export function readRange(lines: Map<number, string>, start: number, end: number) {
  const result: string[] = [];
  for (let i = start; i <= end; i++) {
    const text = lines.get(i);
    if (text === undefined) return null;
    result.push(text);
  }
  return result.join('\n');
}

function uniqueMatch(lines: string[], snippet: string[]) {
  let match: number | undefined;
  for (let i = 0; i <= lines.length - snippet.length; i++) {
    if (lines[i] !== snippet[0] || !snippet.every((line, offset) => lines[i + offset] === line)) continue;
    if (match !== undefined) return;
    match = i + 1;
  }
  return match;
}

export function placeThreads(file: DiffFile, threads: CommentThread[], visible: ReturnType<typeof indexLines>, base?: string[]) {
  const anchored: (CommentThread & { relocated?: boolean })[] = [];
  const orphaned: CommentThread[] = [];
  const old = file.status === 'added' ? [] : base;
  let updated: string[] | null | undefined;
  function fullFile(side: CommentSide) {
    if (side === 'old' || !old) return old;
    if (updated === undefined) updated = applyHunks(file.hunks, old, 'old');
    return updated;
  }

  function codeAt(side: CommentSide, start: number, end: number) {
    const lines = visible[side];
    if (!lines.has(start) || !lines.has(end)) return null;
    // A drag can cross a collapsed gap. Include the unchanged lines too.
    return readRange(lines, start, end) ?? fullFile(side)?.slice(start - 1, end).join('\n') ?? null;
  }

  for (const thread of threads) {
    const { side, startLine, endLine, anchorContent } = thread;
    const current = codeAt(side, startLine, endLine);
    if (current !== null && (anchorContent == null || current === anchorContent)) {
      anchored.push(thread);
      continue;
    }

    // Check the whole file, including hidden context, before moving a thread.
    if (anchorContent?.trim()) {
      const snippet = anchorContent.split('\n');
      const source = fullFile(side);
      const start = source && snippet.length === endLine - startLine + 1 ? uniqueMatch(source, snippet) : undefined;
      if (start && codeAt(side, start, start + snippet.length - 1) === anchorContent) {
        // A local match does not verify the line number on GitHub.
        anchored.push({ ...thread, startLine: start, endLine: start + snippet.length - 1, relocated: true });
        continue;
      }
    }
    orphaned.push(thread);
  }
  return { anchored, orphaned, codeAt };
}
