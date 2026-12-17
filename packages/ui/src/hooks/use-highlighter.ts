import { useState, useEffect, useCallback } from 'react';
import { bundledLanguages, getSingletonHighlighter, type Highlighter, type BundledLanguage } from 'shiki';
import type { GrammarState } from 'shiki/types';

const LANG_MAP: Record<string, BundledLanguage> = {
  ts: 'typescript',
  tsx: 'tsx',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  es6: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonl: 'json',
  geojson: 'json',
  webmanifest: 'json',
  ipynb: 'json',
  'code-workspace': 'jsonc',
  css: 'css',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'mdx',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  rs: 'rust',
  go: 'go',
  java: 'java',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ksh: 'bash',
  fish: 'fish',
  ps1: 'powershell',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'xml',
  svg: 'xml',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  dockerfile: 'dockerfile',
  toml: 'toml',
  ini: 'ini',
  lua: 'lua',
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  h: 'c',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  'h++': 'cpp',
  cs: 'csharp',
  swift: 'swift',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  vue: 'vue',
  svelte: 'svelte',
  php: 'php',
  r: 'r',
  scss: 'scss',
  less: 'less',
  sass: 'sass',
  styl: 'stylus',
  dart: 'dart',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  hs: 'haskell',
  clj: 'clojure',
  cljs: 'clojure',
  pl: 'perl',
  pm: 'perl',
  zig: 'zig',
  nim: 'nim',
  ml: 'ocaml',
  mli: 'ocaml',
  fs: 'fsharp',
  fsx: 'fsharp',
  groovy: 'groovy',
  gradle: 'groovy',
  tf: 'hcl',
  tfvars: 'hcl',
  hcl: 'hcl',
  proto: 'protobuf',
  prisma: 'prisma',
  astro: 'astro',
  m: 'objective-c',
  mm: 'objective-cpp',
  tex: 'latex',
  latex: 'latex',
  diff: 'diff',
  patch: 'diff',
  nginx: 'nginx',
  conf: 'ini',
  cfg: 'ini',
  env: 'dotenv',
  bat: 'bat',
  cmd: 'bat',
  asm: 'asm',
  s: 'asm',
  jsonc: 'jsonc',
  json5: 'json5',
  csv: 'csv',
  tsv: 'csv',
  wasm: 'wasm',
  ejs: 'html',
  hbs: 'handlebars',
  pug: 'pug',
  jade: 'pug',
  rst: 'rst',
  jl: 'julia',
  v: 'v',
  sol: 'solidity',
  luau: 'luau',
  glsl: 'glsl',
  hlsl: 'hlsl',
  wgsl: 'wgsl',
};

const FILENAME_MAP: Record<string, BundledLanguage> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  cmakelists: 'cmake',
  gemfile: 'ruby',
  rakefile: 'ruby',
  justfile: 'just',
  vagrantfile: 'ruby',
  podfile: 'ruby',
  brewfile: 'ruby',
  fastfile: 'ruby',
  guardfile: 'ruby',
  jenkinsfile: 'groovy',
  '.bashrc': 'bash',
  '.bash_profile': 'bash',
  '.bash_aliases': 'bash',
  '.profile': 'bash',
  '.zshrc': 'bash',
  '.zshenv': 'bash',
  '.zprofile': 'bash',
  '.babelrc': 'jsonc',
  '.eslintrc': 'jsonc',
  '.prettierrc': 'jsonc',
  '.swcrc': 'jsonc',
};

export function getLang(filePath: string): BundledLanguage | null {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const fileName = filePath.split('/').pop()?.toLowerCase() || '';

  const fileNameMatch = FILENAME_MAP[fileName];
  if (fileNameMatch) {
    return fileNameMatch;
  }

  return LANG_MAP[ext] || null;
}

const ALL_LANGS: BundledLanguage[] = [
  ...new Set([
    ...Object.values(LANG_MAP),
    ...Object.values(FILENAME_MAP),
  ]),
];

// Tokens the stock theme renders too dim to read once a diff row tints the
// background behind them.
const DARK_COLOR_REPLACEMENTS: Record<string, string> = {
  '#8b949e': '#a5b0bb',
  '#ff7b72': '#ff8985',
};

const languages = new Map<BundledLanguage, Promise<Highlighter>>();

function loadLanguage(lang: BundledLanguage) {
  const existing = languages.get(lang);
  if (existing) return existing;

  const loading = getSingletonHighlighter({
    themes: ['github-light', 'github-dark-default'],
    langs: [lang],
  }).catch(error => {
    languages.delete(lang);
    throw error;
  });
  languages.set(lang, loading);
  return loading;
}

export async function loadHighlighter(lang: BundledLanguage) {
  const [highlighter, grammars] = await Promise.all([loadLanguage(lang), bundledLanguages[lang]()]);
  const embedded = grammars.default.flatMap(grammar => grammar.embeddedLangsLazy ?? []);
  if (embedded.length) {
    // Svelte includes its template preprocessors without expanding Markdown inside documentation comments.
    const optional = lang === 'svelte'
      ? embedded.filter((name): name is BundledLanguage => Object.hasOwn(bundledLanguages, name))
      : ALL_LANGS;
    await Promise.allSettled(optional.map(loadLanguage));
  }
  return { highlighter, embedsLanguages: embedded.length > 0 || grammars.default.some(grammar => grammar.embeddedLangs?.length) };
}

export interface HighlightedTokens {
  tokens: { text: string; color?: string }[];
}

export interface HighlightedSegment {
  lines: HighlightedTokens[];
  state: GrammarState | undefined;
}

export function useHighlighter(filePath: string | null) {
  const lang = filePath ? getLang(filePath) : null;
  const [loaded, setLoaded] = useState<{ lang: BundledLanguage; highlighter: Highlighter; embedsLanguages: boolean } | null>(null);
  const highlighter = loaded && loaded.lang === lang ? loaded.highlighter : null;
  const embedsLanguages = loaded?.lang === lang && loaded.embedsLanguages;

  useEffect(() => {
    if (!lang) return;
    let active = true;
    loadHighlighter(lang).then(({ highlighter, embedsLanguages }) => {
      if (active) setLoaded({ lang, highlighter, embedsLanguages });
    }).catch(() => { /* Leave the file as plain text if its grammar is unavailable. */ });
    return () => { active = false; };
  }, [lang]);

  const highlightSegment = useCallback((code: string, theme: 'light' | 'dark', grammarState?: GrammarState): HighlightedSegment | null => {
    if (!highlighter || !lang) {
      return null;
    }

    const shikiTheme = theme === 'dark' ? 'github-dark-default' : 'github-light';

    try {
      const result = highlighter.codeToTokens(code, {
        lang,
        theme: shikiTheme,
        colorReplacements: theme === 'dark' ? DARK_COLOR_REPLACEMENTS : undefined,
        grammarState,
      });

      return {
        lines: result.tokens.map(line => ({
          tokens: line.map(token => ({
            text: token.content,
            color: token.color,
          })),
        })),
        state: highlighter.getLastGrammarState(result.tokens),
      };
    } catch {
      return null;
    }
  }, [highlighter, lang]);

  const highlight = useCallback(
    (code: string, theme: 'light' | 'dark'): HighlightedTokens[] | null => highlightSegment(code, theme)?.lines ?? null,
    [highlightSegment],
  );

  return { highlight, highlightSegment, ready: highlighter !== null, embedsLanguages };
}
