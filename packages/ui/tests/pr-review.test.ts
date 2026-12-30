import { describe, expect, it } from 'vitest';
import type { EarlierDraft, PublishedThread } from '@diffity/github';
import { parseDiff } from '@diffity/parser';
import { matchEarlierDrafts, placeThreads, verifyMoves } from '../src/lib/pr-review';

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

  it('counts active private drafts alongside public threads on the correct side', () => {
    const draft = { id: '1', source: 'agent' as const, body: 'Question', status: 'pending' as const, version: 1,
      anchor: { path: 'new.ts', side: 'old' as const, start: 3, end: 3 } };
    const dismissed = { ...draft, id: '2', status: 'dismissed' as const };
    const general = { ...draft, id: '3', anchor: null };

    const placed = placeThreads([file], [thread], [draft, dismissed, general]);

    expect(placed.inlineDrafts.get(hunk.lines[0])).toEqual([draft]);
    expect(placed.commentCounts.get('new.ts')).toBe(2);
    expect(placed.generalDrafts).toEqual([general]);
    expect(placed.dismissed).toEqual([dismissed]);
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

describe('drafts from earlier revisions', () => {
  const [changed] = parseDiff([
    'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts',
    '@@ -2,2 +2,3 @@', '+added', ' first', ' second',
  ].join('\n')).files;
  const anchor = { path: 'a.ts', side: 'new' as const, start: 2, end: 3, snippet: 'first\nsecond' };
  const draft: EarlierDraft = { id: 'd', head: 'previous', body: 'Check', source: 'agent', status: 'pending', anchor };
  const old = ['hidden', 'first', 'second', 'last'];

  it('shows exact matches immediately, even while another draft needs verification', () => {
    const exact = { ...draft, id: 'other', anchor: { ...anchor, side: 'old' as const } };
    const { previous, moves } = matchEarlierDrafts([changed], [exact, draft]);

    expect(previous).toEqual([{ ...exact, current: { path: 'a.ts', end: 3 } }, { ...draft, checking: true }]);
    expect(moves.get(changed)?.map(m => m.id)).toEqual([draft.id]);
  });

  it('places a unique moved range on its last matching line and keeps the original anchor', () => {
    const { moves } = matchEarlierDrafts([changed], [draft]);
    const [position] = verifyMoves(changed, moves.get(changed)!, old);
    const placed = placeThreads([changed], [], [], [{ ...draft, ...position }]);

    expect(placed.inlineDrafts.get(changed.hunks[0].lines[2])).toEqual([{ ...draft, current: { path: 'a.ts', end: 4 } }]);
    expect(placed.commentCounts.get('a.ts')).toBe(1);
    expect(placed.generalDrafts).toEqual([]);
  });

  it('places a draft on the renamed file while keeping its original anchor', () => {
    const renamed = { ...changed, status: 'renamed' as const, newPath: 'b.ts' };
    const { moves } = matchEarlierDrafts([renamed], [draft]);
    const [position] = verifyMoves(renamed, moves.get(renamed)!, old);
    const placed = placeThreads([renamed], [], [], [{ ...draft, ...position }]);

    expect(placed.inlineDrafts.get(renamed.hunks[0].lines[2])).toEqual([{ ...draft, current: { path: 'b.ts', end: 4 } }]);
    expect(placed.commentCounts).toEqual(new Map([['b.ts', 1]]));
  });

  it('keeps the draft in history when another file reuses the old path', () => {
    const renamed = { ...changed, status: 'renamed' as const, newPath: 'b.ts' };
    const exact = { ...draft, anchor: { ...anchor, start: 3, end: 4 } };

    expect(matchEarlierDrafts([changed, renamed], [exact])).toEqual({ previous: [exact], moves: new Map() });
  });

  it('keeps ambiguous or unverifiable moves in history', () => {
    const { moves } = matchEarlierDrafts([changed], [draft]);
    const group = moves.get(changed)!;
    expect(verifyMoves(changed, group, [...old, 'first', 'second'])[0].current).toBeUndefined();
    expect(verifyMoves(changed, group, null)[0].current).toBeUndefined();
  });

  it('does not fetch a blob just because the first line matches', () => {
    const partial = { ...draft, anchor: { ...anchor, snippet: 'first\nchanged' } };
    expect(matchEarlierDrafts([changed], [partial])).toEqual({ previous: [partial], moves: new Map() });
  });

  it('places moves in added files directly and skips duplicate matches', () => {
    const [added] = parseDiff([
      'diff --git a/a.ts b/a.ts', 'new file mode 100644', '--- /dev/null', '+++ b/a.ts',
      '@@ -0,0 +1,4 @@', '+first', '+second', '+first', '+last',
    ].join('\n')).files;
    const duplicate = { ...draft, id: 'other', anchor: { ...anchor, end: 2, snippet: 'first' } };

    const { previous, moves } = matchEarlierDrafts([added], [draft, duplicate]);

    expect(previous).toEqual([{ ...draft, current: { path: 'a.ts', end: 2 } }, duplicate]);
    expect(moves.size).toBe(0);
  });

  it('keeps dismissed, missing, incomplete and unmatched snippets out of the current review', () => {
    const history: EarlierDraft[] = [
      { ...draft, status: 'dismissed' }, { ...draft, anchor: null },
      ...[undefined, 'changed', 'first', ' ', 'x'.repeat(4096)].map(snippet => ({ ...draft, anchor: { ...anchor, snippet } })),
    ];
    const { previous, moves } = matchEarlierDrafts([changed], history);

    expect(previous).toEqual(history);
    expect(placeThreads([changed], [], [], previous)).toEqual(placeThreads([changed], []));
    expect(moves.size).toBe(0);
  });
});
