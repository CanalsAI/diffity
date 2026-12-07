import { useRef, useState, useCallback, useImperativeHandle, useLayoutEffect, useEffect, useEffectEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ReviewDiff } from '../../lib/api';
import { FileBlock, LARGE_DIFF_LINE_THRESHOLD } from './file-block';
import { useSearchHighlight } from '../../hooks/use-search-highlight';
import { type ViewMode, getFilePath } from '../../lib/diff-utils';
import { readPosition, savePosition, type ReviewPosition } from '../../lib/review-position';
import type { SearchMatch } from '../../lib/diff-search';
import type { CommentThread, LineSelection } from '../comments/types';
import type { CommentActions } from '../../hooks/use-comment-actions';

function flashThreadElement(element: Element) {
  element.dispatchEvent(new CustomEvent('diffity:focus-thread', { bubbles: false }));
  element.classList.remove('flash-thread');
  void (element as HTMLElement).offsetWidth;
  element.classList.add('flash-thread');
}

export interface DiffViewHandle {
  scrollToFile: (path: string, options?: { highlight?: boolean }) => void;
  scrollToThread: (threadId: string, filePath: string) => void;
  scrollToLine: (fileIndex: number, lineKey: string) => void;
  savePendingPosition: () => void;
  saveCurrentPosition: () => string | null;
  freezeScroll: () => void;
}

const VIRTUALIZER_OVERSCAN = 3;
const FILE_HEADER_HEIGHT = 56;
const EMPTY_CONTENT_HEIGHT = 100;
const LINE_HEIGHT = 24;
const HUNK_HEADER_HEIGHT = 32;
const FILE_BLOCK_PADDING = 16;

function fileSelector(path: string) {
  return `#file-${CSS.escape(encodeURIComponent(path))}`;
}

type RestoreScroll = (element: Element, lastFrame: boolean) => void;

function fileLayout(mode: ViewMode, rect: DOMRect) {
  return `${mode}:${rect.width}:${rect.height}`;
}

interface DiffViewProps {
  diff: ReviewDiff;
  viewMode: ViewMode;
  theme: 'light' | 'dark';
  collapsedFiles: Set<string>;
  onToggleCollapse: (path: string) => void;
  onRestoreOpenFile: (path: string) => void;
  positionKey?: string;
  reviewedFiles: Set<string>;
  onReviewedChange: (path: string, reviewed: boolean) => void;
  onActiveFileChange?: (path: string) => void;
  scrollRef?: React.RefCallback<HTMLElement>;
  handle?: React.Ref<DiffViewHandle>;
  baseRef?: string;
  canRevert?: boolean;
  onRevert?: () => void;
  threads: CommentThread[];
  commentsEnabled: boolean;
  commentActions: CommentActions;
  onAddThread: CommentActions['addThread'];
  pendingSelection: LineSelection | null;
  onPendingSelectionChange: (selection: LineSelection | null) => void;
  searchMatches: SearchMatch[];
  currentSearchMatchId: string | null;
  searchActive: boolean;
  searchExpandFile: string | null;
}

function estimateFileHeight(file: { hunks: { lines: { length: number } }[]; isBinary: boolean }, collapsed: boolean): number {
  if (collapsed) {
    return FILE_HEADER_HEIGHT;
  }
  if (file.isBinary || file.hunks.length === 0) {
    return EMPTY_CONTENT_HEIGHT;
  }
  let lineCount = 0;
  for (const hunk of file.hunks) {
    lineCount += hunk.lines.length;
  }
  if (lineCount >= LARGE_DIFF_LINE_THRESHOLD) {
    return EMPTY_CONTENT_HEIGHT;
  }
  return FILE_HEADER_HEIGHT + lineCount * LINE_HEIGHT + file.hunks.length * HUNK_HEADER_HEIGHT + FILE_BLOCK_PADDING;
}

export function DiffView(props: DiffViewProps) {
  const {
    diff, viewMode, theme, collapsedFiles, onToggleCollapse, onRestoreOpenFile, positionKey,
    reviewedFiles, onReviewedChange, onActiveFileChange, scrollRef,
    handle, baseRef, canRevert, onRevert,
    threads, commentsEnabled, commentActions, onAddThread,
    pendingSelection, onPendingSelectionChange,
    searchMatches, currentSearchMatchId, searchActive, searchExpandFile,
  } = props;
  const scrollElementRef = useRef<HTMLElement>(null);
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [expandedLargeDiffs, setExpandedLargeDiffs] = useState<Set<string>>(new Set());

  const handleExpandLargeDiff = useCallback((path: string) => {
    setExpandedLargeDiffs((prev) => new Set(prev).add(path));
  }, []);

  useSearchHighlight({
    scrollElement: scrollEl,
    matches: searchMatches,
    currentId: currentSearchMatchId,
    active: searchActive,
  });

  const virtualizer = useVirtualizer({
    count: diff.files.length,
    getScrollElement: () => scrollElementRef.current,
    estimateSize: (index) => estimateFileHeight(diff.files[index], collapsedFiles.has(getFilePath(diff.files[index]))),
    overscan: VIRTUALIZER_OVERSCAN,
  });

  const scrollTargetRef = useRef<string | null>(null);
  const restoringPosition = useRef(false);
  const lastRestoredPositionKey = useRef<string | undefined>(undefined);
  const positionRevision = useRef(0);
  const pendingPositionKey = useRef<string | undefined>(undefined);
  const [highlightedFile, setHighlightedFile] = useState<string | null>(null);

  const stopSettlingScroll = useRef<(() => void) | null>(null);

  useEffect(() => () => stopSettlingScroll.current?.(), []);

  const settleScrollToElement = useCallback((
    selector: string,
    align: ScrollLogicalPosition | RestoreScroll,
    onFound?: (el: Element) => void,
    onStop?: (interruptedByInput: boolean) => void,
  ) => {
    stopSettlingScroll.current?.();
    const scrollEl = scrollElementRef.current;
    const input = new AbortController();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let observer: MutationObserver | undefined;
    let frame = 0;
    const stop = (event?: Event) => {
      if (input.signal.aborted) return;
      input.abort();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      for (const timer of timers) clearTimeout(timer);
      if (stopSettlingScroll.current === stop) stopSettlingScroll.current = null;
      onStop?.(event !== undefined);
    };
    stopSettlingScroll.current = stop;
    for (const event of ['wheel', 'pointerdown', 'keydown']) {
      window.addEventListener(event, stop, { capture: true, passive: true, signal: input.signal });
    }

    const doScroll = () => {
      if (frame) return true;
      const element = document.querySelector(selector);
      if (!element) {
        return false;
      }
      if (typeof align === 'function') {
        const deadline = performance.now() + 500;
        const restore = (now: number) => {
          const current = element.isConnected ? element : document.querySelector(selector);
          const lastFrame = now >= deadline;
          if (current) align(current, lastFrame);
          if (lastFrame) stop();
          else frame = requestAnimationFrame(restore);
        };
        frame = requestAnimationFrame(restore);
        return true;
      }
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (element.isConnected) {
          element.scrollIntoView({ behavior: 'instant', block: align });
          onFound?.(element);
        }
        if (timers.length === 0) stop();
      });
      return true;
    };

    if (doScroll()) return stop;

    if (scrollEl) {
      observer = new MutationObserver(() => {
        if (doScroll()) observer?.disconnect();
      });
      observer.observe(scrollEl, { childList: true, subtree: true });
    }

    for (const delay of [50, 150, 300, 500]) {
      timers.push(setTimeout(() => {
        if (doScroll()) observer?.disconnect();
      }, delay));
    }
    timers.push(setTimeout(stop, 2000));
    return stop;
  }, []);

  const getTopVisibleFile = useCallback((): string | null => {
    const visibleItems = virtualizer.getVirtualItems();
    if (visibleItems.length === 0) {
      return null;
    }

    const scrollEl = scrollElementRef.current;
    if (!scrollEl) {
      return null;
    }

    const scrollTop = scrollEl.scrollTop;
    for (const item of visibleItems) {
      if (item.end > scrollTop) {
        return getFilePath(diff.files[item.index]);
      }
    }

    return getFilePath(diff.files[visibleItems[0].index]);
  }, [virtualizer, diff.files]);

  const scrollToFile = useCallback((path: string, { highlight, waitForExpansion, restore, onStop }: {
    highlight?: boolean;
    waitForExpansion?: boolean;
    restore?: RestoreScroll;
    onStop?: (interruptedByInput: boolean) => void;
  } = {}) => {
    const index = diff.files.findIndex(file => getFilePath(file) === path);
    if (index < 0) return;
    scrollTargetRef.current = path;
    if (highlight) setHighlightedFile(path);
    virtualizer.scrollToIndex(index, { align: 'start' });
    const selector = fileSelector(path) + (waitForExpansion ? '[data-large-diff-expanded]' : '');
    return settleScrollToElement(selector, restore ?? 'start', undefined, onStop);
  }, [diff.files, virtualizer, settleScrollToElement]);

  const restorePosition = useEffectEvent(({ path, exact }: ReviewPosition, reveal: () => void) => {
    restoringPosition.current = true;
    const unchanged = exact && exact.revision === diff.revision ? exact : undefined;
    const expand = unchanged?.largeDiffExpanded === true;
    if (expand) {
      onRestoreOpenFile(path);
      handleExpandLargeDiff(path);
    }
    let finishFrame = 0;
    let positioned = false;
    let restoredOffset: number | undefined;
    const stop = scrollToFile(path, {
      waitForExpansion: expand,
      restore: (element, lastFrame) => {
        const main = scrollElementRef.current;
        if (!main) return;
        const rect = element.getBoundingClientRect();
        const sameWidthAndMode = unchanged?.layout.startsWith(`${viewMode}:${rect.width}:`);
        if (unchanged && unchanged.layout === fileLayout(viewMode, rect) && unchanged.offset < rect.height) {
          restoredOffset = unchanged.offset;
        }
        // Keep an offset that already matched if later measurements only change the file height.
        if (restoredOffset !== undefined && (!sameWidthAndMode || restoredOffset >= rect.height)) return;
        if (sameWidthAndMode && restoredOffset === undefined && !lastFrame) {
          positioned = false;
          return;
        }
        const top = main.scrollTop + rect.top - main.getBoundingClientRect().top + (restoredOffset ?? 0);
        const destination = Math.max(0, Math.min(top, main.scrollHeight - main.clientHeight));
        const inPosition = Math.abs(main.scrollTop - destination) < 1;
        if (!inPosition) main.scrollTo({ top: destination, behavior: 'instant' });
        if ((positioned && inPosition) || lastFrame) reveal();
        positioned = true;
      },
      onStop: interruptedByInput => {
        reveal();
        if (interruptedByInput) restoringPosition.current = false;
        else finishFrame = requestAnimationFrame(() => { restoringPosition.current = false; });
      },
    });
    if (stop) onActiveFileChange?.(path);
    else {
      restoringPosition.current = false;
      reveal();
    }
    return () => {
      stop?.();
      cancelAnimationFrame(finishFrame);
      restoringPosition.current = false;
    };
  });

  useLayoutEffect(() => {
    pendingPositionKey.current = undefined;
    const main = scrollElementRef.current;
    if (!main || !positionKey || lastRestoredPositionKey.current === positionKey) return;
    const revision = positionRevision.current;
    main.style.visibility = 'hidden';
    const reveal = () => {
      main.style.visibility = '';
      lastRestoredPositionKey.current = positionKey;
    };
    let cancelRestore: (() => void) | undefined;
    // An older host may never answer the position request.
    const timeout = setTimeout(() => {
      cancelRead?.();
      reveal();
    }, 250);
    const cancelRead = readPosition(positionKey, position => {
      clearTimeout(timeout);
      if (position && revision === positionRevision.current) cancelRestore = restorePosition(position, reveal);
      else reveal();
    });
    return () => {
      clearTimeout(timeout);
      cancelRead?.();
      cancelRestore?.();
      main.style.visibility = '';
    };
  }, [positionKey]);

  const saveCurrentPosition = useCallback(() => {
    if (!positionKey || restoringPosition.current) return null;
    const main = scrollElementRef.current;
    const viewport = main?.getBoundingClientRect();
    let rect: DOMRect | undefined;
    let path: string | null = null;
    if (main && viewport) {
      for (const file of main.querySelectorAll('[data-index] > [id^="file-"]')) {
        const bounds = file.getBoundingClientRect();
        if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) continue;
        path = decodeURIComponent(file.id.slice('file-'.length));
        rect = bounds;
        break;
      }
    }
    path ??= getTopVisibleFile();
    if (!path) return null;
    pendingPositionKey.current = undefined;
    positionRevision.current++;
    const position: ReviewPosition = { path };
    if (viewport && rect && diff.revision) {
      const offset = Math.max(0, viewport.top - rect.top);
      if (offset < rect.height) {
        position.exact = {
          revision: diff.revision,
          offset,
          layout: fileLayout(viewMode, rect),
          largeDiffExpanded: (expandedLargeDiffs.has(path) && !collapsedFiles.has(path)) || undefined,
        };
      }
    }
    savePosition(positionKey, position);
    return path;
  }, [positionKey, getTopVisibleFile, diff.revision, viewMode, expandedLargeDiffs, collapsedFiles]);

  const savePendingPosition = useCallback(() => {
    if (positionKey && pendingPositionKey.current === positionKey) saveCurrentPosition();
  }, [positionKey, saveCurrentPosition]);

  useImperativeHandle(handle, () => ({
    saveCurrentPosition,
    freezeScroll: () => {
      const main = scrollElementRef.current;
      if (main) main.scrollTo({ top: main.scrollTop, left: main.scrollLeft, behavior: 'instant' });
    },
    savePendingPosition,
    scrollToFile,
    scrollToThread: (threadId: string, filePath: string) => {
      const selector = `[data-thread-id="${CSS.escape(threadId)}"]`;
      if (!scrollElementRef.current?.querySelector(selector)) {
        const index = diff.files.findIndex((f) => getFilePath(f) === filePath);
        if (index < 0) return;
        scrollTargetRef.current = filePath;
        virtualizer.scrollToIndex(index, { align: 'start' });
      }
      const stop = settleScrollToElement(selector, 'center', element => {
        stop();
        flashThreadElement(element);
      });
    },
    scrollToLine: (fileIndex: number, lineKey: string) => {
      if (fileIndex < 0 || fileIndex >= diff.files.length) {
        return;
      }
      const path = getFilePath(diff.files[fileIndex]);
      scrollTargetRef.current = path;
      virtualizer.scrollToIndex(fileIndex, { align: 'center' });
      settleScrollToElement(
        `${fileSelector(path)} [data-line-key="${lineKey}"]`,
        'center',
      );
    },
  }), [diff.files, virtualizer, settleScrollToElement, saveCurrentPosition, savePendingPosition, scrollToFile]);

  const handleScroll = useCallback(() => {
    if (!restoringPosition.current) pendingPositionKey.current = positionKey;
    if (!onActiveFileChange) {
      return;
    }

    const topFile = getTopVisibleFile();
    if (!topFile) {
      return;
    }

    if (scrollTargetRef.current) {
      if (topFile === scrollTargetRef.current) {
        scrollTargetRef.current = null;
      }
      return;
    }

    onActiveFileChange(topFile);
  }, [getTopVisibleFile, onActiveFileChange, positionKey]);

  const items = virtualizer.getVirtualItems();
  const [paddingTop, paddingBottom] = items.length > 0
    ? [
        items[0].start,
        virtualizer.getTotalSize() - items[items.length - 1].end,
      ]
    : [0, 0];

  return (
    <main
      ref={(node) => {
        scrollElementRef.current = node;
        setScrollEl(node);
        if (scrollRef) {
          scrollRef(node);
        }
      }}
      onScroll={handleScroll}
      onScrollEnd={savePendingPosition}
      className="flex-1 overflow-y-auto pb-12"
    >
      <div className="py-2" style={{ paddingTop, paddingBottom }}>
        {items.map((virtualItem) => {
          const file = diff.files[virtualItem.index];
          const filePath = getFilePath(file);
          return (
            <div
              key={filePath + '-' + virtualItem.index}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
            >
              <FileBlock
                highlighted={highlightedFile === filePath}
                onHighlightEnd={() => {
                  if (highlightedFile === filePath) {
                    setHighlightedFile(null);
                  }
                }}
                file={file}
                viewMode={viewMode}
                collapsed={collapsedFiles.has(filePath)}
                onToggleCollapse={onToggleCollapse}
                reviewed={reviewedFiles.has(filePath)}
                onReviewedChange={onReviewedChange}
                theme={theme}
                baseRef={baseRef}
                canRevert={canRevert}
                onRevert={onRevert}
                threads={threads}
                commentsEnabled={commentsEnabled}
                commentActions={commentActions}
                onAddThread={onAddThread}
                pendingSelection={pendingSelection}
                onPendingSelectionChange={onPendingSelectionChange}
                forceRenderLargeDiff={searchExpandFile === filePath}
                largeDiffExpanded={expandedLargeDiffs.has(filePath)}
                onExpandLargeDiff={handleExpandLargeDiff}
              />
            </div>
          );
        })}
      </div>
    </main>
  );
}
