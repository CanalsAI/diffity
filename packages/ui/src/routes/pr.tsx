import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useRevalidator, useRouteError } from 'react-router';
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
import { sortFilesByTree } from '../lib/file-tree';
import { getFilePath, getLineBg, type ViewMode } from '../lib/diff-utils';
import { placeThreads } from '../lib/pr-review';
import { DiffLine } from '../components/diff/diff-line';
import { useTheme } from '../hooks/use-theme';

import type { PublishedReview, PublishedThread } from '@diffity/github';
import { useReviewHost } from '../hooks/use-review-host';
import { useAutoCollapse } from '../hooks/use-auto-collapse';
import { FileFrame, type FileFrameProps } from '../components/diff/file-block';
import { OptionsMenu } from '../components/layout/options-menu';

export function clientLoader({ request }: Route.ClientLoaderArgs) {
  const pr = new URL(request.url).searchParams.get('pr') ?? '';
  return apiFetch<PublishedReview>('/api/github/published-review?' + new URLSearchParams({ pr }), { signal: request.signal });
}

function checkoutUrl(search: string) {
  const params = new URLSearchParams(search);
  params.delete('pr');
  return '/diff?' + params;
}

function FileDiff(props: FileFrameProps & {
  prUrl: string;
  inline: Map<Line, PublishedThread[]>;
  fileThreads?: PublishedThread[];
}) {
  const { file, prUrl, viewMode: mode, inline, fileThreads } = props;
  const queryClient = useQueryClient();
  const blob = file.oldBlob;
  const loadOldLines = useCallback(() => {
    if (!blob) return Promise.resolve(null);
    return queryClient.ensureQueryData({
      queryKey: ['published-blob', prUrl, blob],
      staleTime: Infinity,
      queryFn: ({ signal }) => apiFetch<string[] | null>(
        '/api/github/published-review?' + new URLSearchParams({ pr: prUrl, blob }), { signal }),
    });
  }, [queryClient, prUrl, blob]);
  function renderHunk(hunk: DiffHunk, tokens?: Map<string, SyntaxToken[]>) {
    function after(line: Line) {
      return inline.get(line)?.map(thread => {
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
      });
    }
    return <tbody key={hunk.header}><HunkHeader hunk={hunk} />
      {mode === 'split' ? renderSplitRows(hunk.lines, false, tokens, 'row', {}, after) : hunk.lines.map((line, i) => {
        return <Fragment key={i}><DiffLine line={line}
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
  useReviewHost(async () => {
    await revalidator.revalidate();
    return true;
  }, () => {
    viewport.current?.freezeScroll();
    viewport.current?.savePendingPosition();
  });
  return <ReviewDiff key={[loaderData.url, loaderData.base, loaderData.head].join(':')} review={loaderData} viewport={viewport} />;
}

function ReviewDiff({ review, viewport }: { review: PublishedReview; viewport: React.RefObject<DiffViewHandle | null> }) {
  const { search: searchParams } = useLocation();
  const revision = review.base + ':' + review.head;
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
  const [mode, setMode] = useState(() => getViewMode(new URLSearchParams(searchParams).get('view')));
  function changeMode(value: ViewMode) {
    setMode(value);
    saveViewMode(value);
  }
  const { sidebarProps, viewProps, search, showHelp, setShowHelp } = useDiffControls({
    diff, diffViewRef: viewport, autoCollapse, setViewMode: changeMode, initialViewed,
    filesWithComments: commentCounts,
  });
  const { reviewedFiles } = sidebarProps;
  useEffect(() => {
    try { localStorage.setItem(viewedKey, JSON.stringify({ revision, paths: [...reviewedFiles] })); } catch {}
  }, [viewedKey, revision, reviewedFiles]);

  return <div className="flex h-screen flex-col bg-bg text-text">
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
      <Link className="text-accent hover:underline" to={checkoutUrl(searchParams)}>Back to checkout</Link>
      <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
        <DiffSearchBar query={search.searchQuery} onQueryChange={search.setSearchQuery} matchCount={search.searchMatches.length}
          currentIndex={search.searchIndex} onNext={search.goToNextMatch} onPrev={search.goToPrevMatch} />
        <ViewModeToggle value={mode} onChange={changeMode} />
        <OptionsMenu theme={theme} onToggleTheme={toggleTheme} />
      </div>
    </header>
    {files.length !== review.fileCount && <p className="px-4 py-1 text-sm">Showing {files.length} of {review.fileCount} changed files. <a href={review.url + '/files'} className="text-accent">View on GitHub</a></p>}
    <div className="grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
      {!!files.length && <div className="col-start-1 row-start-2 flex min-h-0 sm:row-span-2 sm:row-start-1"><Sidebar {...sidebarProps} files={files} commentCountsByFile={commentCounts}
        onCommentedFileClick={path => {
          viewProps.onActiveFileChange(path);
          viewProps.onRestoreOpenFile(path);
          viewport.current?.scrollToThread(null, path);
        }} /></div>}
      {conversationCount > 0 && <details onToggle={e => setOpenedConversation(e.currentTarget.open)} className="group/conversation col-span-2 row-start-1 max-h-[45vh] overflow-auto border-b border-border sm:col-span-1 sm:col-start-2">
        <summary className="sticky top-0 z-10 flex min-h-11 cursor-pointer list-none items-center gap-2 bg-bg px-4 text-base font-semibold hover:bg-hover [&::-webkit-details-marker]:hidden">
          <ChevronDownIcon className="size-5 shrink-0 -rotate-90 group-open/conversation:rotate-0" />
          Conversation ({conversationCount})
        </summary>
        {openedConversation && <div className="space-y-2 px-4 pb-3">
          {conversation.map(thread => <Thread key={thread.url} thread={thread} hunkTheme={theme} />)}
          {earlier.length > 0 && <details onToggle={e => { if (e.currentTarget.open) setOpenedEarlier(true); }}>
            <summary className="cursor-pointer py-2 font-medium">Earlier inline comments ({earlier.length})</summary>
            {openedEarlier && earlier.map(thread => <Thread key={thread.url} thread={thread} hunkTheme={theme} />)}
          </details>}
        </div>}
      </details>}
      <div className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col">{files.length ? (
        <DiffView {...viewProps} diff={diff} viewMode={mode} theme={theme}
          positionKey={'diffity-position:pr:' + review.url}
          renderFile={props => {
            const path = getFilePath(props.file);
            return <FileDiff {...props} prUrl={review.url} inline={inline} fileThreads={fileThreads.get(path)}
              forceRenderLargeDiff={props.forceRenderLargeDiff || openInlineFiles.has(path)} />;
          }}
        />
      ) : <p role="status" className="p-4">No changed files.</p>}</div>
    </div>
    {showHelp && <ShortcutModal onClose={() => setShowHelp(false)} />}
  </div>;
}

export function ErrorBoundary() {
  const error = useRouteError();
  return <main className="p-6 text-text"><h1>Couldn’t load the pull request</h1>
    <p>{error instanceof Error ? error.message : 'Check your workspace GitHub access and try again.'}</p>
    <Link className="mr-3 text-accent" to={checkoutUrl(useLocation().search)}>Back to checkout</Link>
    <button className="mt-3 text-accent" onClick={() => location.reload()}>Try again</button></main>;
}
