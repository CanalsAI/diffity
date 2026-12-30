import type { DiffFile, DiffHunk, DiffLine } from '@diffity/parser';
import type { CommentSide } from '../components/comments/types';
import type { PublishedThread, ReviewDraft } from '@diffity/github';
import { getFilePath } from './diff-utils';

export function lineNumber(line: DiffLine, side: CommentSide) {
  return side === 'old' ? line.oldLineNumber : line.newLineNumber;
}

export function placeThreads(files: DiffFile[], threads: PublishedThread[], drafts: ReviewDraft[] = []) {
  const inlineDrafts = new Map<DiffLine, ReviewDraft[]>();
  const generalDrafts: ReviewDraft[] = [];
  const dismissed: ReviewDraft[] = [];
  const inline = new Map<DiffLine, PublishedThread[]>();
  const fileThreads = new Map<string, PublishedThread[]>();
  const commentCounts = new Map<string, number>();
  const openInlineFiles = new Set<string>();
  const conversation: PublishedThread[] = [];
  const earlier: PublishedThread[] = [];
  function findLine(file: DiffFile, side: CommentSide, end: number) {
    for (const hunk of file.hunks) {
      const line = hunk.lines.find(line => lineNumber(line, side) === end);
      if (line) return line;
    }
  }
  for (const draft of drafts) {
    if (draft.status === 'dismissed') {
      dismissed.push(draft);
      continue;
    }
    const { anchor } = draft;
    const file = anchor && files.find(file => getFilePath(file) === anchor.path);
    const line = file && findLine(file, anchor.side, anchor.end);
    if (!line || !anchor) {
      generalDrafts.push(draft);
      continue;
    }
    inlineDrafts.set(line, [...(inlineDrafts.get(line) ?? []), draft]);
    openInlineFiles.add(anchor.path);
    commentCounts.set(anchor.path, (commentCounts.get(anchor.path) ?? 0) + 1);
  }
  for (const thread of threads) {
    if (thread.isOutdated) {
      if (!thread.isResolved) earlier.push(thread);
      continue;
    }
    const file = thread.path && files.find(file => getFilePath(file) === thread.path);
    const side = thread.diffSide === 'LEFT' ? 'old' : 'new';
    const anchor = file && thread.line && findLine(file, side, thread.line);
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
  return { inlineDrafts, generalDrafts, dismissed, inline, fileThreads, commentCounts, openInlineFiles, conversation, earlier };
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
