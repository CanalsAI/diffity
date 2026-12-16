import { beforeEach, expect, it, vi } from 'vitest';
import { getSingletonHighlighter, type BundledLanguage } from 'shiki';

vi.mock('shiki', async importOriginal => {
  const shiki = await importOriginal<typeof import('shiki')>();
  return { ...shiki, getSingletonHighlighter: vi.fn(shiki.getSingletonHighlighter) };
});

beforeEach(() => {
  vi.resetModules();
  vi.mocked(getSingletonHighlighter).mockClear();
});

function requestedLanguages() {
  return vi.mocked(getSingletonHighlighter).mock.calls.flatMap(([options]) => options?.langs);
}

it('loads just TypeScript for a TypeScript file', async () => {
  const { loadHighlighter } = await import('../src/hooks/use-highlighter');
  await loadHighlighter('typescript');
  expect(requestedLanguages()).toEqual(['typescript']);
});

it('loads Svelte preprocessors without expanding nested Markdown fences', async () => {
  const { loadHighlighter } = await import('../src/hooks/use-highlighter');

  await loadHighlighter('svelte');

  expect(requestedLanguages()).toContain('scss');
  expect(requestedLanguages()).toContain('markdown');
  expect(requestedLanguages()).not.toContain('python');
});

it.each<[BundledLanguage, boolean]>([
  ['svelte', true],
  ['html', true],
  ['markdown', true],
  ['typescript', false],
  ['python', false],
])('reports that %s embeds other languages: %s', async (lang, expected) => {
  const { loadHighlighter } = await import('../src/hooks/use-highlighter');
  expect((await loadHighlighter(lang)).embedsLanguages).toBe(expected);
});

it.each<[BundledLanguage, BundledLanguage, string, string]>([
  ['mdx', 'tsx', 'export const Card = () => <div>Hello</div>', 'div'],
  ['markdown', 'yaml', '---\ndraft: true\n---', 'true'],
  ['markdown', 'typescript', '``` ts\nexport const n: number = 42;\n```', 'number'],
  ['vue', 'scss', '<style lang = "scss">\n$brand: red;\n</style>', 'red'],
  ['latex', 'python', '\\begin{minted}{python}\ndef f(): return 42\n\\end{minted}', 'return'],
  ['pug', 'scss', ':scss\n  $brand: red;', 'red'],
])('loads %s with embedded %s coloring', async (lang, embedded, source, expectedToken) => {
  const { loadHighlighter } = await import('../src/hooks/use-highlighter');

  const { highlighter } = await loadHighlighter(lang);
  const { tokens, fg } = highlighter.codeToTokens(source, { lang, theme: 'github-dark-default' });

  expect(requestedLanguages()).toContain(embedded);
  const token = tokens.flat().find(token => token.content === expectedToken);
  expect(token?.color).toEqual(expect.any(String));
  expect(token?.color).not.toBe(fg);
});

it.each<[string, BundledLanguage | null]>([
  ['scripts/build.cjs', 'javascript'],
  ['src/index.mjs', 'javascript'],
  ['src/index.CJS', 'javascript'],
  ['src/config.cts', 'typescript'],
  ['src/config.mts', 'typescript'],
  ['.babelrc', 'jsonc'],
  ['home/.zshrc', 'bash'],
  ['ci/Jenkinsfile', 'groovy'],
  ['assets/unknown.xyz', null],
])('detects the language of %s as %s', async (filePath, expected) => {
  const { getLang } = await import('../src/hooks/use-highlighter');
  expect(getLang(filePath)).toBe(expected);
});
