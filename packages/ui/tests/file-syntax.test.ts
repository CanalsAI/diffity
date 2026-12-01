import { expect, it } from 'vitest';
import type { DiffHunk, DiffLine } from '@diffity/parser';
import { loadHighlighter } from '../src/hooks/use-highlighter';
import { buildFileSyntaxMap } from '../src/lib/file-syntax';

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

const scriptHunk: DiffHunk = {
  header: '@@ -3,2 +3,2 @@',
  oldStart: 3,
  oldCount: 2,
  newStart: 3,
  newCount: 2,
  lines: [
    line('context', oldLines[2], 3, 3),
    line('delete', '  let total = 1;', 4, null),
    line('add', '  let total = 2;', null, 4),
  ],
};

async function highlight() {
  const { highlighter } = await loadHighlighter('svelte');
  return (code: string) => highlighter.codeToTokens(code, { lang: 'svelte', theme: 'github-dark-default' }).tokens
    .map(tokens => ({ tokens: tokens.map(token => ({ text: token.content, color: token.color })) }));
}

const colored = (tokens: { text: string; color?: string }[] | undefined, text: string) => tokens?.find(token => token.text === text)?.color;

it('colors script code in a hunk that starts after the opening script tag', async () => {
  const map = buildFileSyntaxMap([scriptHunk], oldLines, await highlight());
  expect(colored(map?.get('context-3'), 'number')).toEqual(expect.any(String));
  expect(colored(map?.get('add-4'), 'let')).toEqual(expect.any(String));
  expect(colored(map?.get('delete-4'), 'let')).toEqual(expect.any(String));
});

it('colors style code in lines outside any hunk', async () => {
  const map = buildFileSyntaxMap([scriptHunk], oldLines, await highlight());
  expect(colored(map?.get('context-8'), 'red')).toEqual(expect.any(String));
});

it('returns null when a hunk line does not match the file content', async () => {
  const hunk = { ...scriptHunk, lines: [line('context', 'something else', 3, 3)] };
  expect(buildFileSyntaxMap([hunk], oldLines, await highlight())).toBeNull();
});
