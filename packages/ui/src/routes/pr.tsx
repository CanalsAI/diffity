import { CommentDraftProvider } from '../components/comments/comment-drafts';
import { PrActions, PrivateReceipt, ReviewContext, type Receipt } from '../components/comments/pr-actions';
import type { CommentSide } from '../components/comments/types';
import { Fragment, useEffect, useMemo, useState, useRef, useContext } from 'react';
import { Link, useLocation, useRevalidator, useRouteError } from 'react-router';
import { parseDiff, type DiffFile, type DiffHunk, type DiffLine as Line } from '@diffity/parser';
import { PrThread as Thread } from '../components/comments/pr-thread';
import type { Route } from './+types/pr';
import { apiFetch } from '../lib/api';
import { DiffViewport, type DiffViewHandle } from '../components/diff/diff-view';
import { ChevronDownIcon } from '../components/icons/chevron-down-icon';
import { GitHubIcon } from '../components/icons/github-icon';
import { BranchBadge, DiffSummaryStats, ViewModeToggle } from '../components/layout/toolbar-controls';
import { Sidebar } from '../components/layout/sidebar';
import { ShortcutModal } from '../components/layout/shortcut-modal';
import { DiffSearchBar } from '../components/diff/diff-search-bar';
import { HunkHeader } from '../components/diff/hunk-header';
import { renderSplitRows } from '../components/diff/hunk-block-split';
import { useKeyboard } from '../hooks/use-keyboard';
import { useDiffSearch } from '../hooks/use-diff-search';
import { getViewMode, saveViewMode } from '../lib/view-mode';
import { requestHostClose, shouldRequestHostClose } from '../lib/embedding';
import { sortFilesByTree } from '../lib/file-tree';
import { getAutoCollapsedPaths, getFilePath, getLineBg, type ViewMode } from '../lib/diff-utils';
import { lineNumber, selectedLines, placeThreads } from '../lib/pr-review';
import { DiffLine } from '../components/diff/diff-line';
import { useTheme } from '../hooks/use-theme';
import { PrDiffTheme, usePrDiffTokens } from '../hooks/use-pr-diff-tokens';

import type { PublishedReview, PublishedThread } from '@diffity/github';
import { useReviewHost } from '../hooks/use-review-host';
import { useAutoCollapse } from '../hooks/use-auto-collapse';
import { getTotalLineCount, LARGE_DIFF_LINE_THRESHOLD } from '../components/diff/file-block';
import { OptionsMenu } from '../components/layout/options-menu';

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

type Selection = { hunk: DiffHunk; side: CommentSide; from: number; to: number; dragging: boolean };
type LineReceipt = { anchor: ReturnType<typeof selectedLines>; note: Receipt };

function FileDiff({ file, prUrl, inline, fileThreads, mode, collapsed, viewed, onViewed, onCollapse, expanded, onExpand }: {
  file: DiffFile; prUrl: string; fileThreads?: PublishedThread[]; inline: Map<Line, PublishedThread[]>; mode: ViewMode; collapsed: boolean;
  expanded: boolean; onExpand: () => void;
  viewed: boolean; onViewed: (value: boolean) => void; onCollapse: () => void;
}) {
  const path = getFilePath(file);
  const review = useContext(ReviewContext)!;
  const storageKey = JSON.stringify(['pr-line-notes', review.url, review.base, review.head, path]);
  const [notes, setNotes] = useState<LineReceipt[]>(() => {
    try { return JSON.parse(sessionStorage.getItem(storageKey) ?? '[]'); } catch { return []; }
  });
  const [selection, select] = useState<Selection | null>(null);
  const totalLines = getTotalLineCount(file);
  const large = totalLines >= LARGE_DIFF_LINE_THRESHOLD && !expanded;
  const tokens = usePrDiffTokens(file.hunks, collapsed || large ? null : path, prUrl, file.oldBlob);
  useEffect(() => {
    if (!selection?.dragging) return;
    const finish = () => select(s => s && { ...s, dragging: false });
    window.addEventListener('mouseup', finish);
    return () => window.removeEventListener('mouseup', finish);
  }, [selection?.dragging]);
  function renderHunk(hunk: DiffHunk) {
    const inRange = (n: number, side: CommentSide) => selection?.hunk === hunk && side === selection.side &&
      n >= Math.min(selection.from, selection.to) && n <= Math.max(selection.from, selection.to);
    const handlers = {
      isLineSelected: inRange,
      onLineMouseDown: (n: number, side: CommentSide) => select({ hunk, side, from: n, to: n, dragging: true }),
      onLineMouseEnter: (n: number, side: CommentSide) => select(s => s?.dragging && s.hunk === hunk && s.side === side ? { ...s, to: n } : s),
      onCommentClick: (n: number, side: CommentSide) => select({ hunk, side, from: n, to: n, dragging: false }),
    };
    function after(line: Line) {
      const compose = selection && !selection.dragging && selection.hunk === hunk &&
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
          syntaxTokens={tokens.get(line.type + '-' + (line.newLineNumber ?? line.oldLineNumber))} />{after(line)}</Fragment>;
      })}
    </tbody>;
  }
  return <section data-large-diff-expanded={expanded && !collapsed ? '' : undefined} id={'file-' + encodeURIComponent(path)} className="mx-4 my-3 overflow-clip rounded border border-border">
    <h2 className="sticky top-0 z-10 flex items-center gap-2 bg-bg-secondary px-3 py-2 font-mono text-sm">
      <button aria-expanded={!collapsed} onClick={onCollapse}>{collapsed ? '▸' : '▾'} {path}</button>{' '}
      <span className="text-added">+{file.additions}</span> <span className="text-deleted">−{file.deletions}</span>
      <label className="ml-auto flex items-center gap-1 font-sans text-xs"><input type="checkbox" checked={viewed}
        onChange={e => onViewed(e.target.checked)} /> Viewed</label>
    </h2>
    {!collapsed && fileThreads && <div className="border-t border-border px-3 py-2 [&>article]:max-w-3xl">
      {fileThreads.map(thread => <Thread key={thread.url} thread={thread} />)}
    </div>}
    {!collapsed && (large ? <button onClick={onExpand} className="w-full p-4 text-sm text-accent">Load diff ({totalLines} lines)</button>
      : !file.hunks.length ? <p className="p-3 text-sm text-text-secondary">{file.isBinary ? 'Binary file' : file.status}</p>
      : <table className={'w-full border-collapse ' + (mode === 'split' ? 'table-fixed' : '')}>
          {mode === 'split' && <colgroup><col className="w-12" /><col /><col className="w-12" /><col /></colgroup>}
          {file.hunks.map(renderHunk)}</table>)}
  </section>;
}

function updatePaths(previous: Set<string>, paths: string[], add: boolean) {
  const next = new Set(previous);
  for (const path of paths) { if (add) next.add(path); else next.delete(path); }
  return next;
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
  const [active, setActive] = useState(files.length ? getFilePath(files[0]) : null);
  const viewedKey = 'diffity:pr-viewed:' + review.url;
  const [viewed, setViewed] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(viewedKey) ?? 'null');
      if (saved?.revision === revision && Array.isArray(saved.paths)) return new Set<string>(saved.paths);
    } catch {}
    return new Set<string>();
  });
  useEffect(() => {
    try { localStorage.setItem(viewedKey, JSON.stringify({ revision, paths: [...viewed] })); } catch {}
  }, [viewedKey, revision, viewed]);
  const { theme, toggleTheme } = useTheme();
  const { autoCollapse } = useAutoCollapse();
  const [collapsed, setCollapsed] = useState(() => {
    const paths = autoCollapse ? getAutoCollapsedPaths(files) : new Set<string>();
    for (const path of commentCounts.keys()) paths.delete(path);
    return paths;
  });
  const [mode, setMode] = useState(() => getViewMode(new URLSearchParams(searchParams).get('view')));
  const [help, setHelp] = useState(false);
  const search = useDiffSearch(diff, viewport, setCollapsed);
  function navigate(path: string) {
    setActive(path);
    viewport.current?.scrollToFile(path);
  }
  function nextFile(direction: number) {
    const index = files.findIndex(file => getFilePath(file) === active);
    const file = files[Math.min(files.length - 1, Math.max(0, index + direction))];
    if (file) navigate(getFilePath(file));
  }
  function nextHunk(direction: number) {
    const headers = Array.from(document.querySelectorAll('main tbody > tr:first-child'));
    const main = document.querySelector('main');
    if (!main) return;
    const top = main.getBoundingClientRect().top;
    const next = direction > 0 ? headers.find(el => el.getBoundingClientRect().top > top + 55)
      : headers.reverse().find(el => el.getBoundingClientRect().top < top + 25);
    if (next) main.scrollBy({ top: next.getBoundingClientRect().top - top - 40 });
    else nextFile(direction);
  }
  const changeMode = (value: ViewMode) => { setMode(value); saveViewMode(value); };
  const toggle = (path: string) => setCollapsed(v => updatePaths(v, [path], !v.has(path)));
  useKeyboard({
    onNextFile: () => nextFile(1), onPrevFile: () => nextFile(-1),
    onNextHunk: () => nextHunk(1), onPrevHunk: () => nextHunk(-1),
    onUnifiedView: () => changeMode('unified'), onSplitView: () => changeMode('split'),
    onToggleCollapse: () => active && toggle(active),
    onCollapseAll: () => setCollapsed(v => v.size === files.length ? new Set() : new Set(files.map(getFilePath))),
    onToggleReviewed: () => active && setViewed(v => updatePaths(v, [active], !v.has(active))),
    onFindInDiff: search.focusDiffSearch,
    onFocusSearch: () => document.querySelector<HTMLInputElement>('[placeholder="Filter files..."]')?.focus(),
    onShowHelp: () => setHelp(true),
    onEscape: event => {
      if (help) setHelp(false);
      else if (window.parent !== window && shouldRequestHostClose(event.defaultPrevented, !!document.querySelector('dialog[open]'))) {
        viewport.current?.freezeScroll();
        viewport.current?.savePendingPosition();
        requestHostClose();
      }
    },
  });
  return <CommentDraftProvider><ReviewContext.Provider value={review}><PrDiffTheme.Provider value={theme}><div className="flex h-screen flex-col bg-bg text-text">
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
    {files.length !== review.fileCount && <p className="px-4 py-1 text-sm">Showing {files.length} of {review.fileCount} changed files. <a href={review.url + '/files'} className="text-accent">View on GitHub</a></p>}
    <div className="grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
      {!!files.length && <div className="col-start-1 row-start-2 flex min-h-0 sm:row-span-2 sm:row-start-1"><Sidebar files={files} activeFile={active} reviewedFiles={viewed} commentCountsByFile={commentCounts}
        onFileClick={navigate} onReviewedChangeMany={(paths, add) => setViewed(v => updatePaths(v, paths, add))}
        onCommentedFileClick={path => {
          setActive(path);
          setCollapsed(v => updatePaths(v, [path], false));
          viewport.current?.scrollToThread(null, path);
        }} /></div>}
      <details onToggle={e => setOpenedConversation(e.currentTarget.open)} className="group/conversation col-span-2 row-start-1 max-h-[45vh] overflow-auto border-b border-border sm:col-span-1 sm:col-start-2">
        <summary className="sticky top-0 z-10 flex min-h-11 cursor-pointer list-none items-center gap-2 bg-bg px-4 text-base font-semibold hover:bg-hover [&::-webkit-details-marker]:hidden">
          <ChevronDownIcon className="size-5 shrink-0 -rotate-90 group-open/conversation:rotate-0" />
          Conversation ({conversationCount})
        </summary>
        {openedConversation && <div className="space-y-2 px-4 pb-3">
          <PrActions />
          {conversation.map(thread => <Thread key={thread.url} thread={thread} showHunk />)}
          {earlier.length > 0 && <details onToggle={e => { if (e.currentTarget.open) setOpenedEarlier(true); }}>
            <summary className="cursor-pointer py-2 font-medium">Earlier inline comments ({earlier.length})</summary>
            {openedEarlier && earlier.map(thread => <Thread key={thread.url} thread={thread} showHunk />)}
          </details>}
        </div>}
      </details>
      <div className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col">{files.length ? <DiffViewport diff={diff} viewMode={mode} handle={viewport}
        positionKey={'diffity-position:pr:' + review.url} onRestoreOpenFile={path => setCollapsed(v => updatePaths(v, [path], false))} collapsedFiles={collapsed} onActiveFileChange={setActive}
        searchMatches={search.searchMatches} currentSearchMatchId={search.currentMatchId}
        searchActive={!!search.debouncedSearchQuery} renderFile={(file, { expanded, onExpand }) => {
          const path = getFilePath(file);
          return <FileDiff prUrl={review.url} expanded={expanded || search.searchExpandFile === path || openInlineFiles.has(path)} onExpand={() => onExpand(path)} file={file} inline={inline} fileThreads={fileThreads.get(path)} mode={mode} collapsed={collapsed.has(path)} viewed={viewed.has(path)}
            onViewed={value => setViewed(v => updatePaths(v, [path], value))} onCollapse={() => toggle(path)} />;
        }} /> : <p role="status" className="p-4">No changed files.</p>}</div>
    </div>
    {help && <ShortcutModal onClose={() => setHelp(false)} />}
  </div></PrDiffTheme.Provider></ReviewContext.Provider></CommentDraftProvider>;
}

export function ErrorBoundary() {
  const error = useRouteError();
  return <main className="p-6 text-text"><h1>Couldn’t load the pull request</h1>
    <p>{error instanceof Error ? error.message : 'Check your workspace GitHub access and try again.'}</p>
    <BackToCheckout />
    <button className="mt-3 text-accent" onClick={() => location.reload()}>Try again</button></main>;
}
