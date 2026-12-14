import { useEffect, useMemo, useState } from 'react';
import type { DiffFile } from '@diffity/parser';
import { buildFileSyntaxMap, oldLinesFromHunks } from '../lib/file-syntax';
import { useHighlighter } from './use-highlighter';
import type { SyntaxToken } from '../lib/syntax-token';

export function useFileSyntax(
  path: string | null,
  file: DiffFile | undefined,
  theme: 'light' | 'dark',
  loadOldLines?: () => Promise<string[] | null>,
  showTail = false,
) {
  const { highlight, highlightSegment, ready, embedsLanguages } = useHighlighter(path);
  const highlightLine = useMemo(() => ready ? (code: string) => highlight(code, theme) : undefined, [ready, highlight, theme]);
  const [syntax, setSyntax] = useState<{
    file: DiffFile;
    map: Map<string, SyntaxToken[]>;
    loadTail?: () => Promise<Map<string, SyntaxToken[]>>;
  }>();

  useEffect(() => {
    if (!ready || !file) return;
    let cancelled = false;
    const color = (lines: string[] | null) => buildFileSyntaxMap(
      file.hunks, lines, (code, state) => highlightSegment(code, theme, state), () => cancelled,
    );

    const highlightFile = async () => {
      if (!embedsLanguages || !loadOldLines) return color(null);
      const oldLines = file.status === 'added' ? []
        : file.status === 'deleted' ? oldLinesFromHunks(file.hunks)
        : await loadOldLines().catch(() => null);
      if (cancelled) return null;
      const result = await color(oldLines);
      if (result || cancelled || !oldLines) return result;
      return color(null);
    };

    const frame = requestAnimationFrame(() => {
      void highlightFile().then(result => {
        if (!cancelled) setSyntax(result ? { file, ...result } : undefined);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [file, highlightSegment, theme, ready, embedsLanguages, loadOldLines]);

  useEffect(() => {
    if (!showTail || !syntax?.loadTail || syntax.file !== file) return;
    void syntax.loadTail().then(tail => {
      setSyntax(current => current === syntax ? { file: syntax.file, map: new Map([...syntax.map, ...tail]) } : current);
    });
  }, [file, showTail, syntax]);

  return { syntaxMap: syntax?.file === file ? syntax?.map : undefined, highlightLine };
}
