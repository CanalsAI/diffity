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

  it('anchors a deleted line from originalLine when GitHub leaves line null', () => {
    const deleted = { ...thread, line: null, originalLine: 3 };
    const outdated = { ...deleted, url: 'old', isOutdated: true };
    const { inline, conversation, earlier } = placeThreads([file], [deleted, outdated]);
    expect(inline.get(hunk.lines[0])).toEqual([deleted]);
    expect(conversation).toEqual([]);
    expect(earlier).toEqual([outdated]);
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
