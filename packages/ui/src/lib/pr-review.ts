import type { DiffFile, DiffLine } from '@diffity/parser';
import type { CommentSide } from '../components/comments/types';
import { getFilePath } from './diff-utils';

import type { PublishedThread } from '@diffity/github';

export function lineNumber(line: DiffLine, side: CommentSide) {
  return side === 'old' ? line.oldLineNumber : line.newLineNumber;
}

export function placeThreads(files: DiffFile[], threads: PublishedThread[]) {
  const inline = new Map<DiffLine, PublishedThread[]>();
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
    if (anchor) inline.set(anchor, [...(inline.get(anchor) ?? []), thread]);
    else conversation.push(thread);
  }
  return { inline, conversation, earlier };
}

// `inline` keeps threads in comment order. Walk the diff so the first open thread is the uppermost one.
export function threadsByFile(files: DiffFile[], inline: Map<DiffLine, PublishedThread[]>) {
  const counts = new Map<string, number>(), first = new Map<string, string>();
  for (const file of files) for (const hunk of file.hunks) for (const line of hunk.lines) {
    for (const thread of inline.get(line) ?? []) {
      if (!thread.path || thread.isResolved) continue;
      counts.set(thread.path, (counts.get(thread.path) ?? 0) + 1);
      if (!first.has(thread.path)) first.set(thread.path, thread.url);
    }
  }
  return { counts, first };
}
