import { AgentReview, AgentAnswers, EarlierAnswers, useReviewAnswers, type Answer } from '../components/comments/pr-agent-review';
import { CommentRow } from '../components/comments/comment-form-row';
import { CommentDraftContext, useCommentDraftState } from '../components/comments/comment-drafts';
import { PrActions, LineConversation, ReviewContext, savedReceipt, type Receipt } from '../components/comments/pr-actions';
import type { CommentSide } from '../components/comments/types';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useContext } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useRouteError, useSearchParams } from 'react-router';
import { parseDiff, type DiffHunk, type DiffLine as Line } from '@diffity/parser';
import { PrThread as Thread } from '../components/comments/pr-thread';
import type { Route } from './+types/pr';
import { apiFetch } from '../lib/api';
import { DiffView, type DiffViewHandle } from '../components/diff/diff-view';
import { ChevronDownIcon } from '../components/icons/chevron-down-icon';
import { GitHubIcon } from '../components/icons/github-icon';
import { BranchBadge, DiffSummaryStats, ViewModeToggle } from '../components/layout/toolbar-controls';
import { StaleDiffBanner } from '../components/layout/stale-diff-banner';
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

import type { PublishedReview, PublishedReviewResponse, PublishedThread } from '@diffity/github';
import { useReviewHost } from '../hooks/use-review-host';
import { useAutoCollapse } from '../hooks/use-auto-collapse';
import { FileFrame, type FileFrameProps } from '../components/diff/file-block';
import { OptionsMenu } from '../components/layout/options-menu';

export { shouldRevalidate } from '../lib/view-mode';

async function fetchReview(pr: string, signal: AbortSignal, current?: PublishedReview): Promise<PublishedReview> {
  const params = new URLSearchParams({ pr });
  if (current) params.set('knownPatch', current.base + '..' + current.head);
  const next = await apiFetch<PublishedReviewResponse>('/api/github/published-review?' + params, { signal });
  if (next.patch !== null) return next;
  if (!current || next.url !== current.url || next.base !== current.base || next.head !== current.head) {
    throw new Error('The PR changed while refreshing. Try again.');
  }
  return { ...next, patch: current.patch, revision: current.revision };
}

export function clientLoader({ request }: Route.ClientLoaderArgs) {
  const pr = new URL(request.url).searchParams.get('pr') ?? '';
  return fetchReview(pr, request.signal);
}

function BackToCheckout() {
  const params = new URLSearchParams(useLocation().search);
  if (params.get('publishedReview') === '1') return null;
  params.delete('pr');
  return <Link className="mr-3 text-accent hover:underline" to={'/diff?' + params}>Back to checkout</Link>;
}

type Selection = { header: string; side: CommentSide; from: number; to: number; dragging: boolean };
type LineReceipt = { anchor: ReturnType<typeof selectedLines>; note: Receipt; replies?: Receipt[] };

function privateConversations(answers: Map<string, Answer> | undefined, revision: string) {
  const byFile = new Map<string, LineReceipt[]>();
  const earlier: LineReceipt[] = [];
  const roots = new Map<string, LineReceipt>();
  // The API returns newest first. A follow-up points to the first question, even on repeated selections.
  for (const answer of Array.from(answers?.values() ?? []).reverse()) {
    const anchor = answer.selection;
    if (!anchor) continue;
    const note = savedReceipt(answer);
    if (!note) continue;
    const parent = anchor.replyTo && roots.get(anchor.replyTo);
    if (parent) {
      (parent.replies ??= []).push(note);
      continue;
    }
    const entry = { anchor, note };
    roots.set(note.id, entry);
    if (anchor.revision && anchor.revision !== revision) earlier.push(entry);
    else {
      const notes = byFile.get(anchor.path) ?? [];
      notes.push(entry);
      byFile.set(anchor.path, notes);
    }
  }
  return { byFile, earlier };
}

function FileDiff(props: FileFrameProps & {
  saved?: LineReceipt[];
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
  const notesKey = ['pr-line-notes', review.url, review.revision, path];
  const storageKey = JSON.stringify(notesKey);
  // A file can unmount and remount while its agent request is in flight.
  const { data: localNotes = [] } = useQuery<LineReceipt[]>({
    queryKey: notesKey, queryFn: skipToken,
    initialData: () => {
      try { return JSON.parse(sessionStorage.getItem(storageKey) ?? '[]') as LineReceipt[]; } catch { return []; }
    },
  });
  // Keep receipts from older workspaces and sends that have not appeared in the answers query yet.
  const notes = useMemo(() => {
    const merged = new Map(localNotes.map(item => [item.note.id, item]));
    for (const item of props.saved ?? []) {
      const local = merged.get(item.note.id);
      const replies = new Map(item.replies?.map(reply => [reply.id, reply]));
      for (const reply of local?.replies ?? []) replies.set(reply.id, reply);
      merged.set(item.note.id, { ...item, note: local?.note ?? item.note, replies: [...replies.values()] });
    }
    return [...merged.values()];
  }, [props.saved, localNotes]);
  const notesByLine = useMemo(() => {
    const index = { old: new Map<number, LineReceipt[]>(), new: new Map<number, LineReceipt[]>() };
    for (const item of notes) {
      const { side, end } = item.anchor;
      const group = index[side].get(end) ?? [];
      group.push(item);
      index[side].set(end, group);
    }
    return index;
  }, [notes]);
  const selectionKey = storageKey + ':selection';
  const [selected, select] = useCommentDraftState<Selection | null>(selectionKey, null);
  const drafts = useContext(CommentDraftContext);
  const selection = drafts?.has(selectionKey) ? selected : null;
  const editor = useRef<HTMLTextAreaElement>(null);
  function updateNotes(update: (previous: LineReceipt[]) => LineReceipt[]) {
    const updated = queryClient.setQueryData<LineReceipt[]>(notesKey, previous => update(previous ?? notes));
    try { sessionStorage.setItem(storageKey, JSON.stringify(updated)); } catch {}
  }
  function startSelection(header: string, side: CommentSide, n: number, dragging = true) {
    // Keep the only editor for this file attached to the lines its draft refers to.
    if (drafts?.has('line:' + path + ':draft')) return editor.current?.focus();
    select({ header, side, from: n, to: n, dragging });
    if (!dragging) return;
    const drag = new AbortController();
    function finish() {
      drag.abort();
      select(s => s?.dragging ? { ...s, dragging: false } : s);
    }
    window.addEventListener('mouseup', finish, { capture: true, signal: drag.signal });
    window.addEventListener('blur', finish, { signal: drag.signal });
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
      onCommentClick: (n: number, side: CommentSide) => startSelection(hunk.header, side, n, false),
    };
    function after(line: Line) {
      const compose = selection && !selection.dragging && selection.header === hunk.header &&
        lineNumber(line, selection.side) === Math.max(selection.from, selection.to);
      const anchor = compose ? selectedLines(file, hunk, selection.side, selection.from, selection.to) : null;
      const left = line.oldLineNumber == null ? undefined : notesByLine.old.get(line.oldLineNumber);
      const right = line.newLineNumber == null ? undefined : notesByLine.new.get(line.newLineNumber);
      const receipts = left && right ? left.concat(right) : left ?? right;
      const threads = inline.get(line);
      if (!anchor && !receipts?.length && !threads) return null;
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
        {receipts?.map(({note, replies, anchor}) => (
          <CommentRow key={note.id} side={anchor.side} colSpan={mode === 'split' ? 2 : 4} viewMode={mode}>
            <div id={'private-' + note.id}><LineConversation note={note} replies={replies} lines={anchor} onReply={reply =>
              updateNotes(items => [...items.filter(item => item.note.id !== note.id),
                { anchor, note, replies: [...(replies ?? []), reply] }])} /></div>
          </CommentRow>
        ))}
        {anchor && <CommentRow side={anchor.side} colSpan={mode === 'split' ? 2 : 4} viewMode={mode}>
          <PrActions key={JSON.stringify([anchor.start, anchor.end, anchor.side])} lines={anchor} textareaRef={editor} onCancel={() => select(current => current === selection ? null : current)}
            onSent={note => {
              updateNotes(items => [...items, { anchor, note }]);
              select(current => current === selection ? null : current);
            }} />
        </CommentRow>}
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
      threadBadge={notes.length > 0 && (
        <button className="shrink-0 text-xs text-accent hover:underline" onClick={() => {
          if (props.collapsed) props.onToggleCollapse(path);
          if (!props.largeDiffExpanded) props.onExpandLargeDiff(path);
          requestAnimationFrame(() => document.getElementById('private-' + notes[0].note.id)?.scrollIntoView({ block: 'center' }));
        }}>{notes.length} private {notes.length === 1 ? 'conversation' : 'conversations'}</button>
      )}
      beforeRows={fileThreads && (
        <div className="border-t border-border px-3 py-2 [&>article]:max-w-3xl">
          {fileThreads.map(thread => <Thread key={thread.url} thread={thread} />)}
        </div>
      )}
      renderRows={tokens => file.hunks.map(hunk => renderHunk(hunk, tokens))}
    />
  );
}

function EarlierConversations({ revision }: { revision: string }) {
  const { url, enabled } = useContext(EarlierAnswers);
  const { data, error } = useReviewAnswers(url, enabled);
  const answers = useMemo(() => new Map(data?.answers.map(a => [a.thread, a])), [data]);
  const { earlier } = useMemo(() => privateConversations(answers, revision), [answers, revision]);
  if (!data) return <p role="status">{error ? 'Could not load private conversations.' : 'Loading private conversations…'}</p>;
  return <AgentAnswers value={answers}>
    {earlier.map(({ anchor, note, replies }) => (
      <div key={note.id} className="space-y-2 py-2">
        <p className="break-all text-sm text-text-secondary">Outdated · {anchor.path} · {anchor.side === 'old' ? 'L' : 'R'}{anchor.start}{anchor.end !== anchor.start && '–' + anchor.end}</p>
        <LineConversation note={note} replies={replies} lines={anchor} />
      </div>
    ))}
  </AgentAnswers>;
}

class RevisionConflict extends Error {}

export default function ReviewPage({ loaderData }: Route.ComponentProps) {
  const viewport = useRef<DiffViewHandle>(null);
  const { data: review, refetch, error, isFetching } = useQuery({
    queryKey: ['published-review', loaderData.url],
    initialData: loaderData, staleTime: Infinity, gcTime: 0,
    queryFn: async ({ signal }): Promise<PublishedReview> => {
      const next = await fetchReview(loaderData.url, signal, review);
      if (wouldDiscardDraft(next)) {
        if (next.revision !== review.revision) {
          throw new RevisionConflict('The code changed. Copy or cancel your draft before refreshing the PR.');
        }
        throw new Error('A conversation changed. Finish or cancel your reply before refreshing the PR.');
      }
      viewport.current?.savePendingPosition();
      return next;
    },
  });
  const drafts = useMemo(() => new Map<string, unknown>(), [review.url, review.revision]);
  function wouldDiscardDraft(next: PublishedReview): boolean {
    // A new revision remounts the entire diff, including files scrolled out of view.
    if (next.revision !== review.revision && [...drafts.keys()].some(key =>
      key.endsWith(':draft') || key.endsWith(':selection') || key.startsWith('quote:') ||
      key.startsWith('change:') || key.startsWith('suggestion:'))) return true;
    // A new reply can invalidate an edited suggestion even when the code is identical.
    return review.threads.some(thread => {
      const editing = drafts.has('suggestion:' + thread.url) || drafts.has('change:' + thread.url);
      if (!editing && !drafts.has('thread:' + thread.url + ':draft') && !drafts.has('quote:' + thread.url)) return false;
      const updated = next.threads.find(t => t.url === thread.url);
      if (!updated || (updated.isOutdated && updated.isResolved)) return true;
      return editing && (updated.version !== thread.version || updated.isResolved !== thread.isResolved ||
        updated.viewerCanReply !== thread.viewerCanReply);
    });
  }
  const hidden = useReviewHost(async () => {
    // Let Devspaces reveal the retained view while GitHub checks for updates.
    void refetch();
    return true;
  }, () => {
    viewport.current?.freezeScroll();
    viewport.current?.savePendingPosition();
  });
  const stale = isFetching ? 'refreshing' : error instanceof RevisionConflict ? 'revision' : error ? 'failed' : null;
  return <CommentDraftContext value={drafts}>
    {/* Keep tracking outstanding requests across pushes to the same PR. */}
    <AgentReview review={review} hidden={hidden} stale={stale} onAnswered={refetch} key={review.url}>
      <ReviewDiff key={review.revision} review={review} viewport={viewport} banner={
        isFetching ? (
          <span role="status" className="pointer-events-none absolute right-4 top-2 z-30 rounded bg-bg-secondary px-2 py-1 text-xs text-text-secondary">
            Refreshing…
          </span>
        ) : error && <StaleDiffBanner message={error.message} onRefresh={() => void refetch()} />
      } />
    </AgentReview>
  </CommentDraftContext>;
}

function ReviewDiff({ review, viewport, banner }: {
  review: PublishedReview; viewport: React.RefObject<DiffViewHandle | null>; banner: React.ReactNode;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { revision } = review;
  const diff = useMemo(() => {
    const parsed = parseDiff(review.patch, { includeBlobIds: true });
    return { ...parsed, revision, files: sortFilesByTree(parsed.files) };
  }, [review.patch, revision]);
  const { files } = diff;
  const { inline, fileThreads, commentCounts, openInlineFiles, conversation, earlier } = useMemo(() => placeThreads(files, review.threads), [files, review.threads]);
  const [openedConversation, setOpenedConversation] = useState(false);
  const [openedPrivate, setOpenedPrivate] = useState(false);
  const [openedEarlier, setOpenedEarlier] = useState(false);
  const answers = useContext(AgentAnswers);
  const privateNotes = useMemo(() => privateConversations(answers, revision), [answers, revision]);
  const { count: earlierCount } = useContext(EarlierAnswers);
  const conversationCount = conversation.length + earlier.length + earlierCount;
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

  return <ReviewContext.Provider value={review}><div className="flex h-screen flex-col bg-bg text-text">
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
    <div className="relative">{banner}</div>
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
          {earlierCount > 0 && <details open={openedPrivate} onToggle={e => setOpenedPrivate(e.currentTarget.open)}>
            <summary className="cursor-pointer py-2 font-medium">Earlier private conversations ({earlierCount})</summary>
            {openedPrivate && <EarlierConversations revision={revision} />}
          </details>}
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
            return <FileDiff {...props} prUrl={review.url} saved={privateNotes.byFile.get(path)} inline={inline} fileThreads={fileThreads.get(path)}
              forceRenderLargeDiff={props.forceRenderLargeDiff || openInlineFiles.has(path)} />;
          }}
        />
      ) : <p role="status" className="p-4">{review.fileCount ? 'GitHub did not provide any file patches.' : 'No changed files.'}</p>}</div>
    </div>
    {showHelp && <ShortcutModal onClose={() => setShowHelp(false)} />}
  </div></ReviewContext.Provider>;
}

export function ErrorBoundary() {
  const error = useRouteError();
  return <main className="p-6 text-text"><h1>Couldn’t load the pull request</h1>
    <p>{error instanceof Error ? error.message : 'Check your workspace GitHub access and try again.'}</p>
    <BackToCheckout />
    <button className="mt-3 text-accent" onClick={() => location.reload()}>Try again</button></main>;
}
