import { useContext, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { DiffHunk, FileStatus } from '@diffity/parser';
import type { GrammarState } from 'shiki/types';
import { lineNumber } from '../lib/pr-review';
import { buildFileSyntaxMap, oldLinesFromHunks } from '../lib/file-syntax';
import type { SyntaxToken } from '../lib/syntax-token';
import { fileContentOptions } from '../queries/file';
import { useHighlighter } from './use-highlighter';

export const PrDiffTheme = createContext<'light' | 'dark'>('dark');

type Highlighter = (code: string, theme: 'light' | 'dark') => { tokens: SyntaxToken[] }[] | null;

function colorHunks(hunks: DiffHunk[], highlight: Highlighter, theme: 'light' | 'dark') {
  const map = new Map<string, SyntaxToken[]>();
  for (const hunk of hunks) {
    for (const side of ['old', 'new'] as const) {
      const rows = hunk.lines.filter(line => lineNumber(line, side) !== null);
      const colored = highlight(rows.map(line => line.content).join('\n'), theme);
      colored?.forEach((line, i) => {
        const row = rows[i];
        if (!row) return;
        const key = side === 'old' && row.type === 'context' ? 'old-context' : row.type;
        map.set(key + '-' + lineNumber(row, side), line.tokens);
      });
    }
  }
  return map;
}

// Languages that embed another grammar (Svelte, Vue, HTML, Markdown) need the
// unchanged lines above each hunk. Other languages can be colored from the hunk alone.
export function usePrDiffTokens(hunks: DiffHunk[], path: string | null, source?: {
  status?: FileStatus; oldPath?: string; baseRef?: string;
}) {
  const theme = useContext(PrDiffTheme);
  const { highlight, highlightSegment, embedsLanguages } = useHighlighter(path);
  const queryClient = useQueryClient();
  const plain = useMemo(
    () => !path || embedsLanguages ? new Map<string, SyntaxToken[]>() : colorHunks(hunks, highlight, theme),
    [hunks, highlight, theme, path, embedsLanguages],
  );
  const [embedded, setEmbedded] = useState<{ path: string; theme: 'light' | 'dark'; map: Map<string, SyntaxToken[]> } | null>(null);
  const status = source?.status;
  const oldPath = source?.oldPath;
  const baseRef = source?.baseRef;

  useEffect(() => {
    if (!path || !embedsLanguages) return;
    let cancelled = false;
    const filePath = oldPath && oldPath !== '/dev/null' ? oldPath : path;
    const color = (code: string, grammarState?: GrammarState) => highlightSegment(code, theme, grammarState);
    void (async () => {
      let oldLines: string[] | null = null;
      try {
        if (status === 'added') oldLines = [];
        else if (status === 'deleted') oldLines = oldLinesFromHunks(hunks);
        else if (baseRef) oldLines = await queryClient.ensureQueryData(fileContentOptions(filePath, true, baseRef));
      } catch {
        oldLines = null;
      }
      if (cancelled) return;
      const fileSyntax = oldLines
        ? await buildFileSyntaxMap(hunks, oldLines, color, () => cancelled)
        : null;
      if (cancelled) return;
      setEmbedded({ path, theme, map: fileSyntax?.map ?? colorHunks(hunks, highlight, theme) });
    })();
    return () => { cancelled = true; };
  }, [hunks, path, embedsLanguages, highlight, highlightSegment, theme, queryClient, status, oldPath, baseRef]);

  if (embedsLanguages && embedded?.path === path && embedded.theme === theme) return embedded.map;
  return plain;
}
