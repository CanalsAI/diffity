import { AgentReview } from '../components/comments/pr-agent-review';
import { CommentDraftProvider, useCommentDraftState } from '../components/comments/comment-drafts';
import { PrActions, PrivateReceipt, ReviewContext, type Receipt } from '../components/comments/pr-actions';
import type { CommentSide } from '../components/comments/types';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useContext } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useRevalidator, useRouteError, useSearchParams } from 'react-router';
import { parseDiff, type DiffHunk, type DiffLine as Line } from '@diffity/parser';
import { PrThread as Thread } from '../components/comments/pr-thread';
import type { Route } from './+types/pr';
import { apiFetch } from '../lib/api';
import { DiffView, type DiffViewHandle } from '../components/diff/diff-view';
import { ChevronDownIcon } from '../components/icons/chevron-down-icon';
import { GitHubIcon } from '../components/icons/github-icon';
import { BranchBadge, DiffSummaryStats, ViewModeToggle } from '../components/layout/toolbar-controls';
import { Sidebar } from '../components/layout/sidebar';
import { ShortcutModal } from '../components/layout/shortcut-modal';
import { DiffSearchBar } from '../components/diff/diff-search-bar';
import type { SyntaxToken } from '../lib/syntax-token';
import { HunkHeader } from '../components/diff/hunk-header';
import { renderSplitRows } from '../components/diff/hunk-block-split';
import { useDiffControls } from '../hooks/use-diff-controls';
import { getViewMode, saveViewMode } from '../lib/view-mode';
import { restoreOldLines } from '../lib/file-syntax';
import { sortFilesByTree } from '../lib/file-tree';
import { getFilePath, getLineBg, type ViewMode } from '../lib/diff-utils';
import { lineNumber, selectedLines, placeThreads } from '../lib/pr-review';
import { DiffLine } from '../components/diff/diff-line';
import { useTheme } from '../hooks/use-theme';

import type { PublishedReview, PublishedThread } from '@diffity/github';
import { useReviewHost } from '../hooks/use-review-host';
import { useAutoCollapse } from '../hooks/use-auto-collapse';
import { FileFrame, type FileFrameProps } from '../components/diff/file-block';
import { OptionsMenu } from '../components/layout/options-menu';

export { shouldRevalidate } from '../lib/view-mode';

export function clientLoader({ request }: Route.ClientLoaderArgs) {
  const pr = new URL(request.url).searchParams.get('pr') ?? '';
  return apiFetch<PublishedReview>('/api/github/published-review?' + new URLSearchParams({ pr }), { signal: request.signal });
}

function BackToCheckout() {
  const params = new URLSearchParams(useLocation().search);
  if (params.get('publishedReview') === '1') return null;
  params.delete('pr');
  return <Link className="mr-3 text-accent hover:underline" to={'/diff?' + params}>Back to checkout</Link>;
}

type Selection = { header: string; side: CommentSide; from: number; to: number; dragging: boolean };
type LineReceipt = { anchor: ReturnType<typeof selectedLines>; note: Receipt };

function FileDiff(props: FileFrameProps & {
  prUrl: string;
  inline: Map<Line, PublishedThread[]>;
  fileThreads?: PublishedThread[];
}) {
  const { file, prUrl, viewMode: mode, inline, fileThreads } = props;
  const queryClient = useQueryClient();
  const loadOldLines = useCallback(async () => {
    const blob = file.oldBlob ?? file.newBlob;
    if (!blob) return null;
    const lines = await queryClient.ensureQueryData({
      queryKey: ['published-blob', prUrl, blob],
      staleTime: Infinity,
      queryFn: ({ signal }) => apiFetch<string[] | null>(
        '/api/github/published-review?' + new URLSearchParams({ pr: prUrl, blob }), { signal }),
    });
    return lines && !file.oldBlob ? restoreOldLines(file.hunks, lines) : lines;
  }, [queryClient, prUrl, file]);
  const path = getFilePath(file);
  const review = useContext(ReviewContext)!;
  const storageKey = JSON.stringify(['pr-line-notes', review.url, review.base, review.head, path]);
  const [notes, setNotes] = useState<LineReceipt[]>(() => {
    try { return JSON.parse(sessionStorage.getItem(storageKey) ?? '[]'); } catch { return []; }
  });
  const [selection, select] = useCommentDraftState<Selection | null>(storageKey + ':selection', null);
  function startSelection(header: string, side: CommentSide, n: number) {
    const drag = new AbortController();
    function finish() {
      drag.abort();
      select(s => s?.dragging ? { ...s, dragging: false } : s);
    }
    window.addEventListener('mouseup', finish, { capture: true, signal: drag.signal });
    window.addEventListener('blur', finish, { signal: drag.signal });
    select({ header, side, from: n, to: n, dragging: true });
  }
  function renderHunk(hunk: DiffHunk, tokens?: Map<string, SyntaxToken[]>) {
    const inRange = (n: number, side: CommentSide) => selection?.header === hunk.header && side === selection.side &&
      n >= Math.min(selection.from, selection.to) && n <= Math.max(selection.from, selection.to);
    const handlers = {
      isLineSelected: inRange,
      onLineMouseDown: (n: number, side: CommentSide) => startSelection(hunk.header, side, n),
      onLineMouseEnter: (n: number, side: CommentSide) => {
        if (selection?.dragging && selection.header === hunk.header && selection.side === side) {
          select({ ...selection, to: n });
        }
      },
      onCommentClick: (n: number, side: CommentSide) => select({ header: hunk.header, side, from: n, to: n, dragging: false }),
    };
    function after(line: Line) {
      const compose = selection && !selection.dragging && selection.header === hunk.header &&
        lineNumber(line, selection.side) === Math.max(selection.from, selection.to);
      const anchor = compose ? selectedLines(file, hunk, selection.side, selection.from, selection.to) : null;
      const receipts = notes.filter(({anchor}) => lineNumber(line, anchor.side) === anchor.end);
      const threads = inline.get(line);
      if (!anchor && !receipts.length && !threads) return null;
      return <Fragment key={line.oldLineNumber + ':' + line.newLineNumber}>{threads?.map(thread => {
        const split = mode === 'split';
        const background = getLineBg(line.type);
        return <tr key={thread.url}>
          {split && thread.diffSide !== 'LEFT' && <td colSpan={2} />}
          <td colSpan={split ? 1 : 2} className={background + ' border-r border-border-muted'} />
          <td colSpan={split ? 1 : 2} className={background + ' px-3 py-2 [&>article]:max-w-3xl'}>
            <Thread thread={thread} />
          </td>
          {split && thread.diffSide === 'LEFT' && <td colSpan={2} />}
        </tr>;
      })}
        {receipts.map(({note, anchor}) => <tr key={note.id}>
          {mode === 'split' && anchor.side === 'new' && <td colSpan={2} />}
          <td colSpan={mode === 'split' ? 2 : 4} className="px-4 py-2"><PrivateReceipt note={note} /></td>
          {mode === 'split' && anchor.side === 'old' && <td colSpan={2} />}
        </tr>)}
        {anchor && <tr>{mode === 'split' && anchor.side === 'new' && <td colSpan={2} />}
          <td colSpan={mode === 'split' ? 2 : 4} className="bg-bg-secondary px-4 py-2">
            <PrActions key={JSON.stringify([anchor.start, anchor.end, anchor.side])} lines={anchor} onCancel={() => select(current => current === selection ? null : current)}
              onSent={note => {
                let previous = notes;
                try { previous = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') ?? notes; } catch {}
                const updated = [...previous, { anchor, note }];
                try { sessionStorage.setItem(storageKey, JSON.stringify(updated)); } catch {}
                setNotes(updated);
                select(current => current === selection ? null : current);
              }} /></td>
          {mode === 'split' && anchor.side === 'old' && <td colSpan={2} />}
        </tr>}
      </Fragment>;
    }
    return <tbody key={hunk.header}><HunkHeader hunk={hunk} />
      {mode === 'split' ? renderSplitRows(hunk.lines, false, tokens, 'row', handlers, after) : hunk.lines.map((line, i) => {
        const num = selection && lineNumber(line, selection.side);
        return <Fragment key={i}><DiffLine line={line} selectBothSides selectedSide={selection?.side}
          isSelected={num != null && !!selection && inRange(num, selection.side)} {...handlers}
          syntaxTokens={tokens?.get(line.type + '-' + (line.newLineNumber ?? line.oldLineNumber))} />{after(line)}</Fragment>;
      })}
    </tbody>;
  }
  return (
    <FileFrame {...props} loadOldLines={loadOldLines}
      beforeRows={fileThreads && (
        <div className="border-t border-border px-3 py-2 [&>article]:max-w-3xl">
          {fileThreads.map(thread => <Thread key={thread.url} thread={thread} />)}
        </div>
      )}
      renderRows={tokens => file.hunks.map(hunk => renderHunk(hunk, tokens))}
    />
  );
}

export default function ReviewPage({ loaderData }: Route.ComponentProps) {
  const revalidator = useRevalidator();
  const viewport = useRef<DiffViewHandle>(null);
  const hidden = useReviewHost(async () => {
    await revalidator.revalidate();
    return true;
  }, () => {
    viewport.current?.freezeScroll();
    viewport.current?.savePendingPosition();
  });
  return <AgentReview review={loaderData} hidden={hidden} key={loaderData.url + ':' + loaderData.head}>
    <ReviewDiff key={loaderData.revision} review={loaderData} viewport={viewport} />
  </AgentReview>;
}

function ReviewDiff({ review, viewport }: { review: PublishedReview; viewport: React.RefObject<DiffViewHandle | null> }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { revision } = review;
  const diff = useMemo(() => {
    const parsed = parseDiff(review.patch, { includeBlobIds: true });
    return { ...parsed, revision, files: sortFilesByTree(parsed.files) };
  }, [review.patch, revision]);
  const { files } = diff;
  const { inline, fileThreads, commentCounts, openInlineFiles, conversation, earlier } = useMemo(() => placeThreads(files, review.threads), [files, review.threads]);
  const [openedConversation, setOpenedConversation] = useState(false);
  const [openedEarlier, setOpenedEarlier] = useState(false);
  const conversationCount = conversation.length + earlier.length;
  const viewedKey = 'diffity:pr-viewed:' + review.url;
  function initialViewed() {
    try {
      const saved = JSON.parse(localStorage.getItem(viewedKey) ?? 'null');
      if (saved?.revision === revision && Array.isArray(saved.paths)) return new Set<string>(saved.paths);
    } catch {}
    return new Set<string>();
  }
  const { theme, toggleTheme } = useTheme();
  const { autoCollapse } = useAutoCollapse();
  const [mode, setMode] = useState(() => getViewMode(searchParams.get('view')));
  function changeMode(value: ViewMode) {
    setMode(value);
    saveViewMode(value);
    if (searchParams.has('view') && searchParams.get('view') !== value) {
      const params = new URLSearchParams(searchParams);
      params.set('view', value);
      setSearchParams(params, { replace: true, preventScrollReset: true });
    }
  }
  const { sidebarProps, viewProps, search, showHelp, setShowHelp } = useDiffControls({
    diff, diffViewRef: viewport, autoCollapse, setViewMode: changeMode, initialViewed,
    filesWithComments: commentCounts,
  });
  const { reviewedFiles } = sidebarProps;
  useEffect(() => {
    try { localStorage.setItem(viewedKey, JSON.stringify({ revision, paths: [...reviewedFiles] })); } catch {}
  }, [viewedKey, revision, reviewedFiles]);

  return <CommentDraftProvider><ReviewContext.Provider value={review}><div className="flex h-screen flex-col bg-bg text-text">
    <header className="relative z-40 flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-bg-secondary px-4 py-1.5 font-sans text-xs">
      <div className="flex min-w-0 max-w-full items-center gap-2.5">
        <h1 className="min-w-0">
          <a href={review.url} target="_blank" rel="noreferrer" title={review.title}
            className="flex items-center gap-1.5 text-sm font-semibold hover:text-accent hover:underline">
            <GitHubIcon className="size-4 shrink-0" />
            <span className="shrink-0">{new URL(review.url).pathname.split('/')[2]} #{review.url.split('/').pop()}</span>
            <span className="max-w-72 truncate">{review.title}</span>
          </a>
        </h1>
        <BranchBadge branch={review.branch} />
      </div>
      <DiffSummaryStats diff={diff} />
      <BackToCheckout />
      <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
        <DiffSearchBar query={search.searchQuery} onQueryChange={search.setSearchQuery} matchCount={search.searchMatches.length}
          currentIndex={search.searchIndex} onNext={search.goToNextMatch} onPrev={search.goToPrevMatch} />
        <ViewModeToggle value={mode} onChange={changeMode} />
        <OptionsMenu theme={theme} onToggleTheme={toggleTheme} />
      </div>
    </header>
    {files.length !== review.fileCount && <p className="px-4 py-1 text-sm">Showing {files.length} of {review.fileCount} changed files. <a href={review.url + '/files'} className="text-accent" target="_blank" rel="noreferrer">View on GitHub</a></p>}
    <div className="grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
      {!!files.length && <div className="col-start-1 row-start-2 flex min-h-0 sm:row-span-2 sm:row-start-1"><Sidebar {...sidebarProps} files={files} commentCountsByFile={commentCounts}
        onCommentedFileClick={path => {
          viewProps.onActiveFileChange(path);
          viewProps.onRestoreOpenFile(path);
          viewport.current?.scrollToThread(null, path);
        }} /></div>}
      <details onToggle={e => setOpenedConversation(e.currentTarget.open)} className="group/conversation col-span-2 row-start-1 max-h-[45vh] overflow-auto border-b border-border sm:col-span-1 sm:col-start-2">
        <summary className="sticky top-0 z-10 flex min-h-11 cursor-pointer list-none items-center gap-2 bg-bg px-4 text-base font-semibold hover:bg-hover [&::-webkit-details-marker]:hidden">
          <ChevronDownIcon className="size-5 shrink-0 -rotate-90 group-open/conversation:rotate-0" />
          Conversation ({conversationCount})
        </summary>
        {openedConversation && <div className="space-y-2 px-4 pb-3">
          <PrActions />
          {conversation.map(thread => <Thread key={thread.url} thread={thread} hunkTheme={theme} />)}
          {earlier.length > 0 && <details onToggle={e => { if (e.currentTarget.open) setOpenedEarlier(true); }}>
            <summary className="cursor-pointer py-2 font-medium">Earlier inline comments ({earlier.length})</summary>
            {openedEarlier && earlier.map(thread => <Thread key={thread.url} thread={thread} hunkTheme={theme} />)}
          </details>}
        </div>}
      </details>
      <div className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col">{files.length ? (
        <DiffView {...viewProps} diff={diff} viewMode={mode} theme={theme}
          positionKey={'diffity-position:pr:' + review.url}
          renderFile={props => {
            const path = getFilePath(props.file);
            return <FileDiff {...props} prUrl={review.url} inline={inline} fileThreads={fileThreads.get(path)}
              forceRenderLargeDiff={props.forceRenderLargeDiff || openInlineFiles.has(path)} />;
          }}
        />
      ) : <p role="status" className="p-4">{review.fileCount ? 'GitHub did not provide any file patches.' : 'No changed files.'}</p>}</div>
    </div>
    {showHelp && <ShortcutModal onClose={() => setShowHelp(false)} />}
  </div></ReviewContext.Provider></CommentDraftProvider>;
}

export function ErrorBoundary() {
  const error = useRouteError();
  return <main className="p-6 text-text"><h1>Couldn’t load the pull request</h1>
    <p>{error instanceof Error ? error.message : 'Check your workspace GitHub access and try again.'}</p>
    <BackToCheckout />
    <button className="mt-3 text-accent" onClick={() => location.reload()}>Try again</button></main>;
}
