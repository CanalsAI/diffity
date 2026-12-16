import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { DiffHunk } from '@diffity/parser';
import type { DiffFile, DiffLine as DiffLineType } from '@diffity/parser';
import type { GrammarState } from 'shiki/types';
import type { SyntaxToken } from '../../lib/syntax-token';
import { useHighlighter } from '../../hooks/use-highlighter';
import type { CommentSide, LineSelection } from '../comments/types';
import { type ViewMode, getFilePath, buildChangeGroupPatch, extractLinesFromDiff, extractLinesFromExpandedLines } from '../../lib/diff-utils';
import { revertHunk as apiRevertHunk } from '../../lib/api';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { computeGaps, createContextLines, getExpandRange, type ExpandableGap } from '../../lib/context-expansion';
import { fileContentOptions } from '../../queries/file';
import { buildFileSyntaxMap, oldLinesFromHunks } from '../../lib/file-syntax';
import type { CommentActions } from '../../hooks/use-comment-actions';
import type { CommentThread } from '../comments/types';
import { GENERAL_THREAD_FILE_PATH, DEFAULT_AUTHOR } from '../comments/types';
import { useLineSelection } from '../../hooks/use-line-selection';
import { useCopy } from '../../hooks/use-copy';
import { useCommentDraftState } from '../comments/comment-drafts';
import { CopyIcon } from '../icons/copy-icon';
import { CheckIcon } from '../icons/check-icon';
import { ChevronUpDownIcon } from '../icons/chevron-up-down-icon';
import { Spinner } from '../icons/spinner';
import { CommentIcon } from '../icons/comment-icon';
import { DiffStats } from './diff-stats';
import { Badge } from '../ui/badge';
import { IconButton } from '../ui/icon-button';
import { StatusBadge } from '../ui/status-badge';
import { HunkWithGap } from './hunk-with-gap';
import { OrphanedThreads } from '../comments/orphaned-threads';
import { ThreadBadge } from '../ui/thread-badge';
import { buildExpansionSyntaxMap, renderExpansionRows } from './render-expansion-rows';
import { ExpandRow } from './expand-row';
import { scrollToElement } from '../../lib/dom-utils';

export const LARGE_DIFF_LINE_THRESHOLD = 200;


function getTotalLineCount(file: DiffFile): number {
  let count = 0;
  for (const hunk of file.hunks) {
    count += hunk.lines.length;
  }
  return count;
}

export interface FileFrameProps {
  file: DiffFile;
  viewMode: ViewMode;
  collapsed: boolean;
  onToggleCollapse: (path: string) => void;
  reviewed: boolean;
  onReviewedChange: (path: string, reviewed: boolean) => void;
  theme: 'light' | 'dark';
  highlighted?: boolean;
  onHighlightEnd?: () => void;
  forceRenderLargeDiff?: boolean;
  largeDiffExpanded: boolean;
  onExpandLargeDiff: (path: string) => void;
}

interface FileBlockProps extends FileFrameProps {
  baseRef?: string;
  canRevert?: boolean;
  onRevert?: () => void;
  threads: CommentThread[];
  commentsEnabled: boolean;
  commentActions: CommentActions;
  onAddThread: CommentActions['addThread'];
  pendingSelection: LineSelection | null;
  onPendingSelectionChange: (selection: LineSelection | null) => void;
}

interface GapExpansion {
  fromTop: number;
  fromBottom: number;
  linesFromTop: DiffLineType[];
  linesFromBottom: DiffLineType[];
}

export function FileBlock(props: FileBlockProps) {
  const {
    file, viewMode, collapsed, onToggleCollapse, reviewed, onReviewedChange, theme, baseRef, canRevert, onRevert,
    threads: allThreads, commentsEnabled, commentActions, onAddThread: rawAddThread, pendingSelection, onPendingSelectionChange,
    highlighted, onHighlightEnd, forceRenderLargeDiff, largeDiffExpanded, onExpandLargeDiff,
  } = props;

  const totalLines = getTotalLineCount(file);
  const isLargeDiff = totalLines >= LARGE_DIFF_LINE_THRESHOLD;
  const filePath = getFilePath(file);

  const fileRef = useRef<HTMLDivElement>(null);
  const scrollOnExpand = useRef(false);
  const [expansions, setExpansions] = useCommentDraftState(`context:${filePath}`, new Map<string, GapExpansion>());
  const [loadingDirection, setLoadingDirection] = useState<'up' | 'down' | 'all' | null>(null);

  useEffect(() => {
    if (collapsed || !scrollOnExpand.current) return;
    const frame = requestAnimationFrame(() => {
      scrollOnExpand.current = false;
      if (fileRef.current) scrollToElement(fileRef.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [largeDiffExpanded, collapsed]);

  const handleToggleCollapse = () => {
    scrollOnExpand.current = collapsed;
    onToggleCollapse(filePath);
  };
  const showRename = file.status === 'renamed' && file.oldPath !== file.newPath;
  const isNewFile = file.status === 'added';

  const queryClient = useQueryClient();
  const fileContentPath = file.oldPath || filePath;
  const fileLineCount = file.oldFileLineCount ?? null;

  const { copied: pathCopied, copy: copyPath } = useCopy();

  const [confirmRevertChange, setConfirmRevertChange] = useState<{ hunk: DiffHunk; startIndex: number; endIndex: number } | null>(null);

  const handleRevertChange = useCallback(async (info: { hunk: DiffHunk; startIndex: number; endIndex: number }) => {
    setConfirmRevertChange(null);
    const patch = buildChangeGroupPatch(file, info.hunk, info.startIndex, info.endIndex);
    await apiRevertHunk(patch);
    onRevert?.();
  }, [file, onRevert]);


  const { addReply, resolveThread, unresolveThread, dismissThread, editComment, deleteComment, deleteThread } = commentActions;

  const allExpandedLines = useMemo(() => {
    const lines: DiffLineType[] = [];
    for (const [, expansion] of expansions) {
      lines.push(...expansion.linesFromTop, ...expansion.linesFromBottom);
    }
    return lines;
  }, [expansions]);

  const getOriginalCode = useCallback((side: CommentSide, startLine: number, endLine: number) => {
    const fromHunks = extractLinesFromDiff(file.hunks, side, startLine, endLine);
    if (fromHunks) {
      return fromHunks;
    }
    return extractLinesFromExpandedLines(allExpandedLines, side, startLine, endLine);
  }, [file.hunks, allExpandedLines]);

  const addThread = useCallback((fp: string, side: CommentSide, startLine: number, endLine: number, body: string, author: import('../comments/types').CommentAuthor) => {
    let anchorContent = extractLinesFromDiff(file.hunks, side, startLine, endLine);
    if (!anchorContent) {
      anchorContent = extractLinesFromExpandedLines(allExpandedLines, side, startLine, endLine);
    }
    rawAddThread(fp, side, startLine, endLine, body, author, anchorContent || undefined);
  }, [rawAddThread, file.hunks, allExpandedLines]);

  const allFileThreads = useMemo(() => {
    return allThreads.filter(t => t.filePath === filePath && t.filePath !== GENERAL_THREAD_FILE_PATH);
  }, [allThreads, filePath]);
  const isDiffHidden = isLargeDiff && !largeDiffExpanded && !forceRenderLargeDiff && allFileThreads.length === 0;

  const showCode = !collapsed && !isDiffHidden && !file.isBinary && file.hunks.length > 0;
  const { highlight, highlightSegment: highlightSegmentWithTheme, ready, embedsLanguages } = useHighlighter(showCode ? filePath : null);
  const highlightLine = useMemo(() => ready ? (code: string) => highlight(code, theme) : undefined, [ready, highlight, theme]);
  const highlightSegment = useMemo(
    () => ready ? (code: string, grammarState?: GrammarState) => highlightSegmentWithTheme(code, theme, grammarState) : undefined,
    [ready, highlightSegmentWithTheme, theme],
  );
  const tailLoaderRef = useRef<(() => Promise<Map<string, SyntaxToken[]>>) | null>(null);

  const { anchoredThreads: fileThreads, orphanedThreads } = useMemo(() => {
    const diffLineNumbers = new Set<string>();
    const addLines = (lines: DiffLineType[]) => {
      for (const line of lines) {
        if (line.oldLineNumber !== null) {
          diffLineNumbers.add(`old:${line.oldLineNumber}`);
        }
        if (line.newLineNumber !== null) {
          diffLineNumbers.add(`new:${line.newLineNumber}`);
        }
      }
    };
    for (const hunk of file.hunks) {
      addLines(hunk.lines);
    }
    addLines(allExpandedLines);

    const anchored: typeof allFileThreads = [];
    const orphaned: typeof allFileThreads = [];
    for (const thread of allFileThreads) {
      let isInDiff = false;
      for (let line = thread.startLine; line <= thread.endLine; line++) {
        if (diffLineNumbers.has(`${thread.side}:${line}`)) {
          isInDiff = true;
          break;
        }
      }

      if (isInDiff) {
        anchored.push(thread);
      } else {
        orphaned.push(thread);
      }
    }

    return { anchoredThreads: anchored, orphanedThreads: orphaned };
  }, [allFileThreads, file.hunks, allExpandedLines]);

  const handleSelectionComplete = useCallback((selection: LineSelection) => {
    if (!commentsEnabled) {
      return;
    }
    onPendingSelectionChange(selection);
  }, [onPendingSelectionChange, commentsEnabled]);

  const { isLineInSelection, handleLineMouseDown, handleLineMouseEnter } = useLineSelection({
    filePath,
    onSelectionComplete: handleSelectionComplete,
  });

  const handleCommentClickFn = useCallback((line: number, side: CommentSide) => {
    onPendingSelectionChange({
      filePath,
      side,
      startLine: line,
      endLine: line,
    });
  }, [filePath, onPendingSelectionChange]);

  const handleCommentClick = commentsEnabled ? handleCommentClickFn : undefined;

  const handleCancelPending = useCallback(() => {
    onPendingSelectionChange(null);
  }, [onPendingSelectionChange]);

  const isLineSelected = useCallback((line: number, side: CommentSide) => {
    if (isLineInSelection(line, side)) {
      return true;
    }
    if (pendingSelection && pendingSelection.filePath === filePath && pendingSelection.side === side) {
      return line >= pendingSelection.startLine && line <= pendingSelection.endLine;
    }
    for (const thread of fileThreads) {
      if (thread.side === side && line >= thread.startLine && line <= thread.endLine && thread.status === 'open') {
        return true;
      }
    }
    return false;
  }, [isLineInSelection, pendingSelection, filePath, fileThreads]);


  const [syntaxMap, setSyntaxMap] = useState<Map<string, SyntaxToken[]> | undefined>(undefined);

  useEffect(() => {
    tailLoaderRef.current = null;
    if (!highlightLine) {
      return;
    }

    const allLines: { content: string; type: string; num: number | null }[] = [];
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const num = line.type === 'delete' ? line.oldLineNumber : line.newLineNumber;
        allLines.push({ content: line.content, type: line.type, num });
      }
    }

    let cancelled = false;
    const map = new Map<string, SyntaxToken[]>();
    let index = 0;
    const CHUNK_SIZE = 50;

    const processChunk = () => {
      if (cancelled) {
        return;
      }

      const end = Math.min(index + CHUNK_SIZE, allLines.length);
      for (let i = index; i < end; i++) {
        const line = allLines[i];
        const highlighted = highlightLine(line.content);
        if (highlighted && highlighted.length > 0) {
          const key = `${line.type}-${line.num}`;
          map.set(key, highlighted[0].tokens);
        }
      }

      index = end;
      if (index < allLines.length) {
        requestAnimationFrame(processChunk);
      } else if (!cancelled) {
        setSyntaxMap(new Map(map));
      }
    };

    if (!embedsLanguages) {
      requestAnimationFrame(processChunk);
      return () => {
        cancelled = true;
      };
    }

    const loadOldLines = file.status === 'added' ? Promise.resolve([])
      : file.status === 'deleted' ? Promise.resolve(oldLinesFromHunks(file.hunks))
      : queryClient.ensureQueryData(fileContentOptions(fileContentPath, true, baseRef));
    loadOldLines
      .then(oldLines => highlightSegment && buildFileSyntaxMap(file.hunks, oldLines, highlightSegment, () => cancelled))
      .catch(() => null)
      .then(fileSyntax => {
        if (cancelled) {
          return;
        }
        if (fileSyntax) {
          tailLoaderRef.current = fileSyntax.loadTail;
          setSyntaxMap(fileSyntax.map);
        } else {
          requestAnimationFrame(processChunk);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [file, highlightLine, highlightSegment, embedsLanguages, queryClient, fileContentPath, baseRef]);

  useEffect(() => {
    const loadTail = tailLoaderRef.current;
    if (!loadTail || !expansions.has('bottom')) {
      return;
    }
    tailLoaderRef.current = null;
    loadTail().then(tail => setSyntaxMap(prev => prev && new Map([...prev, ...tail])));
  }, [expansions, syntaxMap]);

  const gaps = useMemo(() => {
    if (isNewFile) {
      return [];
    }
    return computeGaps(file.hunks, fileLineCount);
  }, [file.hunks, fileLineCount, isNewFile]);

  const gapMap = useMemo(() => {
    const map = new Map<string, ExpandableGap>();
    for (const gap of gaps) {
      map.set(gap.id, gap);
    }
    return map;
  }, [gaps]);

  const handleExpand = useCallback(async (gapsToExpand: ExpandableGap[], direction: 'up' | 'down' | 'all') => {
    setLoadingDirection(direction);

    try {
      const lines = await queryClient.ensureQueryData(
        fileContentOptions(fileContentPath, true, baseRef)
      );

      setExpansions(prev => {
        const next = new Map(prev);
        for (const gap of gapsToExpand) {
          const existing = next.get(gap.id) || { fromTop: 0, fromBottom: 0, linesFromTop: [], linesFromBottom: [] };
          const newOffset = gap.newStart - gap.oldStart;
          const range = getExpandRange(gap, direction, existing);

          if (!range) {
            continue;
          }

          const contextLines = createContextLines(lines, range.oldStart, range.oldEnd, newOffset);

          if (direction === 'all') {
            next.set(gap.id, {
              fromTop: gap.totalLines,
              fromBottom: 0,
              linesFromTop: [...existing.linesFromTop, ...contextLines, ...existing.linesFromBottom],
              linesFromBottom: [],
            });
          } else if (direction === 'down') {
            next.set(gap.id, {
              ...existing,
              fromTop: existing.fromTop + (range.oldEnd - range.oldStart + 1),
              linesFromTop: [...existing.linesFromTop, ...contextLines],
            });
          } else {
            next.set(gap.id, {
              ...existing,
              fromBottom: existing.fromBottom + (range.oldEnd - range.oldStart + 1),
              linesFromBottom: [...contextLines, ...existing.linesFromBottom],
            });
          }
        }

        return next;
      });
    } catch {
      toast.error('Failed to expand file context');
    } finally {
      setLoadingDirection(null);
    }
  }, [fileContentPath, queryClient, baseRef]);

  const getGapRemaining = useCallback((gap: ExpandableGap): { total: number; up: number; down: number } => {
    const expansion = expansions.get(gap.id);
    if (!expansion) {
      return { total: gap.totalLines, up: gap.totalLines, down: gap.totalLines };
    }
    const total = Math.max(0, gap.totalLines - expansion.fromTop - expansion.fromBottom);
    const up = Math.max(0, gap.totalLines - expansion.fromTop);
    const down = Math.max(0, gap.totalLines - expansion.fromBottom);
    return { total, up, down };
  }, [expansions]);

  const getExpandControlsForHunk = useCallback((hunkIndex: number) => {
    let gap: ExpandableGap | undefined;
    let position: 'top' | 'between' = 'between';

    if (hunkIndex === 0) {
      gap = gapMap.get('top');
      position = 'top';
    } else {
      gap = gapMap.get(`between-${hunkIndex - 1}`);
      position = 'between';
    }

    if (!gap) {
      return undefined;
    }

    const remaining = getGapRemaining(gap);
    const wasExpanded = expansions.has(gap.id);

    return {
      position,
      remainingLines: remaining.total,
      remainingUp: remaining.up,
      remainingDown: remaining.down,
      loadingDirection,
      wasExpanded,
      onExpand: (dir: 'up' | 'down' | 'all') => handleExpand([gap], dir),
    };
  }, [gapMap, getGapRemaining, loadingDirection, handleExpand, expansions]);

  const total = file.additions + file.deletions;
  const addBlocks = total > 0 ? Math.round((file.additions / total) * Math.min(5, total)) : 0;
  const delBlocks = total > 0 ? Math.min(5, total) - addBlocks : 0;
  const neutralBlocks = 5 - addBlocks - delBlocks;

  const bottomGap = gapMap.get('bottom');
  const bottomRemaining = bottomGap ? getGapRemaining(bottomGap).total : 0;

  const filePendingSelection = pendingSelection && pendingSelection.filePath === filePath ? pendingSelection : null;

  return (
    <div
      className={`border rounded-lg mx-4 my-3 overflow-clip ${highlighted ? 'animate-flash-highlight-border' : 'border-border'}`}
      id={`file-${encodeURIComponent(filePath)}`}
      data-large-diff-expanded={largeDiffExpanded && !collapsed ? '' : undefined}
      ref={fileRef}
      onAnimationEnd={onHighlightEnd}
    >
      <div
        className={`group flex items-center gap-2 px-3 py-1.5 border-border text-xs sticky top-0 z-10 shadow-sticky ${highlighted ? 'animate-flash-highlight' : 'bg-bg-secondary'}`}
      >
        <IconButton
          className="text-[10px] w-4 h-4 shrink-0"
          onClick={handleToggleCollapse}
          title={collapsed ? 'Expand' : 'Collapse'}
        >
          {collapsed ? '\u25b6' : '\u25bc'}
        </IconButton>
        <button
          className="font-mono text-xs truncate text-left cursor-pointer hover:text-accent transition-colors"
          onClick={handleToggleCollapse}
        >
          {showRename ? (
            <>
              <span className="line-through text-text-muted">{file.oldPath}</span>
              <span className="text-text-muted"> → </span>
              <span>{file.newPath}</span>
            </>
          ) : (
            filePath
          )}
        </button>
        <button
          onClick={() => copyPath(filePath)}
          className="shrink-0 text-text-muted hover:text-text transition-colors cursor-pointer"
          title="Copy file path"
        >
          {pathCopied ? (
            <CheckIcon className="w-3 h-3 text-added" />
          ) : (
            <CopyIcon className="w-3 h-3" />
          )}
        </button>
        {file.status !== 'modified' && <StatusBadge status={file.status} />}
        {showRename && file.similarityIndex !== undefined && file.similarityIndex < 100 && (
          <span className="shrink-0 text-xs text-text-muted">{file.similarityIndex}% similar</span>
        )}
        {file.isBinary && <Badge className="bg-bg-tertiary text-text-muted">Binary</Badge>}
        <div className="ml-auto flex items-center gap-2.5 shrink-0">
          {!file.isBinary && gaps.some(gap => getGapRemaining(gap).total > 0) && (
            <IconButton
              className="w-5 h-5 disabled:cursor-wait disabled:opacity-50"
              disabled={loadingDirection !== null}
              title="Expand whole file"
              aria-label="Expand whole file"
              onClick={() => {
                scrollOnExpand.current = collapsed || isDiffHidden;
                if (collapsed) onToggleCollapse(filePath);
                onExpandLargeDiff(filePath);
                void handleExpand(gaps, 'all');
              }}
            >
              {loadingDirection ? <Spinner /> : <ChevronUpDownIcon />}
            </IconButton>
          )}
          {(fileThreads.length + orphanedThreads.length) > 0 && (
            <span className="text-[11px] text-text-muted flex items-center gap-1">
              <CommentIcon className="w-3 h-3" />
              {fileThreads.length + orphanedThreads.length}
              {orphanedThreads.length > 0 && (
                <ThreadBadge variant="outdated" size="sm">
                  {orphanedThreads.length} outdated
                </ThreadBadge>
              )}
            </span>
          )}
          <div className="flex items-center gap-1.5">
            <DiffStats additions={file.additions} deletions={file.deletions} />
            <div className="flex gap-px">
              {Array.from({ length: addBlocks }).map((_, i) => (
                <span key={`a${i}`} className="w-1.5 h-1.5 rounded-sm bg-added" />
              ))}
              {Array.from({ length: delBlocks }).map((_, i) => (
                <span key={`d${i}`} className="w-1.5 h-1.5 rounded-sm bg-deleted" />
              ))}
              {Array.from({ length: neutralBlocks }).map((_, i) => (
                <span key={`n${i}`} className="w-1.5 h-1.5 rounded-sm bg-border" />
              ))}
            </div>
          </div>
          <label className="flex items-center gap-1.5 text-[11px] text-text-muted cursor-pointer select-none hover:text-text transition-colors">
            <input
              type="checkbox"
              checked={reviewed}
              onChange={() => onReviewedChange(filePath, !reviewed)}
              className="accent-added cursor-pointer w-3 h-3"
            />
            Viewed
          </label>
        </div>
      </div>
      {!collapsed && (
        <div className="isolate">
          <OrphanedThreads
            threads={orphanedThreads}
            onEditComment={editComment}
            onDeleteComment={deleteComment}
            onDeleteThread={deleteThread}
          />
          {file.isBinary ? (
            <div className="p-4 text-center text-text-muted italic">Binary file not shown</div>
          ) : file.hunks.length === 0 ? (
            <div className="p-4 text-center text-text-muted italic">
              {file.oldMode && file.newMode
                ? `File mode changed from ${file.oldMode} to ${file.newMode}`
                : showRename ? 'Renamed without content changes' : 'No content changes'}
            </div>
          ) : isDiffHidden ? (
            <div className="flex items-center justify-center gap-3 py-6 px-4 text-sm text-text-muted">
              <span>Large diff not rendered — {totalLines} lines</span>
              <button
                className="text-accent hover:underline cursor-pointer font-medium"
                onClick={() => {
                  scrollOnExpand.current = true;
                  onExpandLargeDiff(filePath);
                }}
              >
                Load diff
              </button>
            </div>
          ) : (
            <table className="w-full border-collapse table-fixed">
              {viewMode === 'split' ? (
                <colgroup>
                  <col className="w-12.5" />
                  <col className="w-[calc(50%-50px)]" />
                  <col className="w-12.5" />
                  <col />
                </colgroup>
              ) : (
                <colgroup>
                  <col className="w-12.5" />
                  <col className="w-12.5" />
                  <col className="w-5" />
                  <col />
                </colgroup>
              )}
              {file.hunks.map((hunk, i) => {
                const betweenGap = i > 0 ? gapMap.get(`between-${i - 1}`) : undefined;
                const betweenExpansion = betweenGap ? expansions.get(betweenGap.id) : undefined;
                const topExpansion = i === 0 ? expansions.get('top') : undefined;

                return (
                  <HunkWithGap
                    key={i}
                    hunk={hunk}
                    viewMode={viewMode}
                    syntaxMap={syntaxMap}
                    expandControls={getExpandControlsForHunk(i)}
                    topExpansionLines={i === 0 ? [...(topExpansion?.linesFromTop ?? []), ...(topExpansion?.linesFromBottom ?? [])] : undefined}
                    gapExpansion={betweenExpansion}
                    gapId={betweenGap?.id}
                    highlightLine={highlightLine}
                    threads={fileThreads}
                    pendingSelection={filePendingSelection}
                    currentAuthor={DEFAULT_AUTHOR}
                    isLineSelected={isLineSelected}
                    onLineMouseDown={handleLineMouseDown}
                    onLineMouseEnter={handleLineMouseEnter}
                    onCommentClick={handleCommentClick}
                    onAddThread={addThread}
                    onReply={addReply}
                    onResolve={resolveThread}
                    onUnresolve={unresolveThread}
                    onEditComment={editComment}
                    onDeleteComment={deleteComment}
                    onDeleteThread={deleteThread}
                    onCancelPending={handleCancelPending}
                    filePath={filePath}
                    onRevertChange={canRevert ? (h: DiffHunk, startIndex: number, endIndex: number) => setConfirmRevertChange({ hunk: h, startIndex, endIndex }) : undefined}
                    getOriginalCode={getOriginalCode}
                  />
                );
              })}
              {bottomGap && (() => {
                const bottomExpansion = expansions.get('bottom');
                const bottomLines = [
                  ...(bottomExpansion?.linesFromTop ?? []),
                  ...(bottomExpansion?.linesFromBottom ?? []),
                ];
                const bottomSyntaxMap = buildExpansionSyntaxMap(bottomLines, highlightLine, syntaxMap);
                const bottomCommentProps = {
                  isLineSelected, onLineMouseDown: handleLineMouseDown, onLineMouseEnter: handleLineMouseEnter,
                  onCommentClick: handleCommentClick, threads: fileThreads, pendingSelection: filePendingSelection,
                  currentAuthor: DEFAULT_AUTHOR, onAddThread: addThread, onReply: addReply,
                  onResolve: resolveThread, onUnresolve: unresolveThread, onEditComment: editComment, onDeleteComment: deleteComment,
                  onDeleteThread: deleteThread, onCancelPending: handleCancelPending, filePath,
                  getOriginalCode,
                };
                return (
                  <tbody>
                    {bottomExpansion?.linesFromTop && bottomExpansion.linesFromTop.length > 0 &&
                      renderExpansionRows(bottomExpansion.linesFromTop, viewMode, 'bottom-top', bottomSyntaxMap, bottomCommentProps)}
                    <ExpandRow
                      position="bottom"
                      remainingLines={bottomRemaining}
                      loading={loadingDirection !== null}
                      onExpand={(dir) => handleExpand([bottomGap], dir)}
                    />
                    {bottomExpansion?.linesFromBottom && bottomExpansion.linesFromBottom.length > 0 &&
                      renderExpansionRows(bottomExpansion.linesFromBottom, viewMode, 'bottom-bot', bottomSyntaxMap, bottomCommentProps)}
                  </tbody>
                );
              })()}
            </table>
          )}
        </div>
      )}
      {confirmRevertChange && (
        <ConfirmDialog
          title="Undo change"
          message="This will undo the selected change. This cannot be undone."
          onConfirm={() => handleRevertChange(confirmRevertChange)}
          onCancel={() => setConfirmRevertChange(null)}
        />
      )}
    </div>
  );
}
