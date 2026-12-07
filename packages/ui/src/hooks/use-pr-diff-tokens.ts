import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import { buildFileSyntaxMap } from '../lib/file-syntax';
import type { DiffHunk } from '@diffity/parser';
import { lineNumber } from '../lib/pr-review';
import type { SyntaxToken } from '../lib/syntax-token';
import { useHighlighter } from './use-highlighter';
export const PrDiffTheme = createContext<'light' | 'dark'>('dark');

export function usePrDiffTokens(hunks: DiffHunk[], path: string | null, prUrl?: string, oldBlob?: string) {
  const theme = useContext(PrDiffTheme);
  const { highlight, highlightSegment, embedsLanguages } = useHighlighter(path);
  const hasSource = !!(path && hunks.length && embedsLanguages && prUrl && oldBlob);
  const { data: oldLines } = useQuery({
    queryKey: ['published-blob', prUrl, oldBlob],
    enabled: hasSource,
    staleTime: Infinity,
    queryFn: ({ signal }) => /^0+$/.test(oldBlob!) ? [] : apiFetch<string[] | null>(
      '/api/github/published-review?' + new URLSearchParams({ pr: prUrl!, blob: oldBlob! }), { signal }),
  });
  const [syntax, setSyntax] = useState<Map<string, SyntaxToken[]> | null>(null);
  useEffect(() => {
    setSyntax(null);
    if (!hasSource || !oldLines) return;
    let cancelled = false;
    void buildFileSyntaxMap(hunks, oldLines, (code, state) => highlightSegment(code, theme, state), () => cancelled)
      .then(result => { if (!cancelled && result) setSyntax(result.map); });
    return () => { cancelled = true; };
  }, [hasSource, oldLines, hunks, highlightSegment, theme]);

  const fallback = useMemo(() => {
    const map = new Map<string, SyntaxToken[]>();
    // Embedding grammars need the base file's carried state. Coloring a hunk
    // alone keeps the outer language for a script, style, or fence opened above it.
    if (!path || embedsLanguages) return map;
    for (const hunk of hunks) {
      for (const side of ['old', 'new'] as const) {
        const rows = hunk.lines.filter(line => lineNumber(line, side) !== null);
        const colored = highlight(rows.map(line => line.content).join('\n'), theme);
        colored?.forEach((line, i) => { const row = rows[i];
          if (row) {
            const key = side === 'old' && row.type === 'context' ? 'old-context' : row.type;
            map.set(key + '-' + lineNumber(row, side), line.tokens);
          } });
      }
    }
    return map;
  }, [hunks, highlight, theme, path, embedsLanguages]);
  return syntax ?? fallback;
}
