import type { DiffFile, DiffHunk, DiffLine } from '@diffity/parser';
import type { CommentSide } from '../components/comments/types';
import type { EarlierDraft, PublishedThread, ReviewDraft } from '@diffity/github';
import { indexLines, readRange, uniqueMatch } from './comment-anchors';
import { applyHunks } from './file-syntax';
import { getFilePath } from './diff-utils';

export function lineNumber(line: DiffLine, side: CommentSide) {
  return side === 'old' ? line.oldLineNumber : line.newLineNumber;
}

type Location = { path: string; end: number };
export type PreviousDraft = EarlierDraft & { current?: Location; checking?: boolean; retry?: () => void };

type Move = { id: string; side: CommentSide; lines: string[]; end: number };

export function verifyMoves(file: DiffFile, moves: Move[], old: string[] | null) {
  const updated = old && applyHunks(file.hunks, old, 'old');
  return moves.map(({ id, side, lines, end }) => {
    const source = side === 'old' ? old : updated;
    const match = source && uniqueMatch(source, lines);
    return { id, current: match === end - lines.length + 1 ? { path: getFilePath(file), end } : undefined };
  });
}

// Find exact matches locally. Only a possible move needs the whole file to rule out hidden duplicates.
export function matchEarlierDrafts(files: DiffFile[], drafts: EarlierDraft[]) {
  const visible = new Map<DiffFile, ReturnType<typeof indexLines>>();
  const moves = new Map<DiffFile, Move[]>();
  const previous = drafts.map((draft): PreviousDraft => {
    const { anchor } = draft;
    // Older clients can omit the snippet or truncate it at 4096 characters.
    if (draft.status === 'dismissed' || !anchor?.snippet?.trim() || anchor.snippet.length >= 4096) return draft;
    const { side, start, end, snippet } = anchor;
    // A rename can leave a different file at the original path. Never guess between them.
    const candidates = files.filter(f => getFilePath(f) === anchor.path || (f.status === 'renamed' && f.oldPath === anchor.path));
    if (candidates.length !== 1) return draft;
    const [file] = candidates;
    const path = getFilePath(file);
    if (!visible.has(file)) visible.set(file, indexLines(file.hunks, []));
    const lines = visible.get(file)![side];
    if (readRange(lines, start, end) === snippet) return { ...draft, current: { path, end } };

    const parts = snippet.split('\n');
    if (parts.length !== end - start + 1) return draft;
    let moved: number | undefined;
    for (const [n, text] of lines) {
      if (text !== parts[0] || readRange(lines, n, n + parts.length - 1) !== snippet) continue;
      if (moved) return draft;
      moved = n + parts.length - 1;
    }
    if (!moved) return draft;
    if (file.status === 'added' || file.status === 'deleted') return { ...draft, current: { path, end: moved } };
    const group = moves.get(file) ?? [];
    group.push({ id: draft.id, side, lines: parts, end: moved });
    moves.set(file, group);
    return { ...draft, checking: true };
  });
  return { previous, moves };
}

export function placeThreads(files: DiffFile[], threads: PublishedThread[], drafts: ReviewDraft[] = [], previous: PreviousDraft[] = []) {
  const inlineDrafts = new Map<DiffLine, (ReviewDraft | PreviousDraft)[]>();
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
  function placeDraft(draft: ReviewDraft | PreviousDraft, { path, end }: Location) {
    const { anchor } = draft;
    const file = anchor && files.find(file => getFilePath(file) === path);
    const line = file && findLine(file, anchor.side, end);
    if (!line || !anchor) return false;
    inlineDrafts.set(line, [...(inlineDrafts.get(line) ?? []), draft]);
    openInlineFiles.add(path);
    commentCounts.set(path, (commentCounts.get(path) ?? 0) + 1);
    return true;
  }
  for (const draft of drafts) {
    if (draft.status === 'dismissed') dismissed.push(draft);
    else if (!draft.anchor || !placeDraft(draft, draft.anchor)) generalDrafts.push(draft);
  }
  for (const draft of previous) {
    if (draft.current) placeDraft(draft, draft.current);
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
