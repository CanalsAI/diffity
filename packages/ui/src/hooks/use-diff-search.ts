import { useState, useEffect, useMemo, useCallback, type RefObject, type Dispatch, type SetStateAction } from 'react';
import type { ParsedDiff } from '@diffity/parser';
import type { DiffViewHandle } from '../components/diff/diff-view';
import { findMatches, focusSearchInput } from '../lib/diff-search';

export function useDiffSearch(diff: ParsedDiff | undefined | null, diffViewRef: RefObject<DiffViewHandle | null>,
  setCollapsedFiles: Dispatch<SetStateAction<Set<string>>>) {
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [searchIndex, setSearchIndex] = useState(-1);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearchQuery(searchQuery), 150);
    return () => clearTimeout(id);
  }, [searchQuery]);

  const searchMatches = useMemo(() => {
    if (!diff || debouncedSearchQuery.length === 0) {
      return [];
    }
    return findMatches(diff.files, debouncedSearchQuery);
  }, [diff, debouncedSearchQuery]);

  useEffect(() => {
    setSearchIndex(searchMatches.length > 0 ? 0 : -1);
  }, [searchMatches]);

  const currentMatch = searchIndex >= 0 ? searchMatches[searchIndex] : undefined;
  const currentMatchId = currentMatch?.id ?? null;
  const searchExpandFile = currentMatch?.filePath ?? null;

  useEffect(() => {
    if (!currentMatch) {
      return;
    }
    setCollapsedFiles((prev) => {
      if (!prev.has(currentMatch.filePath)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(currentMatch.filePath);
      return next;
    });
    const frame = requestAnimationFrame(() => {
      diffViewRef.current?.scrollToLine(currentMatch.fileIndex, currentMatch.lineKey);
    });
    return () => cancelAnimationFrame(frame);
  }, [currentMatchId]);

  const focusDiffSearch = useCallback(() => {
    const input = document.querySelector(
      'input[placeholder="Search changes..."]',
    ) as HTMLInputElement | null;
    if (!input) {
      return;
    }
    const selection = focusSearchInput(input);
    if (selection) {
      setSearchQuery(selection);
    }
  }, []);

  const goToNextMatch = useCallback(() => {
    setSearchIndex((i) => (searchMatches.length === 0 ? -1 : (i + 1) % searchMatches.length));
  }, [searchMatches.length]);

  const goToPrevMatch = useCallback(() => {
    setSearchIndex((i) => (searchMatches.length === 0 ? -1 : (i - 1 + searchMatches.length) % searchMatches.length));
  }, [searchMatches.length]);

  return { searchQuery, setSearchQuery, searchIndex, debouncedSearchQuery, searchMatches, currentMatchId, searchExpandFile, focusDiffSearch, goToNextMatch, goToPrevMatch };
}
