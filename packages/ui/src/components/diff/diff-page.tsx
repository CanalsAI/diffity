import { LocalAgentReview } from '../comments/local-agent';
import { LocalPullRequest } from '../comments/post-local-comment';
import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useLoaderData, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useDiff } from '../../hooks/use-diff';
import { useInfo } from '../../hooks/use-info';
import { diffOptions } from '../../queries/diff';
import { viewedOptions } from '../../queries/viewed';
import { useTheme } from '../../hooks/use-theme';
import { useAutoCollapse } from '../../hooks/use-auto-collapse';
import { useDiffControls } from '../../hooks/use-diff-controls';
import { useReviewThreads } from '../../hooks/use-review-threads';
import { useReviewHost } from '../../hooks/use-review-host';
import { useViewedFiles } from '../../hooks/use-viewed-files';
import { useCommentActions } from '../../hooks/use-comment-actions';
import { Toolbar } from '../layout/toolbar';
import { FileBlock } from './file-block';
import { DiffView, type DiffViewHandle } from './diff-view';
import { Sidebar } from '../layout/sidebar';
import { ShortcutModal } from '../layout/shortcut-modal';
import { StaleDiffBanner } from '../layout/stale-diff-banner';
import { CheckCircleIcon } from '../icons/check-circle-icon';
import { PageLoader } from '../layout/skeleton';
import { useDiffStaleness } from '../../hooks/use-diff-staleness';
import { refreshDiffWithGate } from '../../lib/large-diff-gate';
import { toast } from 'sonner';
import { type ViewMode, getFilePath } from '../../lib/diff-utils';
import { sortFilesByTree } from '../../lib/file-tree';
import { buildFirstOpenThreadByFile, buildThreadCountsByFile, getFilesCommentedSinceViewed } from '../../lib/comment-navigation';
import { saveViewMode } from '../../lib/view-mode';
import { fetchDiff, fetchDiffSummary, fetchRepoInfo, fetchViewedFiles, fetchGitHubDetails, markFileViewed, unmarkFileViewed, type GitHubDetails, type ReviewDiff } from '../../lib/api';
import type { LineSelection } from '../comments/types';
import { OrphanedThreads } from '../comments/orphaned-threads';
import { GENERAL_THREAD_FILE_PATH, isThreadResolved } from '../comments/types';

const RESUME_POSITION_TIMEOUT_MS = 1500;

export function DiffPage() {
  const { ref: refParam, view: initialViewMode, allowLargeDiff } = useLoaderData<{
    ref: string;
    view: 'split' | 'unified' | null;
    allowLargeDiff: boolean;
  }>();

  const [searchParams, setSearchParams] = useSearchParams();
  const [viewMode, updateViewMode] = useState<ViewMode>(initialViewMode || 'split');
  const setViewMode = useCallback((mode: ViewMode) => {
    updateViewMode(mode);
    saveViewMode(mode);
    if (searchParams.has('view')) {
      const params = new URLSearchParams(searchParams);
      params.set('view', mode);
      setSearchParams(params, { replace: true, preventScrollReset: true });
    }
  }, [searchParams, setSearchParams]);
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const { theme, toggleTheme } = useTheme();
  const { autoCollapse, toggleAutoCollapse } = useAutoCollapse();
  const { data: rawDiff, error, isFetching: fetchingDiff } = useDiff(hideWhitespace, refParam);
  const diff = useMemo(() => {
    if (!rawDiff) {
      return rawDiff;
    }
    return { ...rawDiff, files: sortFilesByTree(rawDiff.files) };
  }, [rawDiff]);
  const { data: info } = useInfo(refParam);
  const [refreshingDiff, setRefreshingDiff] = useState(false);
  const [pendingWhitespace, setPendingWhitespace] = useState<boolean | null>(null);
  const changingDiff = refreshingDiff || pendingWhitespace !== null;
  const positionKey = info && !changingDiff ? `diffity-position:${JSON.stringify([info.hostname, info.root, info.branch, refParam])}` : undefined;
  const hasSeededCommentsRef = useRef(false);
  const [pendingSelection, setPendingSelection] = useState<LineSelection | null>(null);
  const diffViewRef = useRef<DiffViewHandle>(null);
  const hiddenFile = useRef<{ key: string; path: string } | null>(null);
  useEffect(() => {
    if (pendingWhitespace === hideWhitespace && !fetchingDiff) setPendingWhitespace(null);
  }, [pendingWhitespace, hideWhitespace, fetchingDiff]);

  const reviewsEnabled = !!info?.capabilities?.reviews;
  const sessionId = info?.sessionId ?? null;
  const canRevert = !!info?.capabilities?.revert;
  const [publishedPr, setPublishedPr] = useState<string | null>(null);
  const hidden = useReviewHost(resumeReview, pauseReview, setPublishedPr);
  const { isStale, resetStaleness } = useDiffStaleness(refParam, !hidden && !!info?.capabilities?.staleness);
  const [githubDetails, setGithubDetails] = useState<GitHubDetails | null>(null);

  useEffect(() => {
    if (!info?.github) {
      return;
    }
    fetchGitHubDetails()
      .then(data => setGithubDetails(data))
      .catch(() => {});
  }, [info?.github]);

  const { data: serverViewed, dataUpdatedAt: viewedUpdatedAt } = useViewedFiles(refParam);
  const { data: serverThreads, isFetched: threadsFetched } = useReviewThreads(reviewsEnabled ? sessionId : null, !hidden);
  const threads = reviewsEnabled && serverThreads ? serverThreads : [];
  const commentActions = useCommentActions(sessionId, reviewsEnabled);
  const commentCountsByFile = useMemo(() => buildThreadCountsByFile(threads), [threads]);

  const missingFiles = useRef<HTMLDivElement>(null);
  const missingThreads = useMemo(() => {
    if (!threads.length || !diff) return [];
    const paths = new Set(diff.files.map(getFilePath));
    return threads.filter(t => t.filePath !== GENERAL_THREAD_FILE_PATH && !paths.has(t.filePath));
  }, [diff, threads]);

  const firstOpenThreadByFile = useMemo(() => {
    const fileOrder = diff?.files.map(file => getFilePath(file)) ?? [];
    return buildFirstOpenThreadByFile(threads, fileOrder);
  }, [diff, threads]);

  const handleAddThread = useCallback((...args: Parameters<typeof commentActions.addThread>) => {
    commentActions.addThread(...args);
    setPendingSelection(null);
  }, [commentActions]);

  const persistViewed = useCallback((path: string, reviewed: boolean) => {
    const persist = reviewed ? markFileViewed : unmarkFileViewed;
    persist(path, refParam).catch(() => {});
  }, [refParam]);
  const {
    sidebarProps, viewProps, search, showHelp, setShowHelp, mainRef, setCollapsedFiles, manuallyToggledRef, setReviewedFiles,
  } = useDiffControls({ diff, diffViewRef, autoCollapse, filesWithComments: commentCountsByFile, setViewMode, persistViewed });
  const { reviewedFiles, onFileClick: handleSidebarFileClick } = sidebarProps;
  const { onActiveFileChange: setActiveFile } = viewProps;

  useEffect(() => {
    if (!serverViewed) {
      return;
    }
    // Files the server no longer reports as viewed changed since they were
    // marked, so reopen them to show the change.
    // A viewed file with newer comments stays open even when its viewed state
    // only arrives now (e.g. after a failed first load), so the comment isn't
    // hidden.
    const unviewed = [...reviewedFiles].filter((path) => !serverViewed.viewed.includes(path));
    const commentedSinceViewed = getFilesCommentedSinceViewed(threads, serverViewed.viewedAt);
    const newlyViewed = serverViewed.viewed.filter((path) => !reviewedFiles.has(path) && !commentedSinceViewed.has(path));
    setReviewedFiles(new Set(serverViewed.viewed));
    if (newlyViewed.length > 0 || unviewed.length > 0) {
      setCollapsedFiles((prev) => {
        const next = new Set(prev);
        for (const path of newlyViewed) {
          if (!manuallyToggledRef.current.has(path)) next.add(path);
        }
        for (const path of unviewed) {
          next.delete(path);
        }
        return next;
      });
    }
  }, [serverViewed, viewedUpdatedAt]);

  useEffect(() => {
    // Surface commented files once, when threads first load. After that the
    // user owns collapse state, so comments arriving while they read (e.g. from
    // an AI review) don't reopen files they collapsed or marked viewed. A viewed
    // file still opens if it was commented on after being marked, so that
    // comment isn't hidden behind the viewed state.
    if (serverThreads === undefined || hasSeededCommentsRef.current) {
      return;
    }
    hasSeededCommentsRef.current = true;
    const commentedSinceViewed = getFilesCommentedSinceViewed(threads, serverViewed.viewedAt);
    const toExpand = [...commentCountsByFile.keys()].filter(
      (path) => !serverViewed.viewed.includes(path) || commentedSinceViewed.has(path),
    );
    if (toExpand.length === 0) {
      return;
    }
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      for (const path of toExpand) {
        next.delete(path);
      }
      return next;
    });
  }, [serverThreads, threads, commentCountsByFile, serverViewed]);

  const queryClient = useQueryClient();
  const resumingReview = useRef(false);
  const [pendingResume, setPendingResume] = useState<{
    patch: ReviewDiff;
    path: string | null;
    finish: (ok: boolean) => void;
  } | null>(null);

  useEffect(() => {
    if (!pendingResume || rawDiff !== pendingResume.patch) return;
    const frame = requestAnimationFrame(() => {
      if (pendingResume.path) {
        setActiveFile(pendingResume.path);
        diffViewRef.current?.scrollToFile(pendingResume.path);
      } else {
        mainRef.current?.scrollTo({ top: 0, behavior: 'instant' });
      }
      pendingResume.finish(true);
    });
    return () => {
      cancelAnimationFrame(frame);
      pendingResume.finish(false);
    };
  }, [pendingResume, rawDiff]);

  function pauseReview() {
    diffViewRef.current?.freezeScroll();
    const path = diffViewRef.current?.saveCurrentPosition();
    hiddenFile.current = positionKey && path ? { key: positionKey, path } : null;
  }

  async function resumeReview() {
    // Keep the draft on the exact patch the user selected until they finish it.
    if (pendingSelection) return true;
    if (resumingReview.current || changingDiff || !positionKey || !info || !rawDiff) return false;
    resumingReview.current = true;
    const saved = hiddenFile.current;
    setRefreshingDiff(true);
    try {
      const [summary, nextInfo] = await Promise.all([fetchDiffSummary(refParam, !hideWhitespace), fetchRepoInfo(refParam)]);
      if (nextInfo.branch !== info.branch || nextInfo.root !== info.root || nextInfo.hostname !== info.hostname) return false;
      const isLarge = summary.fileCount > summary.threshold;
      if (isLarge && !allowLargeDiff) return false;
      const [nextDiff, viewed] = await Promise.all([
        summary.diff ?? fetchDiff(hideWhitespace, refParam),
        summary.viewed ?? fetchViewedFiles(refParam).catch(() => undefined),
      ]);
      queryClient.setQueryData(['repo-info', refParam], nextInfo);
      const patch = queryClient.setQueryData(diffOptions(hideWhitespace, refParam).queryKey, nextDiff);
      if (!patch) return false;
      if (viewed) queryClient.setQueryData(viewedOptions(refParam).queryKey, viewed);
      resetStaleness();
      if (patch === rawDiff || (patch.revision && patch.revision === rawDiff.revision) || patch.files.length === 0) return true;
      const path = saved?.key === positionKey && patch.files.some(file => getFilePath(file) === saved.path) ? saved.path : null;
      return await new Promise<boolean>(resolve => {
        const timeout = setTimeout(() => resolve(false), RESUME_POSITION_TIMEOUT_MS);
        const finish = (ok: boolean) => {
          clearTimeout(timeout);
          resolve(ok);
        };
        setPendingResume({ patch, path, finish });
      });
    } finally {
      setPendingResume(null);
      setRefreshingDiff(false);
      resumingReview.current = false;
    }
  }

  const refreshRepoInfo = useCallback(() => {
    return queryClient.invalidateQueries({ queryKey: ['repo-info', refParam], exact: true }, { throwOnError: true });
  }, [queryClient, refParam]);

  const handleWhitespaceChange = useCallback(async (hide: boolean) => {
    if (changingDiff || hide === hideWhitespace) return;
    if (pendingSelection) return toast.error('Finish or cancel your comment before changing the diff.');
    setPendingWhitespace(hide);
    try {
      await refreshRepoInfo();
      await queryClient.invalidateQueries({
        queryKey: diffOptions(hide, refParam).queryKey,
        exact: true,
        refetchType: 'none',
      });
      setHideWhitespace(hide);
    } catch {
      setPendingWhitespace(null);
      toast.error('Failed to refresh diff');
    }
  }, [changingDiff, pendingSelection, hideWhitespace, queryClient, refParam, refreshRepoInfo]);

  const handleRevert = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['diff'] });
    queryClient.invalidateQueries({ queryKey: ['viewed'] });
  }, [queryClient]);

  const handleRefreshDiff = useCallback(async () => {
    if (changingDiff) return;
    if (pendingSelection) return toast.error('Finish or cancel your comment before refreshing.');
    setRefreshingDiff(true);
    try {
      await refreshDiffWithGate(refParam, async () => {
        await refreshRepoInfo();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['diff'] }, { throwOnError: true }),
          queryClient.invalidateQueries({ queryKey: ['viewed'] }),
        ]);
        resetStaleness();
      }, () => {
        const url = new URL(window.location.href);
        url.searchParams.delete('load');
        window.location.replace(`${url.pathname}${url.search}${url.hash}`);
      });
    } catch {
      toast.error('Failed to refresh diff');
    } finally {
      setRefreshingDiff(false);
    }
  }, [changingDiff, pendingSelection, queryClient, refParam, refreshRepoInfo, resetStaleness]);

  const handleScrollToThread = useCallback((threadId: string, filePath: string) => {
    const id = CSS.escape(threadId);
    if (missingThreads.some(t => t.id === threadId)) {
      missingFiles.current?.querySelector<HTMLButtonElement>(`[data-collapsed-threads~="${id}"]`)?.click();
      requestAnimationFrame(() => {
        missingFiles.current?.querySelector(`[data-thread-id="${id}"]`)?.scrollIntoView({ block: 'center' });
      });
      return;
    }
    setActiveFile(filePath);
    setCollapsedFiles((prev) => {
      if (!prev.has(filePath)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(filePath);
      return next;
    });
    diffViewRef.current?.scrollToThread(threadId, filePath);
  }, [missingThreads]);

  const handleSidebarCommentedFileClick = useCallback((path: string) => {
    const threadId = firstOpenThreadByFile.get(path);
    if (!threadId) {
      handleSidebarFileClick(path);
      return;
    }
    handleScrollToThread(threadId, path);
  }, [firstOpenThreadByFile, handleSidebarFileClick, handleScrollToThread]);

  if (error) {
    return (
      <div className="flex flex-col min-h-screen bg-bg text-text font-sans">
        <div className="flex flex-col items-center justify-center p-12 text-deleted text-center">
          <h2 className="text-xl mb-2">Failed to load diff</h2>
          <p className="text-text-secondary">{error}</p>
        </div>
      </div>
    );
  }

  const threadsLoading = reviewsEnabled && !threadsFetched;
  if (threadsLoading) {
    return <PageLoader />;
  }

  return (
    <LocalAgentReview saveComment={commentActions.saveComment} session={reviewsEnabled ? sessionId : null} threads={threads} hidden={hidden}>
    <LocalPullRequest.Provider value={publishedPr === githubDetails?.prUrl ? githubDetails : null}><div className="flex flex-col h-screen bg-bg text-text font-sans">
      <Toolbar
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        hideWhitespace={hideWhitespace}
        onHideWhitespaceChange={handleWhitespaceChange}
        theme={theme}
        onToggleTheme={toggleTheme}
        autoCollapse={autoCollapse}
        onToggleAutoCollapse={toggleAutoCollapse}
        onShowHelp={() => setShowHelp(true)}
        diff={diff || undefined}
        diffRef={refParam}
        threads={threads}
        commentsEnabled={reviewsEnabled}
        commentActions={commentActions}
        onDeleteAllComments={commentActions.deleteAllThreads}
        onScrollToThread={handleScrollToThread}
        repoName={info?.name || null}
        branch={info?.branch || null}
        description={info?.description || null}
        githubDetails={publishedPr ? null : githubDetails}
        sessionId={sessionId}
        onGitHubPulled={() => queryClient.invalidateQueries({ queryKey: ['threads'] })}
        searchQuery={search.searchQuery}
        onSearchQueryChange={search.setSearchQuery}
        searchMatchCount={search.searchMatches.length}
        searchCurrentIndex={search.searchIndex}
        onSearchNext={search.goToNextMatch}
        onSearchPrev={search.goToPrevMatch}
      />
      {isStale && <StaleDiffBanner onRefresh={handleRefreshDiff} />}
      {missingThreads.length > 0 && <div ref={missingFiles} className="max-h-[35vh] overflow-y-auto">
        <OrphanedThreads threads={missingThreads} actions={commentActions} showPath />
      </div>}
      <div className="flex flex-1 overflow-hidden">
        {diff.files.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2">
            <div className="text-added opacity-40 mb-1">
              <CheckCircleIcon />
            </div>
            <h2 className="text-base font-medium text-text-secondary">No changes found</h2>
            <p className="text-xs text-text-muted">There are no differences to display.</p>
          </div>
        ) : <Sidebar
          {...sidebarProps}
          files={diff.files}
          commentCountsByFile={commentCountsByFile}
          onCommentedFileClick={handleSidebarCommentedFileClick}
        />}
        {diff.files.length > 0 ? (
          <DiffView
            {...viewProps}
            diff={diff}
            viewMode={viewMode}
            theme={theme}
            positionKey={positionKey}
            renderFile={props => (
              <FileBlock
                {...props}
                baseRef={refParam}
                canRevert={canRevert && !pendingSelection}
                onRevert={handleRevert}
                threads={threads}
                commentsEnabled={reviewsEnabled && !changingDiff}
                commentActions={commentActions}
                onAddThread={handleAddThread}
                pendingSelection={pendingSelection}
                onPendingSelectionChange={setPendingSelection}
              />
            )}
          />
        ) : null}
      </div>
      {showHelp && <ShortcutModal onClose={() => setShowHelp(false)} />}
    </div></LocalPullRequest.Provider>
    </LocalAgentReview>
  );
}
