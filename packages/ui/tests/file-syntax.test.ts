import { expect, it, vi } from 'vitest';
import type { DiffHunk, DiffLine } from '@diffity/parser';
import type { GrammarState } from 'shiki/types';
import { loadHighlighter } from '../src/hooks/use-highlighter';
import { buildFileSyntaxMap, restoreOldLines } from '../src/lib/file-syntax';

const oldLines = [
  '<script lang="ts">',
  '  import { onMount } from "svelte";',
  '  export let count: number = 0;',
  '  let total = 1;',
  '</script>',
  '',
  '<style lang="scss">',
  '  $brand: red;',
  '</style>',
];

const line = (type: DiffLine['type'], content: string, oldLineNumber: number | null, newLineNumber: number | null): DiffLine =>
  ({ type, content, oldLineNumber, newLineNumber });

const hunk = (oldStart: number, oldCount: number, newStart: number, newCount: number, lines: DiffLine[]): DiffHunk =>
  ({ header: '', oldStart, oldCount, newStart, newCount, lines });

const scriptHunk = hunk(3, 2, 3, 2, [
  line('context', oldLines[2], 3, 3),
  line('delete', '  let total = 1;', 4, null),
  line('add', '  let total = 2;', null, 4),
]);

const styleHunk = hunk(7, 3, 7, 3, [
  line('context', oldLines[6], 7, 7),
  line('delete', '  $brand: red;', 8, null),
  line('add', '  $brand: blue;', null, 8),
  line('context', oldLines[8], 9, 9),
]);

async function setup() {
  const { highlighter } = await loadHighlighter('svelte');
  const theme = 'github-dark-default';
  const fg = highlighter.codeToTokens('x', { lang: 'svelte', theme }).fg;
  const highlight = vi.fn((code: string, grammarState?: GrammarState) => {
    const result = highlighter.codeToTokens(code, { lang: 'svelte', theme, grammarState });
    return {
      lines: result.tokens.map(tokens => ({ tokens: tokens.map(token => ({ text: token.content, color: token.color })) })),
      state: highlighter.getLastGrammarState(result.tokens),
    };
  });
  const isColored = (tokens: { text: string; color?: string }[] | undefined, text: string) => {
    const color = tokens?.find(token => token.text === text)?.color;
    return color !== undefined && color !== fg;
  };
  return { highlight, isColored };
}

it('recovers embedded languages from a preview with only the new blob', async () => {
  const { highlight, isColored } = await setup();
  const hunks = [
    hunk(4, 1, 3, 0, [line('delete', oldLines[3], 4, null)]),
    hunk(8, 1, 7, 1, [line('delete', oldLines[7], 8, null), line('add', '  $brand: blue;', null, 7)]),
  ];
  const updated = oldLines.filter((_, i) => i !== 3);
  updated[6] = '  $brand: blue;';

  const original = restoreOldLines(hunks, updated);
  const result = await buildFileSyntaxMap(hunks, original, highlight, () => false);

  expect(original).toEqual(oldLines);
  expect(isColored(result?.map.get('delete-4'), 'let')).toBe(true);
  expect(isColored(result?.map.get('add-7'), 'blue')).toBe(true);
});

it('colors script code in a hunk that starts after the opening script tag', async () => {
  const { highlight, isColored } = await setup();
  const result = await buildFileSyntaxMap([scriptHunk], oldLines, highlight, () => false);
  expect(isColored(result?.map.get('context-3'), 'number')).toBe(true);
  expect(isColored(result?.map.get('add-4'), 'let')).toBe(true);
  expect(isColored(result?.map.get('delete-4'), 'let')).toBe(true);
});

it('colors lines in the unchanged gap between hunks and style code in the later hunk', async () => {
  const { highlight, isColored } = await setup();
  const result = await buildFileSyntaxMap([scriptHunk, styleHunk], oldLines, highlight, () => false);
  expect(isColored(result?.map.get('context-5'), 'script')).toBe(true);
  expect(isColored(result?.map.get('delete-8'), 'red')).toBe(true);
  expect(isColored(result?.map.get('add-8'), 'blue')).toBe(true);
});

const closingTagFile = ['<script lang="ts">', '  let a = 1;', '</script>', '  let b: number = 2;', '  let c: number = 3;'];

const removeClosingTag = hunk(2, 3, 2, 2, [
  line('context', closingTagFile[1], 2, 2),
  line('delete', closingTagFile[2], 3, null),
  line('context', closingTagFile[3], 4, 3),
]);

it('colors later lines on each side after a hunk removes a closing script tag', async () => {
  const { highlight, isColored } = await setup();
  const result = await buildFileSyntaxMap([removeClosingTag], closingTagFile, highlight, () => false);
  expect(isColored(result?.map.get('delete-3'), 'script')).toBe(true);
  expect(isColored(result?.map.get('context-3'), 'number')).toBe(true);
  expect(isColored(result?.map.get('old-context-4'), 'number')).toBe(false);
  expect(result?.map.has('old-context-4')).toBe(true);
});

it('keeps the old-side coloring of unchanged lines below a hunk whose sides end in different states', async () => {
  const { highlight, isColored } = await setup();
  const result = await buildFileSyntaxMap([removeClosingTag], closingTagFile, highlight, () => false);
  const tail = await result?.loadTail();
  expect(isColored(tail?.get('context-4'), 'number')).toBe(true);
  expect(tail?.has('old-context-5')).toBe(true);
  expect(isColored(tail?.get('old-context-5'), 'number')).toBe(false);
});

it('stores no old-side coloring for unchanged lines when both sides end every hunk in the same state', async () => {
  const { highlight } = await setup();
  const result = await buildFileSyntaxMap([scriptHunk, styleHunk], oldLines, highlight, () => false);
  const tail = await result?.loadTail();
  expect([...(result?.map.keys() ?? []), ...(tail?.keys() ?? [])].some(key => key.startsWith('old-context-'))).toBe(false);
});

it('leaves the lines below the last hunk untokenized until the tail is loaded', async () => {
  const { highlight, isColored } = await setup();
  const result = await buildFileSyntaxMap([scriptHunk], oldLines, highlight, () => false);
  expect(result?.map.has('context-8')).toBe(false);
  expect(isColored((await result?.loadTail())?.get('context-8'), 'red')).toBe(true);
});

it('tokenizes an unchanged gap once while both sides end the previous hunk in the same state', async () => {
  const { highlight } = await setup();
  await buildFileSyntaxMap([scriptHunk, styleHunk], oldLines, highlight, () => false);
  expect(highlight.mock.calls.filter(([code]) => code === oldLines.slice(4, 6).join('\n'))).toHaveLength(1);
});

it('returns null without tokenizing when already cancelled', async () => {
  const { highlight } = await setup();
  expect(await buildFileSyntaxMap([scriptHunk], oldLines, highlight, () => true)).toBeNull();
  expect(highlight).not.toHaveBeenCalled();
});

it('returns null when a hunk line does not match the file content', async () => {
  const { highlight } = await setup();
  const mismatched = { ...scriptHunk, lines: [line('context', 'something else', 3, 3)] };
  expect(await buildFileSyntaxMap([mismatched], oldLines, highlight, () => false)).toBeNull();
});
