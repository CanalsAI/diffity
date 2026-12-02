import { useRef, useState, useCallback, useImperativeHandle, useEffect, useEffectEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ParsedDiff } from '@diffity/parser';
import { FileBlock, LARGE_DIFF_LINE_THRESHOLD } from './file-block';
import { useSearchHighlight } from '../../hooks/use-search-highlight';
import { type ViewMode, getFilePath, getTotalLineCount } from '../../lib/diff-utils';
import { captureLine, findSavedLine, readPosition, savePosition, type ReviewPosition } from '../../lib/review-position';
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
  scrollToFile: (path: string) => void;
  scrollToThread: (threadId: string, filePath: string) => void;
  scrollToLine: (fileIndex: number, lineKey: string) => void;
  savePendingPosition: () => void;
  capturePosition: () => ReviewPosition | null;
  freezeScroll: () => void;
}

const VIRTUALIZER_OVERSCAN = 3;
const FILE_HEADER_HEIGHT = 56;
const EMPTY_CONTENT_HEIGHT = 100;
const LINE_HEIGHT = 24;
const HUNK_HEADER_HEIGHT = 32;
const FILE_BLOCK_PADDING = 16;

interface DiffViewProps {
  diff: ParsedDiff;
  viewMode: ViewMode;
  theme: 'light' | 'dark';
  collapsedFiles: Set<string>;
  onToggleCollapse: (path: string) => void;
  positionKey?: string;
  onRestoreFile: (path: string) => void;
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
    diff, viewMode, theme, collapsedFiles, onToggleCollapse, positionKey, onRestoreFile,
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

  const [pendingThreadScroll, setPendingThreadScroll] = useState<string | null>(null);
  const stopSettlingScroll = useRef<(() => void) | null>(null);

  useEffect(() => () => stopSettlingScroll.current?.(), []);

  const settleScrollToElement = useCallback((selector: string, align: ScrollLogicalPosition, onFound?: (el: Element) => void) => {
    stopSettlingScroll.current?.();
    const scrollEl = scrollElementRef.current;
    const input = new AbortController();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let observer: MutationObserver | undefined;
    let frame = 0;
    const stop = () => {
      input.abort();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      for (const timer of timers) clearTimeout(timer);
      if (stopSettlingScroll.current === stop) stopSettlingScroll.current = null;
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

  const restorePosition = useEffectEvent((saved: ReviewPosition) => {
    const index = diff.files.findIndex((file) => getFilePath(file) === saved.path);
    if (index < 0) return;
    const file = diff.files[index];
    const lineKey = saved.line !== null && getTotalLineCount(file) < LARGE_DIFF_LINE_THRESHOLD
      ? findSavedLine(file, saved.line) : null;
    const fileSelector = `#file-${CSS.escape(encodeURIComponent(saved.path))}`;
    const selector = lineKey ? `${fileSelector} [data-line-key="${CSS.escape(lineKey)}"]` : fileSelector;
    const align = lineKey ? 'center' : 'start';
    restoringPosition.current = true;
    let cancelScroll: (() => void) | undefined;
    let retryInput: AbortController | undefined;
    let finishFrame = 0;
    const finishRestore = () => {
      restoringPosition.current = true;
      cancelAnimationFrame(finishFrame);
      finishFrame = requestAnimationFrame(() => { restoringPosition.current = false; });
    };
    const stopRetrying = () => {
      retryInput?.abort();
      cancelScroll?.();
      cancelAnimationFrame(finishFrame);
      restoringPosition.current = false;
    };
    const frame = requestAnimationFrame(() => {
      if (lineKey) onRestoreFile(saved.path);
      const target = scrollElementRef.current?.querySelector(selector);
      if (target) {
        target.scrollIntoView({ behavior: 'instant', block: align });
        finishRestore();
        return;
      }
      virtualizer.scrollToIndex(index, { align: 'start' });
      cancelScroll = settleScrollToElement(selector, align, finishRestore);
      retryInput = new AbortController();
      for (const event of ['wheel', 'pointerdown', 'keydown']) {
        window.addEventListener(event, stopRetrying, { capture: true, passive: true, signal: retryInput.signal });
      }
    });
    const timeout = setTimeout(stopRetrying, 2100);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      stopRetrying();
    };
  });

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

  const saveScrollPosition = useCallback(() => {
    const main = scrollElementRef.current;
    if (!main || !positionKey || restoringPosition.current) return;
    const { left, top, height } = main.getBoundingClientRect();
    const hit = document.elementFromPoint(left + 24, top + height / 2);
    if (!hit || !main.contains(hit)) return;
    const block = hit.closest('[data-index]');
    const center = main.scrollTop + height / 2;
    const index = block ? Number(block.getAttribute('data-index'))
      : virtualizer.getVirtualItems().find((item) => item.end > center)?.index;
    const file = index === undefined ? undefined : diff.files[index];
    if (!file) return;
    const lineKey = (hit.closest('[data-line-key]') ?? hit.closest('tr')?.querySelector('[data-line-key]'))
      ?.getAttribute('data-line-key') ?? null;
    const line = lineKey && getTotalLineCount(file) < LARGE_DIFF_LINE_THRESHOLD ? captureLine(file, lineKey) : null;
    pendingPositionKey.current = undefined;
    positionRevision.current++;
    savePosition(positionKey, { path: getFilePath(file), line });
  }, [positionKey, diff.files, virtualizer]);

  const capturePosition = useCallback((): ReviewPosition | null => {
    const main = scrollElementRef.current;
    if (!main) return null;
    const { top, height } = main.getBoundingClientRect();
    const center = top + height / 2;
    const containsCenter = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return rect.top <= center && center < rect.bottom;
    };
    const block = Array.from(main.querySelectorAll('[data-index]')).find(containsCenter);
    if (!block) return null;
    const file = diff.files[Number(block.getAttribute('data-index'))];
    if (!file) return null;
    const row = getTotalLineCount(file) < LARGE_DIFF_LINE_THRESHOLD
      ? Array.from(block.querySelectorAll('tr')).find(containsCenter) : null;
    const key = row?.querySelector('[data-line-key]')?.getAttribute('data-line-key');
    return { path: getFilePath(file), line: key ? captureLine(file, key) : null };
  }, [diff.files]);

  useImperativeHandle(handle, () => ({
    capturePosition,
    freezeScroll: () => {
      const main = scrollElementRef.current;
      if (main) main.scrollTo({ top: main.scrollTop, left: main.scrollLeft, behavior: 'instant' });
    },
    savePendingPosition: () => {
      if (positionKey && pendingPositionKey.current === positionKey) saveScrollPosition();
    },
    scrollToFile: (path: string) => {
      const index = diff.files.findIndex((f) => getFilePath(f) === path);
      if (index >= 0) {
        scrollTargetRef.current = path;
        setHighlightedFile(path);
        virtualizer.scrollToIndex(index, { align: 'start' });
        settleScrollToElement(`#file-${CSS.escape(encodeURIComponent(path))}`, 'start');
      }
    },
    scrollToThread: (threadId: string, filePath: string) => {
      stopSettlingScroll.current?.();
      const element = document.querySelector(`[data-thread-id="${threadId}"]`);
      if (element) {
        requestAnimationFrame(() => {
          element.scrollIntoView({ behavior: 'instant', block: 'center' });
          flashThreadElement(element);
        });
        return;
      }

      const index = diff.files.findIndex((f) => getFilePath(f) === filePath);
      if (index >= 0) {
        scrollTargetRef.current = filePath;
        virtualizer.scrollToIndex(index, { align: 'start' });
        setPendingThreadScroll(threadId);
      }
    },
    scrollToLine: (fileIndex: number, lineKey: string) => {
      if (fileIndex < 0 || fileIndex >= diff.files.length) {
        return;
      }
      const path = getFilePath(diff.files[fileIndex]);
      scrollTargetRef.current = path;
      virtualizer.scrollToIndex(fileIndex, { align: 'center' });
      settleScrollToElement(
        `#file-${CSS.escape(encodeURIComponent(path))} [data-line-key="${lineKey}"]`,
        'center',
      );
    },
  }), [capturePosition, diff.files, virtualizer, settleScrollToElement, positionKey, saveScrollPosition]);

  useEffect(() => {
    if (!pendingThreadScroll) {
      return;
    }

    const threadId = pendingThreadScroll;

    return settleScrollToElement(
      `[data-thread-id="${threadId}"]`,
      'center',
      (element) => {
        setPendingThreadScroll(null);
        flashThreadElement(element);
      },
    );
  }, [pendingThreadScroll, settleScrollToElement]);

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
      onScrollEnd={saveScrollPosition}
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
