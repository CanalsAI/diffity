import { expect, it } from 'vitest';
import { parseDiff } from '@diffity/parser';
import type { CommentThread } from '../src/components/comments/types';
import { indexLines, matchingPatchLines, needsBaseForRange, placeThreads, readRange } from '../src/lib/comment-anchors';

const [file] = parseDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -2,2 +2,3 @@
+added
 first
 second
`).files;
const old = ['hidden', 'first', 'second', 'last'];
const visible = indexLines(file.hunks, []);
const thread: CommentThread = {
  filePath: 'a.ts', side: 'new', id: 'note', comments: [], status: 'open',
  startLine: 2, endLine: 3, anchorContent: 'first\nsecond',
};

it('marks an exact match as relocated without changing the saved coordinates', () => {
  const { anchored, orphaned } = placeThreads(file, [thread], visible, old);

  expect(orphaned).toEqual([]);
  expect(anchored).toEqual([{ ...thread, localOnly: true, startLine: 3, endLine: 4 }]);
  expect(thread.startLine).toBe(2);
});

it('keeps a matching range on the original side without loading the full file', () => {
  const original = { ...thread, side: 'old' as const };
  expect(needsBaseForRange(visible, original)).toBe(false);
  expect(matchingPatchLines(file, original)).toHaveLength(2);
  expect(placeThreads(file, [original], visible).anchored).toEqual([original]);
});

it('does not move a thread when the same snippet also occurs outside the patch', () => {
  const base = [...old, 'first', 'second'];
  expect(placeThreads(file, [thread], visible, base).orphaned).toEqual([thread]);
});

it('keeps the original snippet available when the selected code was edited', () => {
  const edited = { ...thread, anchorContent: 'first\nchanged' };
  expect(placeThreads(file, [edited], visible, old).orphaned).toEqual([edited]);
});

it('does not lose a thread whose last line is outside the visible diff', () => {
  const partial = { ...thread, startLine: 4, endLine: 5, anchorContent: 'second\nlast' };
  expect(placeThreads(file, [partial], visible, old).orphaned).toEqual([partial]);
});

it('includes expanded context in the range in line number order', () => {
  const expanded = indexLines(file.hunks, [{ type: 'context', oldLineNumber: 4, newLineNumber: 5, content: 'last' }]);
  expect(readRange(expanded.new, 4, 5)).toBe('second\nlast');
});

it('keeps comments on expanded context inline and local', () => {
  const expanded = indexLines(file.hunks, [{ type: 'context', oldLineNumber: 4, newLineNumber: 5, content: 'last' }]);
  const range = { ...thread, startLine: 4, endLine: 5, anchorContent: 'second\nlast' };

  expect(matchingPatchLines(file, range)).toBeNull();
  expect(placeThreads(file, [range], expanded).anchored).toEqual([{ ...range, localOnly: true }]);
});

it('reconstructs legacy comments across collapsed gaps without offering to post them', () => {
  const [changed] = parseDiff('diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n first\n@@ -3 +3 @@\n last').files;
  const lines = indexLines(changed.hunks, []);
  const legacy = { ...thread, startLine: 1, endLine: 3, anchorContent: undefined };

  expect(needsBaseForRange(lines, legacy)).toBe(true);
  expect(needsBaseForRange(lines, { ...legacy, endLine: 1 })).toBe(false);
  expect(matchingPatchLines(changed, legacy)).toBeNull();
  expect(placeThreads(changed, [legacy], lines, ['first', 'middle', 'last']).anchored)
    .toEqual([{ ...legacy, localOnly: true }]);
});

it('leaves a moved thread outdated if the cached base no longer matches the patch', () => {
  expect(placeThreads(file, [thread], visible, ['hidden', 'different', 'second']).orphaned).toEqual([thread]);
});

it('relocates a comment on a newly added file without a base request', () => {
  const [added] = parseDiff('diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,2 @@\n+first\n+second').files;
  const result = placeThreads(added, [thread], indexLines(added.hunks, []));
  expect(result.anchored[0]).toMatchObject({ startLine: 1, endLine: 2 });
});

it('distinguishes a comment on a blank line from a legacy comment without a snippet', () => {
  const blank = { ...thread, endLine: 2, anchorContent: '' };
  const legacy = { ...blank, anchorContent: undefined };

  const result = placeThreads(file, [blank, legacy], visible, old);

  expect(result.orphaned).toEqual([blank]);
  expect(result.anchored).toEqual([legacy]);
});

it('captures and reattaches a range across collapsed lines after another edit', () => {
  const [changed] = parseDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,1 +1,2 @@
+intro
+start
-first
@@ -4,1 +5,1 @@
-last
+end
`).files;
  const range = { ...thread, startLine: 1, endLine: 4, anchorContent: 'start\nmiddle\ngap\nend' };

  const result = placeThreads(changed, [range], indexLines(changed.hunks, []), ['first', 'middle', 'gap', 'last']);

  expect(result.codeAt('new', 2, 5)).toBe(range.anchorContent);
  expect(result.anchored[0]).toMatchObject({ startLine: 2, endLine: 5 });
});

it('does not invent missing context when the base cannot be verified', () => {
  const [changed] = parseDiff('diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n first\n@@ -3 +3 @@\n last').files;
  const range = { ...thread, startLine: 1, endLine: 3, anchorContent: 'first\nmiddle\nlast' };

  const result = placeThreads(changed, [range], indexLines(changed.hunks, []), ['wrong', 'middle', 'last']);

  expect(result.codeAt('new', 1, 3)).toBeNull();
  expect(result.orphaned).toEqual([range]);
});
