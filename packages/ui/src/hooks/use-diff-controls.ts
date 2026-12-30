import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ParsedDiff } from '@diffity/parser';
import type { DiffViewHandle } from '../components/diff/diff-view';
import { getAutoCollapsedPaths, getFilePath, type ViewMode } from '../lib/diff-utils';
import { getHunkHeaders, scrollToElement } from '../lib/dom-utils';
import { requestHostClose, shouldRequestHostClose } from '../lib/embedding';
import { useDiffSearch } from './use-diff-search';
import { useKeyboard } from './use-keyboard';

interface DiffControls {
  diff: ParsedDiff;
  diffViewRef: RefObject<DiffViewHandle | null>;
  autoCollapse: boolean;
  commentsLoading?: boolean;
  filesWithComments?: ReadonlyMap<string, number>;
  setViewMode: (mode: ViewMode) => void;
  initialViewed?: () => Set<string>;
  persistViewed?: (path: string, viewed: boolean) => void;
}

function updatePaths(previous: Set<string>, paths: string[], add: boolean) {
  const next = new Set(previous);
  for (const path of paths) {
    if (add) next.add(path);
    else next.delete(path);
  }
  return next;
}

export function useDiffControls({
  diff, diffViewRef, autoCollapse, filesWithComments, commentsLoading, setViewMode, initialViewed, persistViewed,
}: DiffControls) {
  const mainRef = useRef<HTMLElement>(null);
  const [selectedFile, setActiveFile] = useState<string | null>(null);
  const { files } = diff;
  const activeIndex = selectedFile ? Math.max(0, files.findIndex(file => getFilePath(file) === selectedFile)) : 0;
  const activeFile = files.length ? getFilePath(files[activeIndex]) : null;
  const [showHelp, setShowHelp] = useState(false);
  const [reviewedFiles, setReviewedFiles] = useState(initialViewed ?? (() => new Set<string>()));
  const [collapsedFiles, setCollapsedFiles] = useState(() => {
    const paths = autoCollapse ? getAutoCollapsedPaths(files) : new Set<string>();
    for (const path of filesWithComments?.keys() ?? []) paths.delete(path);
    return paths;
  });
  const manuallyToggledRef = useRef(new Set<string>());
  const previous = useRef({ files, autoCollapse });

  // Only the initial comment load can open auto-collapsed files. Keep manual
  // choices per file so restoring one file doesn't suppress drafts in another.
  const toggledWhileLoading = useRef(commentsLoading ? new Set<string>() : null);
  useEffect(() => {
    const toggled = toggledWhileLoading.current;
    if (commentsLoading || !toggled) return;
    toggledWhileLoading.current = null;
    const toOpen = [...filesWithComments?.keys() ?? []].filter(path => !toggled.has(path) && !reviewedFiles.has(path));
    if (toOpen.length) setCollapsedFiles(prev => updatePaths(prev, toOpen, false));
  }, [commentsLoading, filesWithComments, reviewedFiles]);

  useEffect(() => {
    if (previous.current.files === files && previous.current.autoCollapse === autoCollapse) return;
    const autoCollapseChanged = autoCollapse !== previous.current.autoCollapse;
    const known = new Set(previous.current.files.map(getFilePath));
    previous.current = { files, autoCollapse };

    // A reloaded diff (refresh, whitespace toggle) keeps the collapse state of
    // files the user has already seen; only files new to this page get the
    // default. Toggling auto-collapse re-applies it to generated files the user
    // hasn't touched or marked viewed.
    const autoCollapsible = getAutoCollapsedPaths(files);
    setCollapsedFiles((prev) => {
      const next = new Set<string>();
      for (const file of files) {
        const path = getFilePath(file);
        const reapply = autoCollapseChanged && autoCollapsible.has(path)
          && !manuallyToggledRef.current.has(path) && !reviewedFiles.has(path);
        if (known.has(path) && !reapply) {
          if (prev.has(path)) {
            next.add(path);
          }
        } else if (autoCollapse && autoCollapsible.has(path) && !filesWithComments?.has(path) && !manuallyToggledRef.current.has(path)) {
          next.add(path);
        }
      }
      return next;
    });
  }, [files, autoCollapse, filesWithComments, reviewedFiles]);

  const restoreOpenFile = useCallback((path: string) => {
    manuallyToggledRef.current.add(path);
    setCollapsedFiles((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
  }, []);

  const handleToggleCollapse = useCallback((path: string) => {
    toggledWhileLoading.current?.add(path);
    const toggled = manuallyToggledRef.current;
    if (toggled.has(path)) {
      toggled.delete(path);
    } else {
      toggled.add(path);
    }
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const handleReviewedChangeMany = useCallback((paths: string[], reviewed: boolean) => {
    if (!paths.length) return;
    setReviewedFiles(prev => updatePaths(prev, paths, reviewed));
    setCollapsedFiles(prev => updatePaths(prev, paths, reviewed));
    if (persistViewed) {
      for (const path of paths) persistViewed(path, reviewed);
    }
  }, [persistViewed]);

  const handleReviewedChange = useCallback((path: string, reviewed: boolean, reanchor = true) => {
    if (!reviewed || !reanchor) {
      handleReviewedChangeMany([path], reviewed);
      return;
    }
    // Collapsing a file removes its body height. The virtualizer compensates
    // by subtracting the whole removed height from the scroll offset — even
    // the part that was below the fold — which yanks the view upward (a big
    // jump for a large file). Capture the file's top before collapsing and
    // pin the scroll to it so the collapsed header stays put at the top.
    const container = mainRef.current;
    let pinTop: number | null = null;
    if (container) {
      const fileEl = container.ownerDocument.getElementById(`file-${encodeURIComponent(path)}`);
      if (fileEl) {
        const offsetFromTop = fileEl.getBoundingClientRect().top - container.getBoundingClientRect().top;
        // Only pin when the file extends above the viewport top — that's the
        // case where collapsing yanks the view upward. A file sitting fully
        // below the top collapses in place with no jump, so leave it alone.
        if (offsetFromTop <= 0) {
          pinTop = Math.max(0, container.scrollTop + offsetFromTop);
        }
      }
    }
    handleReviewedChangeMany([path], true);
    if (container && pinTop !== null) {
      const target = pinTop;
      // The over-compensation is always upward (below target), so only correct
      // upward drift — this leaves the user free to scroll down immediately.
      const pin = () => { if (container.scrollTop < target) container.scrollTop = target; };
      // The virtualizer compensates for the collapsed height by scrolling up.
      // Snap back on that scroll event (fired before paint) to avoid a visible
      // flash, and re-assert over the next frames as a safety net.
      const onScroll = () => pin();
      container.addEventListener('scroll', onScroll);
      pin();
      requestAnimationFrame(() => { pin(); requestAnimationFrame(pin); });
      setTimeout(() => {
        pin();
        container.removeEventListener('scroll', onScroll);
      }, 200);
    }
  }, [handleReviewedChangeMany]);

  const handleSidebarFileClick = useCallback((path: string) => {
    setActiveFile(path);
    diffViewRef.current?.scrollToFile(path, { highlight: true });
  }, [diffViewRef]);

  function navigateFile(direction: number) {
    if (!files.length) return;
    const next = Math.max(0, Math.min(files.length - 1, activeIndex + direction));
    handleSidebarFileClick(getFilePath(files[next]));
  }

  const navigateHunk = useCallback((direction: number) => {
    const hunks = getHunkHeaders(mainRef.current);
    if (!hunks.length) return;
    const top = mainRef.current?.getBoundingClientRect().top ?? 0;
    let target = direction > 0 ? hunks[0] : hunks[hunks.length - 1];

    for (let i = 0; i < hunks.length; i++) {
      const rect = hunks[i].getBoundingClientRect();
      if (direction > 0 && rect.top > top + 55) {
        target = hunks[i];
        break;
      }
      if (direction < 0 && rect.top < top - 10) {
        target = hunks[i];
      }
    }

    scrollToElement(target);
  }, []);

  const search = useDiffSearch(diff, diffViewRef, setCollapsedFiles);
  useKeyboard({
    onNextFile: () => navigateFile(1),
    onPrevFile: () => navigateFile(-1),
    onNextHunk: () => navigateHunk(1),
    onPrevHunk: () => navigateHunk(-1),
    onToggleCollapse: () => {
      if (activeFile) handleToggleCollapse(activeFile);
    },
    onCollapseAll: () => {
      toggledWhileLoading.current = null;
      const allPaths = files.map(getFilePath);
      const anyExpanded = allPaths.some((p) => !collapsedFiles.has(p));
      manuallyToggledRef.current = new Set();
      setCollapsedFiles(new Set(anyExpanded ? allPaths : []));
    },
    onToggleReviewed: () => {
      const path = activeFile;
      if (!path) {
        return;
      }
      const wasReviewed = reviewedFiles.has(path);
      handleReviewedChange(path, !wasReviewed, false);
      if (!wasReviewed) {
        navigateFile(1);
      }
    },
    onUnifiedView: () => setViewMode('unified'),
    onSplitView: () => setViewMode('split'),
    onShowHelp: () => setShowHelp(true),
    onFocusSearch: () => {
      document.querySelector<HTMLInputElement>('input[placeholder="Filter files..."]')?.focus();
    },
    onFindInDiff: search.focusDiffSearch,
    onEscape: (event) => {
      if (showHelp) {
        setShowHelp(false);
        return;
      }
      if (window.parent !== window && shouldRequestHostClose(event.defaultPrevented, !!document.querySelector('dialog[open]'))) {
        diffViewRef.current?.freezeScroll();
        diffViewRef.current?.savePendingPosition();
        requestHostClose();
      }
    },
  });

  return {
    sidebarProps: {
      activeFile, reviewedFiles, onFileClick: handleSidebarFileClick, onReviewedChangeMany: handleReviewedChangeMany,
    },
    viewProps: {
      handle: diffViewRef, activeFile,
      scrollRef: (node: HTMLElement | null) => { mainRef.current = node; },
      collapsedFiles, onToggleCollapse: handleToggleCollapse, onRestoreOpenFile: restoreOpenFile,
      reviewedFiles, onReviewedChange: handleReviewedChange, onActiveFileChange: setActiveFile,
      searchMatches: search.searchMatches, currentSearchMatchId: search.currentMatchId,
      searchActive: !!search.debouncedSearchQuery, searchExpandFile: search.searchExpandFile,
    },
    search, showHelp, setShowHelp, mainRef, setCollapsedFiles, manuallyToggledRef, setReviewedFiles,
  };
}
