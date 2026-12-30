import { useRef, useState, useCallback, useImperativeHandle, useEffect, useEffectEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ReviewDiff } from '../../lib/api';
import { type FileFrameProps, LARGE_DIFF_LINE_THRESHOLD } from './file-block';
import { useSearchHighlight } from '../../hooks/use-search-highlight';
import { type ViewMode, getFilePath } from '../../lib/diff-utils';
import { readPosition, savePosition, type ReviewPosition } from '../../lib/review-position';
import type { SearchMatch } from '../../lib/diff-search';

function flashThreadElement(element: Element) {
  element.dispatchEvent(new CustomEvent('diffity:focus-thread', { bubbles: false }));
  element.classList.remove('flash-thread');
  void (element as HTMLElement).offsetWidth;
  element.classList.add('flash-thread');
}

export interface DiffViewHandle {
  scrollToFile: (path: string, options?: { highlight?: boolean }) => void;
  scrollToThread: (threadId: string | null, filePath: string) => void;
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
  activeFile: string | null;
  onActiveFileChange: (path: string) => void;
  scrollRef?: React.RefCallback<HTMLElement>;
  handle?: React.Ref<DiffViewHandle>;
  renderFile: (props: FileFrameProps) => React.ReactNode;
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

export function DiffView({
  diff, viewMode, theme, collapsedFiles, onToggleCollapse, onRestoreOpenFile, positionKey,
  reviewedFiles, onReviewedChange, activeFile, onActiveFileChange, scrollRef, handle, renderFile,
  searchMatches, currentSearchMatchId, searchActive, searchExpandFile,
}: DiffViewProps) {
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

  // A single virtual item can span many screens. Track the row being read so
  // a reply below it doesn't scroll the entire file by the height of the reply.
  const reading = useRef<{ element: Element; file: Element; offset: number } | null>(null);
  function rememberRow(main: HTMLElement) {
    const rect = main.getBoundingClientRect();
    const focused = document.activeElement;
    // Sticky file controls stay put even when the code underneath them moves.
    const bounds = focused && focused !== main && main.contains(focused) && !focused.closest('.sticky')
      ? focused.getBoundingClientRect() : null;
    const hit = bounds && bounds.bottom > rect.top && bounds.top < rect.bottom
      ? focused
      : document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    // Skip tables inside messages that may be replaced. Track an active
    // editor directly since it can move within the thread.
    const thread = hit?.closest('[data-thread-id]') ?? hit;
    const element = hit instanceof HTMLTextAreaElement ? hit : thread?.closest('tr') ?? thread;
    const file = element?.closest('[data-index]');
    reading.current = element && file ? {
      element, file, offset: element.getBoundingClientRect().top - file.getBoundingClientRect().top,
    } : null;
  }

  useEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _, view) => {
      const top = view.scrollOffset ?? 0;
      if (item.start >= top) return false;
      const anchor = reading.current;
      if (item.end <= top) return true;
      if (!anchor?.element.isConnected) return false;
      if (view.elementsCache.get(item.key) !== anchor.file) return true;
      const offset = anchor.element.getBoundingClientRect().top - anchor.file.getBoundingClientRect().top;
      if (view.scrollElement) view.scrollElement.scrollTop += offset - anchor.offset;
      anchor.offset = offset;
      return false;
    };
    return () => { virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined; };
  }, [virtualizer]);

  const restoringPosition = useRef(false);
  const lastRestoredPositionKey = useRef<string | undefined>(undefined);
  const positionRevision = useRef(0);
  const pendingPositionKey = useRef<string | undefined>(undefined);
  const [highlightedFile, setHighlightedFile] = useState<string | null>(null);

  const stopSettlingScroll = useRef<(() => void) | null>(null);

  useEffect(() => () => stopSettlingScroll.current?.(), []);

  const settleScrollToElement = useCallback((
    selector: string | (() => Element | null),
    align: ScrollLogicalPosition,
    onFound?: (el: Element) => void,
    onStop?: () => void,
  ) => {
    stopSettlingScroll.current?.();
    const scrollEl = scrollElementRef.current;
    const input = new AbortController();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let observer: MutationObserver | undefined;
    let frame = 0;
    const stop = (event?: Event) => {
      if (input.signal.aborted) return;
      // The first wheel scroll can arrive before the next animation frame.
      if (event?.type === 'wheel') restoringPosition.current = false;
      input.abort();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      for (const timer of timers) clearTimeout(timer);
      if (stopSettlingScroll.current === stop) stopSettlingScroll.current = null;
      onStop?.();
    };
    stopSettlingScroll.current = stop;
    for (const event of ['wheel', 'pointerdown', 'keydown']) {
      window.addEventListener(event, stop, { capture: true, passive: true, signal: input.signal });
    }

    const doScroll = () => {
      if (frame) return true;
      const element = typeof selector === 'string' ? document.querySelector(selector) : selector();
      if (!element) {
        return false;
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

  const scrollToFile = useCallback((path: string, { highlight, waitForExpansion, onFound, onStop }: {
    highlight?: boolean;
    waitForExpansion?: boolean;
    onFound?: (el: Element) => void;
    onStop?: () => void;
  } = {}) => {
    const index = diff.files.findIndex(file => getFilePath(file) === path);
    if (index < 0) return;
    if (highlight) setHighlightedFile(path);
    virtualizer.scrollToIndex(index, { align: 'start' });
    const selector = fileSelector(path) + (waitForExpansion ? '[data-large-diff-expanded]' : '');
    return settleScrollToElement(selector, 'start', onFound, onStop);
  }, [diff.files, virtualizer, settleScrollToElement]);

  const restorePosition = useEffectEvent(({ path, exact }: ReviewPosition) => {
    restoringPosition.current = true;
    const unchanged = exact && exact.revision === diff.revision ? exact : undefined;
    const expand = unchanged?.largeDiffExpanded === true;
    if (expand) {
      onRestoreOpenFile?.(path);
      handleExpandLargeDiff(path);
    }
    let finishFrame = 0;
    const stop = scrollToFile(path, {
      waitForExpansion: expand,
      onFound: unchanged ? (element) => {
        const main = scrollElementRef.current;
        const rect = element.getBoundingClientRect();
        if (main && unchanged.layout === fileLayout(viewMode, rect) && unchanged.offset < rect.height) {
          const top = main.scrollTop + rect.top - main.getBoundingClientRect().top + unchanged.offset;
          main.scrollTo({ top, behavior: 'instant' });
        }
      } : undefined,
      onStop: () => {
        finishFrame = requestAnimationFrame(() => { restoringPosition.current = false; });
      },
    });
    if (stop) onActiveFileChange(path);
    else restoringPosition.current = false;
    return () => {
      stop?.();
      cancelAnimationFrame(finishFrame);
      restoringPosition.current = false;
    };
  });

  // A layout change can invalidate the saved offset without firing a scroll.
  useEffect(() => {
    if (!restoringPosition.current && lastRestoredPositionKey.current === positionKey) {
      pendingPositionKey.current = positionKey;
    }
  }, [positionKey, viewMode, expandedLargeDiffs, collapsedFiles]);

  useEffect(() => {
    pendingPositionKey.current = undefined;
    if (!positionKey || lastRestoredPositionKey.current === positionKey) return;
    const revision = positionRevision.current;
    let cancelRestore: (() => void) | undefined;
    const cancelRead = readPosition(positionKey, (position) => {
      lastRestoredPositionKey.current = positionKey;
      if (position && revision === positionRevision.current) cancelRestore = restorePosition(position);
    });
    return () => {
      cancelRead?.();
      cancelRestore?.();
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
    scrollToThread: (threadId: string | null, filePath: string) => {
      const selector = threadId === null
        ? `${fileSelector(filePath)} [data-unresolved-thread]`
        : `[data-thread-id="${CSS.escape(threadId)}"]`;
      if (!scrollElementRef.current?.querySelector(selector)) {
        const index = diff.files.findIndex((f) => getFilePath(f) === filePath);
        if (index < 0) return;
        virtualizer.scrollToIndex(index, { align: 'start' });
      }
      let requestedExpansion = false;
      const findThread = () => {
        const thread = scrollElementRef.current?.querySelector(selector);
        if (!thread && threadId !== null && !requestedExpansion) {
          const disclosure = scrollElementRef.current?.querySelector<HTMLButtonElement>(
            `button[data-collapsed-threads~="${CSS.escape(threadId)}"]`,
          );
          if (disclosure) {
            requestedExpansion = true;
            disclosure.click();
          }
        }
        return thread ?? null;
      };
      const stop = settleScrollToElement(findThread, 'center', element => {
        stop();
        flashThreadElement(element);
      });
    },
    scrollToLine: (fileIndex: number, lineKey: string) => {
      if (fileIndex < 0 || fileIndex >= diff.files.length) {
        return;
      }
      const path = getFilePath(diff.files[fileIndex]);
      onActiveFileChange(path);
      virtualizer.scrollToIndex(fileIndex, { align: 'center' });
      settleScrollToElement(
        `${fileSelector(path)} [data-line-key="${lineKey}"]`,
        'center',
      );
    },
  }), [diff.files, virtualizer, settleScrollToElement, saveCurrentPosition, savePendingPosition, scrollToFile, onActiveFileChange]);

  const handleScroll = useCallback(() => {
    if (!restoringPosition.current) pendingPositionKey.current = positionKey;
    if (stopSettlingScroll.current) return;
    const topFile = getTopVisibleFile();
    const main = scrollElementRef.current;
    if (!main || !topFile || topFile === activeFile) return;

    // A short file near the end cannot scroll to the top. Keep it selected
    // when collapsing it makes the browser scroll back to the bottom.
    if (activeFile && main.scrollTop + main.clientHeight >= main.scrollHeight - 1) {
      const selected = main.querySelector(fileSelector(activeFile));
      if (selected && selected.getBoundingClientRect().top >= main.getBoundingClientRect().top) return;
    }
    onActiveFileChange(topFile);
  }, [getTopVisibleFile, activeFile, onActiveFileChange, positionKey]);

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
      onFocus={event => rememberRow(event.currentTarget)}
      onScrollEnd={event => {
        rememberRow(event.currentTarget);
        savePendingPosition();
      }}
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
              {renderFile({
                file, viewMode, theme,
                collapsed: collapsedFiles.has(filePath),
                onToggleCollapse,
                reviewed: reviewedFiles.has(filePath),
                onReviewedChange,
                forceRenderLargeDiff: searchExpandFile === filePath,
                highlighted: highlightedFile === filePath,
                onHighlightEnd: () => { if (highlightedFile === filePath) setHighlightedFile(null); },
                largeDiffExpanded: expandedLargeDiffs.has(filePath),
                onExpandLargeDiff: handleExpandLargeDiff,
              })}
            </div>
          );
        })}
      </div>
    </main>
  );
}
