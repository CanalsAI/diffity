import type { DiffFile, DiffHunk, DiffLine } from '@diffity/parser';
import type { CommentSide } from '../components/comments/types';
import { getFilePath } from './diff-utils';

import type { PublishedThread } from '@diffity/github';

export function lineNumber(line: DiffLine, side: CommentSide) {
  return side === 'old' ? line.oldLineNumber : line.newLineNumber;
}

export function placeThreads(files: DiffFile[], threads: PublishedThread[]) {
  const inline = new Map<DiffLine, PublishedThread[]>();
  const fileThreads = new Map<string, PublishedThread[]>();
  const commentCounts = new Map<string, number>();
  const openInlineFiles = new Set<string>();
  const conversation: PublishedThread[] = [];
  const earlier: PublishedThread[] = [];
  for (const thread of threads) {
    if (thread.isOutdated) {
      if (!thread.isResolved) earlier.push(thread);
      continue;
    }
    const file = thread.path && files.find(file => getFilePath(file) === thread.path);
    const side = thread.diffSide === 'LEFT' ? 'old' : 'new';
    let anchor: DiffLine | undefined;
    if (file && thread.line) {
      for (const hunk of file.hunks) {
        anchor = hunk.lines.find(line => lineNumber(line, side) === thread.line);
        if (anchor) break;
      }
    }
    if (file && thread.subjectType === 'FILE') {
      const path = getFilePath(file);
      fileThreads.set(path, [...(fileThreads.get(path) ?? []), thread]);
    } else if (anchor) {
      inline.set(anchor, [...(inline.get(anchor) ?? []), thread]);
      if (!thread.isResolved && thread.path) openInlineFiles.add(thread.path);
    } else {
      conversation.push(thread);
      continue;
    }
    if (!thread.isResolved && thread.path) {
      commentCounts.set(thread.path, (commentCounts.get(thread.path) ?? 0) + 1);
    }
  }
  return { inline, fileThreads, commentCounts, openInlineFiles, conversation, earlier };
}

export function selectedLines(file: DiffFile, hunk: DiffHunk, side: CommentSide, a: number, b: number) {
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  const lines = hunk.lines.filter(line => {
    const n = lineNumber(line, side);
    return n !== null && n >= start && n <= end;
  });
  return { path: getFilePath(file), file: side === 'old' ? file.oldPath : file.newPath, side, start, end,
    snippet: lines.map(line => line.content).join('\n') };
}
