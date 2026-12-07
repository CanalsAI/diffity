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
    // A deletion is not in the new file, so GitHub leaves line null and stores the left-side anchor in originalLine.
    const anchorLine = thread.line ?? thread.originalLine;
    let anchor: DiffLine | undefined;
    if (file && anchorLine) {
      for (const hunk of file.hunks) {
        anchor = hunk.lines.find(line => lineNumber(line, side) === anchorLine);
        if (anchor) break;
      }
    }
    if (anchor) inline.set(anchor, [...(inline.get(anchor) ?? []), thread]);
    else conversation.push(thread);
  }
  return { inline, conversation, earlier };
}
