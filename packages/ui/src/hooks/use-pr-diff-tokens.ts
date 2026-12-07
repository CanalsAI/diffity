import { createContext, useContext, useMemo } from 'react';
import type { DiffHunk } from '@diffity/parser';
import { lineNumber } from '../lib/pr-review';
import type { SyntaxToken } from '../lib/syntax-token';
import { useHighlighter } from './use-highlighter';
export const PrDiffTheme = createContext<'light' | 'dark'>('dark');

export function usePrDiffTokens(hunks: DiffHunk[], path: string | null) {
  const theme = useContext(PrDiffTheme);
  const { highlight } = useHighlighter(path);
  return useMemo(() => {
    const map = new Map<string, SyntaxToken[]>();
    if (!path) return map;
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
  }, [hunks, highlight, theme, path]);
}
