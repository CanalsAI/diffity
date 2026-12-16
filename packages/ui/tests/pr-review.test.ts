import { describe, expect, it } from 'vitest';
import type { PublishedThread } from '@diffity/github';
import { parseDiff } from '@diffity/parser';
import { placeThreads } from '../src/lib/pr-review';

const [file] = parseDiff([
  'diff --git a/old.ts b/new.ts', 'rename from old.ts', 'rename to new.ts',
  '@@ -3,2 +8,2 @@', '-before', '+after', ' context',
].join('\n')).files;
const hunk = file.hunks[0];
const thread: PublishedThread = { url: 'discussion', path: 'new.ts', line: 4, diffSide: 'LEFT',
  comments: [{ author: 'Ben', body: 'Question', at: '' }, { author: 'Zach', body: 'Reply', at: '' }] };

describe('published review diff', () => {
  it('anchors the entire left-side thread to its context row after a rename', () => {
    const { inline, conversation } = placeThreads([file], [thread]);
    expect(inline.get(hunk.lines[2])).toEqual([thread]);
    expect(conversation).toEqual([]);
  });

  it('keeps file-level threads on a binary file and counts only open threads', () => {
    const path = 'logo.png';
    const files = parseDiff('diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ').files;
    const open: PublishedThread = { ...thread, path, subjectType: 'FILE', line: null, isResolved: false };
    const resolved = { ...open, url: 'resolved', isResolved: true };

    const placed = placeThreads(files, [resolved, open]);

    expect(placed.fileThreads.get(path)).toEqual([resolved, open]);
    expect(placed.commentCounts.get(path)).toBe(1);
    expect(placed.openInlineFiles.has(path)).toBe(false);
    expect(placed.conversation).toEqual([]);
  });

  it('groups unresolved outdated threads separately and omits resolved outdated threads', () => {
    const outdated = { ...thread, isOutdated: true, hunk: '-original' };
    const unanchored = { ...thread, line: 99 };
    const general = { ...thread, path: undefined };
    const resolved = { ...thread, isResolved: true };
    const { inline, conversation, earlier } = placeThreads([file], [
      outdated, { ...outdated, isResolved: true }, unanchored, general, resolved,
    ]);
    expect(earlier).toEqual([outdated]);
    expect(conversation).toEqual([unanchored, general]);
    expect(inline.get(hunk.lines[2])).toEqual([resolved]);
  });
});
