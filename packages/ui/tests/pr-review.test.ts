import { describe, expect, it } from 'vitest';
import type { PublishedThread } from '@diffity/github';
import { parseDiff } from '@diffity/parser';
import { placeThreads, threadsByFile } from '../src/lib/pr-review';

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

const commented = parseDiff([
  'diff --git a/file.ts b/file.ts',
  '@@ -1,3 +1,3 @@', ' alpha', '-beta', '+beta', ' gamma',
].join('\n')).files;

function openThread(url: string, line: number, side: 'LEFT' | 'RIGHT', isResolved = false): PublishedThread {
  return { url, path: 'file.ts', line, diffSide: side, isResolved, comments: [{ author: 'A', body: url, at: '' }] };
}

describe('threadsByFile', () => {
  it('picks the uppermost unresolved thread instead of the oldest anchored line', () => {
    const top = openThread('top', 1, 'RIGHT');
    const bottom = openThread('bottom', 3, 'RIGHT');
    const olderFirst = placeThreads(commented, [bottom, top]);
    expect(threadsByFile(commented, olderFirst.inline).first.get('file.ts')).toBe('top');

    const resolvedTop = openThread('resolved-top', 1, 'RIGHT', true);
    const middle = openThread('middle', 2, 'LEFT');
    const anchoredEarly = placeThreads(commented, [resolvedTop, bottom, middle]);
    const { counts, first } = threadsByFile(commented, anchoredEarly.inline);
    expect(first.get('file.ts')).toBe('middle');
    expect(counts.get('file.ts')).toBe(2);
  });

  it('keeps the first rendered unresolved thread when several share a line', () => {
    const older = openThread('older', 2, 'RIGHT');
    const newer = openThread('newer', 2, 'RIGHT');
    const { inline } = placeThreads(commented, [older, newer]);
    const { counts, first } = threadsByFile(commented, inline);
    expect(first.get('file.ts')).toBe('older');
    expect(counts.get('file.ts')).toBe(2);
  });
});
