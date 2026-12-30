import { FinishReview, ReviewSummaryProvider } from '../components/comments/finish-review';
import { DraftCard, DraftsUrl, Discussion, EarlierDraftCard, EarlierDrafts, useReviewDrafts, type LineReceipt } from '../components/comments/review-drafts';
import { toast } from 'sonner';
import { AgentProgress, OpenAgent } from '../components/comments/agent-actions';
import { reviewHistoryOnly, sendAgent, UnconfirmedDelivery } from '../lib/pr-agent';
import { AgentReview, AgentAnswers, ReviewStale, type Answer } from '../components/comments/pr-agent-review';
import { CommentRow } from '../components/comments/comment-form-row';
import { CommentDraftContext, useCommentDraftState } from '../components/comments/comment-drafts';
import { PrActions, PrivateConversation, ReviewContext, savedReceipt } from '../components/comments/pr-actions';
import { GENERAL_THREAD_FILE_PATH, type CommentSide } from '../components/comments/types';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useContext } from 'react';
import { type QueryClient, skipToken, useMutation, useQueries, useQuery, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { Link, useLocation, useRouteError, useSearchParams } from 'react-router';
import { parseDiff, type DiffFile, type DiffHunk, type DiffLine as Line } from '@diffity/parser';
import { PrThread as Thread } from '../components/comments/pr-thread';
import type { Route } from './+types/pr';
import { apiFetch } from '../lib/api';
import { DiffView, type DiffViewHandle } from '../components/diff/diff-view';
import { ChevronDownIcon } from '../components/icons/chevron-down-icon';
import { ProgressLabel } from '../components/icons/spinner';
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
import { lineNumber, selectedLines, placeThreads, matchEarlierDrafts, verifyMoves, type PreviousDraft } from '../lib/pr-review';
import { DiffLine } from '../components/diff/diff-line';
import { useTheme } from '../hooks/use-theme';

import type { EarlierDraft, PublishedReview, PublishedReviewResponse, PublishedThread, ReviewDraft } from '@diffity/github';
import { reviewHost, useReviewHost } from '../hooks/use-review-host';
import { useAutoCollapse } from '../hooks/use-auto-collapse';
import { FileFrame, type FileFrameProps } from '../components/diff/file-block';
import { OptionsMenu } from '../components/layout/options-menu';

export { shouldRevalidate } from '../lib/view-mode';

async function fetchReview(pr: string, signal: AbortSignal, current?: PublishedReview, check = false): Promise<PublishedReview> {
  const params = new URLSearchParams({ pr });
  if (check) params.set('check', '1');
  if (current) params.set('knownPatch', current.base + '..' + current.head);
  const next = await apiFetch<PublishedReviewResponse>('/api/github/published-review?' + params, { signal });
  if (next.patch !== null) return next;
  if (!current || next.url !== current.url || next.base !== current.base || next.head !== current.head) {
    throw new Error('The PR changed while refreshing. Try again.');
  }
  return { ...next, patch: current.patch, revision: current.revision };
}

function pinRevision(pr: string, kind: 'commit' | 'release', revision: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ pr, [kind]: revision });
  return apiFetch<{ updated?: boolean }>('/api/github/published-review?' + params, signal ? { signal } : undefined);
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

function privateConversations(reviewing: boolean, answers?: Map<string, Answer>) {
  const byFile = new Map<string, LineReceipt[]>();
  const roots = new Map<string, LineReceipt>();
  for (const answer of Array.from(answers?.values() ?? []).reverse()) {
    const anchor = answer.selection;
    if (!anchor || (anchor.reviewer && !reviewing)) continue;
    const note = savedReceipt(answer);
    if (!note) continue;
    const parent = anchor.replyTo && roots.get(anchor.replyTo);
    if (parent) {
      (parent.replies ??= []).push(note);
    } else {
      const entry = { anchor, note };
      roots.set(note.id, entry);
      const key = anchor.reviewer?.finding?.id ?? anchor.reviewer?.threadUrl ?? anchor.path;
      const notes = byFile.get(key) ?? [];
      notes.push(entry);
      byFile.set(key, notes);
    }
  }
  return byFile;
}

async function publishedOldLines(queryClient: QueryClient, prUrl: string, file: DiffFile) {
  const blob = file.oldBlob ?? file.newBlob;
  if (!blob) return null;
  const lines = await queryClient.ensureQueryData({
    queryKey: ['published-blob', prUrl, blob],
    staleTime: Infinity,
    queryFn: ({ signal }) => apiFetch<string[] | null>(
      '/api/github/published-review?' + new URLSearchParams({ pr: prUrl, blob }), { signal }),
  });
  return lines && !file.oldBlob ? restoreOldLines(file.hunks, lines) : lines;
}

function useEarlierDrafts(files: DiffFile[], review: PublishedReview, drafts: EarlierDraft[] | undefined, hidden: boolean) {
  const client = useQueryClient();
  const { previous, moves } = useMemo(() => matchEarlierDrafts(files, drafts ?? []), [files, drafts]);
  const groups = Array.from(moves);
  const checked = useQueries({
    queries: groups.map(([file, group]) => ({
      queryKey: ['draft-moves', review.url, review.revision, group.map(d => d.id)],
      enabled: !hidden, retry: 1,
      queryFn: async () => verifyMoves(file, group, await publishedOldLines(client, review.url, file)),
    })),
    combine: results => results.flatMap((result, i) => {
      if (result.data) return result.data;
      if (!result.isError || result.isFetching) return [];
      return groups[i][1].map(({ id }) => ({ id, current: undefined, retry: result.refetch }));
    }),
  });
  return useMemo(() => {
    if (!drafts) return undefined;
    if (!checked.length) return previous;
    const positions = new Map(checked.map(position => [position.id, position]));
    return previous.map(d => positions.has(d.id) ? { ...d, ...positions.get(d.id), checking: false } : d);
  }, [drafts, previous, checked]);
}

function FileDiff(props: FileFrameProps & {
  privateNotes: Map<string, LineReceipt[]>;
  prUrl: string;
  inline: Map<Line, PublishedThread[]>;
  inlineDrafts: Map<Line, (ReviewDraft | PreviousDraft)[]>;
  fileThreads?: PublishedThread[];
}) {
  const { file, prUrl, viewMode: mode, inline, fileThreads, inlineDrafts } = props;
  const reviewing = !!useContext(DraftsUrl);
  const queryClient = useQueryClient();
  const loadOldLines = useCallback(() => publishedOldLines(queryClient, prUrl, file), [queryClient, prUrl, file]);
  const path = getFilePath(file);
  const review = useContext(ReviewContext)!;
  const saved = props.privateNotes.get(path);
  const notesKey = [reviewing ? 'reviewer-line-notes' : 'pr-line-notes', review.url, review.revision, path];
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
    for (const item of saved ?? []) {
      const local = merged.get(item.note.id);
      const replies = new Map(item.replies?.map(reply => [reply.id, reply]));
      for (const reply of local?.replies ?? []) replies.set(reply.id, reply);
      merged.set(item.note.id, { ...item, note: local?.note ?? item.note, replies: [...replies.values()] });
    }
    return [...merged.values()];
  }, [saved, localNotes]);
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
    if (drafts?.has('line:' + path + ':draft') || drafts?.has('line:' + path + ':asking')) return editor.current?.focus();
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
      const findings = inlineDrafts.get(line);
      if (!anchor && !receipts?.length && !threads && !findings) return null;
      return <Fragment key={line.oldLineNumber + ':' + line.newLineNumber}>{threads?.map(thread => {
        const split = mode === 'split';
        const background = getLineBg(line.type);
        return <tr key={thread.url}>
          {split && thread.diffSide !== 'LEFT' && <td colSpan={2} />}
          <td colSpan={split ? 1 : 2} className={background + ' border-r border-border-muted'} />
          <td colSpan={split ? 1 : 2} className={background + ' px-3 py-2 [&>article]:max-w-3xl'}>
            <Thread thread={thread} notes={props.privateNotes.get(thread.url)} />
          </td>
          {split && thread.diffSide === 'LEFT' && <td colSpan={2} />}
        </tr>;
      })}
        {findings?.map(draft => <CommentRow key={draft.id} side={draft.anchor!.side} colSpan={mode === 'split' ? 2 : 4} viewMode={mode}>
          {'head' in draft ? <EarlierDraftCard draft={draft} /> :
            <DraftCard draft={draft} notes={props.privateNotes.get(draft.id)}
              lines={selectedLines(file, hunk, draft.anchor!.side, draft.anchor!.start, draft.anchor!.end)} />}
        </CommentRow>)}
        {receipts?.map(({note, replies, anchor}) => (
          <CommentRow key={note.id} side={anchor.side} colSpan={mode === 'split' ? 2 : 4} viewMode={mode}>
            <div id={'private-' + note.id}>{reviewing ? <Discussion notes={[{ anchor, note, replies }]} /> :
              <PrivateConversation note={note} replies={replies} lines={anchor} onReply={reply =>
              updateNotes(items => [...items.filter(item => item.note.id !== note.id),
                { anchor, note, replies: [...(replies ?? []), reply] }])} />}</div>
          </CommentRow>
        ))}
        {anchor && <CommentRow side={anchor.side} colSpan={mode === 'split' ? 2 : 4} viewMode={mode}>
          {reviewing ? <DraftCard key={JSON.stringify([anchor.start, anchor.end, anchor.side])} lines={anchor}
            textareaRef={editor} onCancel={() => select(current => current === selection ? null : current)} />
          : <PrActions key={JSON.stringify([anchor.start, anchor.end, anchor.side])} lines={anchor} textareaRef={editor} onCancel={() => select(current => current === selection ? null : current)}
            onSent={note => {
              updateNotes(items => [...items, { anchor, note }]);
              select(current => current === selection ? null : current);
            }} />}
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
          {fileThreads.map(thread => <Thread key={thread.url} thread={thread} notes={props.privateNotes.get(thread.url)} />)}
        </div>
      )}
      renderRows={tokens => file.hunks.map(hunk => renderHunk(hunk, tokens))}
    />
  );
}

function hasDraft(drafts: Map<string, unknown>) {
  return [...drafts.keys()].some(key => key.endsWith(':draft') || key.endsWith(':selection') ||
    key.startsWith('quote:') || key.startsWith('change:') || key.startsWith('suggestion:'));
}

function MergeConflict({ review, canResolve, resolution, refresh }: {
  review: PublishedReview;
  canResolve: boolean;
  resolution: UseMutationResult<'sent' | 'queued', Error, PublishedReview>;
  refresh?: (options: { cancelRefetch: boolean }) => void;
}) {
  const stale = useContext(ReviewStale);
  const { mutate, isPending, data: delivery, error, variables: requested } = resolution;
  const uncertain = error instanceof UnconfirmedDelivery;
  const checking = review.mergeable === 'UNKNOWN';
  const waiting = !!delivery || uncertain;
  const failed = stale === 'failed' || stale === 'revision';

  // GitHub computes mergeability asynchronously. Plain agent messages have no completion callback.
  useEffect(() => {
    if (!refresh || failed || (!checking && !waiting)) return;
    let delay = checking ? 3000 : 30_000;
    const poll = () => {
      if (!document.hidden) refresh({ cancelRefetch: false });
      delay = Math.min(delay * 2, 60_000);
      timer = window.setTimeout(poll, delay);
    };
    let timer = window.setTimeout(poll, delay);
    return () => window.clearTimeout(timer);
  }, [refresh, failed, checking, waiting, review.base]);

  if (checking && !waiting) return null;
  // The PR may have resolved and conflicted again between refreshes.
  const changed = requested && (requested.head !== review.head || requested.base !== review.base);
  const agent = canResolve && reviewHost() && !reviewHistoryOnly() && new URLSearchParams(location.search).get('workspaceAgent') === '1';
  return <div role="status" className="flex min-h-11 min-w-0 items-center justify-between gap-2.5 border-t border-deleted/45 bg-deleted/8 px-4 py-1 font-sans text-xs @lg:border-t-0 @lg:border-l">
    <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium whitespace-nowrap text-deleted">
      <svg className="size-4 shrink-0" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z" />
      </svg>
      {checking ? 'Checking' : 'Conflicts with'} <code className="max-w-48 truncate text-xs font-semibold" title={review.baseBranch}>{review.baseBranch}</code>
    </span>
    {agent && (waiting ? <span className="flex max-w-32 shrink-0 flex-wrap items-center justify-end gap-x-2">
      <span>{uncertain ? 'Delivery unconfirmed' : delivery === 'queued' ? 'Queued' : 'Sent'}</span> <OpenAgent />
      {changed && !checking && <button disabled={!!stale} onClick={() => mutate(review)}
        title="The PR or base changed. Check the agent before sending another resolution request."
        className="cursor-pointer text-accent hover:underline disabled:opacity-50">Send again</button>}
    </span> : <button disabled={isPending || !!stale} onClick={() => mutate(review)}
      title="Ask the agent to resolve conflicts, run checks, then commit and push to the PR branch"
      className="shrink-0 cursor-pointer rounded-md border border-border bg-bg px-2.5 py-1 font-medium hover:bg-bg-secondary disabled:opacity-50">
      {isPending ? 'Sending…' : 'Resolve with agent'}
    </button>)}
  </div>;
}

class RevisionConflict extends Error {}

export default function ReviewPage({ loaderData }: Route.ComponentProps) {
  const viewport = useRef<DiffViewHandle>(null);
  const client = useQueryClient();
  const [changed, setChanged] = useState(false);
  const { data: review, refetch, error, isFetching } = useQuery({
    queryKey: ['published-review', loaderData.url],
    initialData: loaderData, staleTime: Infinity, gcTime: 0,
    queryFn: async ({ signal }): Promise<PublishedReview> => {
      // Always check first. An editor opened while GitHub is loading must keep
      // saving against the revision on screen, so this request cannot pin a new one.
      const next = await fetchReview(loaderData.url, signal, review, true);
      const switching = next.revision !== review.revision;
      if (switching && hasOpenEditor()) {
        throw new RevisionConflict('The code changed. Finish or cancel your draft before refreshing the PR.');
      }
      if (wouldDiscardDraft(next)) {
        throw new Error('A conversation changed. Finish or cancel your reply before refreshing the PR.');
      }
      if (switching) {
        const { updated } = await pinRevision(loaderData.url, 'commit', next.revision, signal);
        if (hasOpenEditor()) {
          if (updated) await pinRevision(loaderData.url, 'release', review.revision);
          throw new RevisionConflict('The code changed. Finish or cancel your draft before refreshing the PR.');
        }
      }
      viewport.current?.savePendingPosition();
      if (!signal.aborted) setChanged(false);
      return next;
    },
  });
  const drafts = useMemo(() => new Map<string, unknown>(), [review.url, review.revision]);
  function hasOpenEditor() {
    return hasDraft(drafts) || !!document.querySelector('#finish-review[open]');
  }
  function wouldDiscardDraft(next: PublishedReview): boolean {
    // A new reply can invalidate an edited suggestion even when the code is identical.
    return review.threads.some(thread => {
      const editing = [...drafts.keys()].some(key => key.startsWith('follow-up:' + thread.url + ':') && key.endsWith(':draft')) ||
        drafts.has('suggestion:' + thread.url) || drafts.has('change:' + thread.url) || drafts.has('ask:' + thread.url + ':draft');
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
  // Keep background checks independent of foreground refreshes and their disabled controls.
  useEffect(() => {
    if (hidden || changed || isFetching || error || review.state !== 'OPEN') return;
    const controller = new AbortController();
    const key = ['published-review', loaderData.url];
    async function check() {
      try {
        if (document.hidden) return;
        const next = await fetchReview(loaderData.url, controller.signal, review, true);
        if (controller.signal.aborted || client.isFetching({ queryKey: key }) || client.getQueryData(key) !== review) return;
        if (next.revision !== review.revision || next.state !== review.state) setChanged(true);
        else if (!wouldDiscardDraft(next)) client.setQueryData(key, next);
      } catch {
        // A transient polling failure should not interrupt an open review.
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(check, 10_000);
      }
    }
    let timer = window.setTimeout(check, 10_000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [client, loaderData.url, review, hidden, changed, isFetching, error]);

  const stale = isFetching ? 'refreshing' : changed || error instanceof RevisionConflict ? 'revision' : error ? 'failed' : null;
  const conflict = review.mergeable === 'UNKNOWN' || review.mergeable === 'CONFLICTING';
  const resolution = useMutation({
    mutationKey: ['resolve-conflicts', review.url, conflict ? review.baseBranch : null],
    mutationFn: (review: PublishedReview) => sendAgent(review,
      `Resolve the merge conflicts in ${review.url}. Preserve the intent of both branches. If anything is ambiguous, ask me before proceeding. Run the relevant checks, then commit and push the resolution to the PR branch.`),
    onError: error => { toast.error(error.message); },
  });
  return <ReviewSummaryProvider key={review.url}><CommentDraftContext value={drafts}>
    {/* Keep tracking outstanding requests across pushes to the same PR. */}
    <AgentReview review={review} hidden={hidden} stale={stale} onAnswered={refetch}>
      <ReviewDiff hidden={hidden} key={review.revision} review={review} viewport={viewport} onChanged={() => setChanged(true)}
        conflict={conflict && <MergeConflict review={review} canResolve={review.viewerDidAuthor}
          resolution={resolution} refresh={hidden ? undefined : refetch} />}
        banner={isFetching ? (
          <span role="status" className="pointer-events-none absolute right-4 top-2 z-30 rounded bg-bg-secondary px-2 py-1 text-xs text-text-secondary">
            <ProgressLabel>Refreshing…</ProgressLabel>
          </span>
        ) : (changed || error) && <StaleDiffBanner message={error?.message ?? 'This PR has changed'} onRefresh={() => void refetch()} />
      } />
    </AgentReview>
  </CommentDraftContext></ReviewSummaryProvider>;
}

function ReviewDiff({ review, viewport, banner, conflict, hidden, onChanged }: {
  onChanged: () => void;
  hidden: boolean;
  conflict: React.ReactNode;
  review: PublishedReview; viewport: React.RefObject<DiffViewHandle | null>; banner: React.ReactNode;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const reviewing = !review.viewerDidAuthor;
  const drafts = useContext(CommentDraftContext);
  const { revision } = review;
  const diff = useMemo(() => {
    const parsed = parseDiff(review.patch, { includeBlobIds: true });
    return { ...parsed, revision, files: sortFilesByTree(parsed.files) };
  }, [review.patch, revision]);
  const { files } = diff;
  const { url, data, error } = useReviewDrafts(review, reviewing, hidden);
  const history = useQuery({
    queryKey: [url, 'earlier', data?.earlierCount],
    enabled: !!url && !!data?.earlierCount && !hidden,
    queryFn: ({ signal }) => apiFetch<EarlierDraft[]>(url + '&earlier=1', { signal }),
  });
  const previous = useEarlierDrafts(files, review, reviewing && data?.earlierCount ? history.data : undefined, hidden);
  const earlierDismissed = previous?.filter(d => d.status === 'dismissed').length ?? 0;
  const { inline, inlineDrafts, generalDrafts, dismissed, fileThreads, commentCounts, openInlineFiles, conversation, earlier } =
    useMemo(() => placeThreads(files, review.threads, data?.drafts, previous), [files, review.threads, data?.drafts, previous]);
  const answers = useContext(AgentAnswers);
  const privateNotes = useMemo(() => privateConversations(reviewing, answers), [answers, reviewing]);
  const archived = useMemo(() => {
    if (!data) return [];
    const visible = new Set(data.drafts.map(draft => draft.id));
    return [...privateNotes.values()].flat().filter(({ anchor }) => {
      const finding = anchor.reviewer?.finding;
      return finding && !visible.has(finding.id);
    });
  }, [privateNotes, data]);
  const conversationPanel = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<'closed' | 'open' | 'history'>('closed');
  const openedConversation = panel !== 'closed';
  const showHistory = panel === 'history';
  const [openedEarlier, setOpenedEarlier] = useState(false);
  const questions = privateNotes.get(GENERAL_THREAD_FILE_PATH);
  const conversationCount = conversation.length + earlier.length + generalDrafts.length + archived.length + (questions?.length ?? 0);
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
  // Moved earlier drafts stay unmatched until blob checks finish. Hold the one-shot
  // expand until then, or files that only contain those drafts stay collapsed.
  const earlierLoading = !!data?.earlierCount && !history.error && (!previous || previous.some(draft => draft.checking));
  const { sidebarProps, viewProps, search, showHelp, setShowHelp } = useDiffControls({
    diff, diffViewRef: viewport, autoCollapse, setViewMode: changeMode, initialViewed,
    filesWithComments: commentCounts, commentsLoading: reviewing && !error && (!data || earlierLoading),
  });
  function jumpToThread(path: string, id: string | null = null) {
    if (id) setPanel('closed');
    viewProps.onActiveFileChange(path);
    viewProps.onRestoreOpenFile(path);
    viewport.current?.scrollToThread(id, path);
  }
  function viewSuggestion(draft: ReviewDraft) {
    if (draft.anchor && !generalDrafts.includes(draft)) return jumpToThread(draft.anchor.path, draft.id);
    setPanel('open');
    requestAnimationFrame(() => {
      const card = conversationPanel.current?.querySelector(`[data-thread-id="${CSS.escape(draft.id)}"]`);
      card?.scrollIntoView({ block: 'center' });
      card?.classList.add('flash-thread');
    });
  }
  const { reviewedFiles } = sidebarProps;
  useEffect(() => {
    try { localStorage.setItem(viewedKey, JSON.stringify({ revision, paths: [...reviewedFiles] })); } catch {}
  }, [viewedKey, revision, reviewedFiles]);

  return <ReviewContext.Provider value={review}><DraftsUrl value={url}><div className="flex h-screen flex-col bg-bg text-text">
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
    {error && <p role="alert" className="px-4 py-1 text-sm text-deleted">{error.message}</p>}
    {files.length !== review.fileCount && <p className="px-4 py-1 text-sm">Showing {files.length} of {review.fileCount} changed files. <a href={review.url + '/files'} className="text-accent" target="_blank" rel="noreferrer">View on GitHub</a></p>}
    <div className="grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
      {!!files.length && <div className="col-start-1 row-start-2 flex min-h-0 sm:row-span-2 sm:row-start-1"><Sidebar {...sidebarProps} files={files} commentCountsByFile={commentCounts}
        onCommentedFileClick={jumpToThread} /></div>}
      <div ref={conversationPanel} className="@container col-span-2 row-start-1 max-h-[45vh] overflow-auto border-b border-border sm:col-span-1 sm:col-start-2">
        <div className="sticky top-0 z-10 flex flex-col bg-bg @lg:flex-row">
          <div className="relative flex min-h-11 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-1 hover:bg-hover">
            <button aria-expanded={openedConversation} onClick={() => setPanel(openedConversation ? 'closed' : 'open')}
              className="flex cursor-pointer items-center gap-2 text-base font-semibold whitespace-nowrap after:absolute after:inset-0">
              <ChevronDownIcon className={'size-5 shrink-0' + (openedConversation ? '' : ' -rotate-90')} />
              Conversation{(conversationCount > 0 || !data?.earlierCount) && ' (' + conversationCount + ')'}
            </button>
            {!!data?.earlierCount && <button type="button" aria-expanded={showHistory} onClick={() => {
              setPanel(showHistory ? 'open' : 'history');
              conversationPanel.current!.scrollTop = 0;
            }} className={`relative cursor-pointer rounded-full border px-2.5 py-1 text-xs font-semibold hover:bg-accent/20 ${earlierDismissed === data.earlierCount
              ? 'border-border text-text-secondary' : 'border-accent/40 bg-accent/10 text-accent'}`}>
              {data.earlierCount} earlier {data.earlierCount === 1 ? 'draft' : 'drafts'}
              {earlierDismissed > 0 && ' · ' + earlierDismissed + ' dismissed'}
            </button>}
            {reviewing && <span className="ml-auto text-right text-xs whitespace-normal font-medium text-text-secondary">
              {data?.run && <span role="status" className={data.run.complete ? undefined : 'text-accent'}>
                {data.run.complete ? 'Agent finished' : <AgentProgress>Agent reviewing…</AgentProgress>}
              </span>}
              {data?.run && ' · '}
              Private review
            </span>}
            {reviewing && data && <FinishReview review={review} data={data} onChanged={onChanged} onViewSuggestion={viewSuggestion} hasEdits={() => !!drafts && hasDraft(drafts)} />}
          </div>
          {conflict}
        </div>
        {openedConversation && <div className="space-y-2 px-4 pb-3">
          {!!data?.earlierCount && <details open={showHistory} onToggle={e => setPanel(e.currentTarget.open ? 'history' : 'open')} className="space-y-2">
            <summary className="cursor-pointer text-sm font-medium">Drafts from earlier revisions</summary>
            {showHistory && <EarlierDrafts drafts={previous} error={history.error}
              onRetry={() => history.refetch()} onJump={jumpToThread} />}
          </details>}
          {reviewing ? <DraftCard /> : <PrActions />}
          <Discussion notes={questions} />
          {generalDrafts.map(draft => <DraftCard key={draft.id} draft={draft} notes={privateNotes.get(draft.id)} />)}
          {!!archived.length && <details className="space-y-2">
            <summary className="cursor-pointer text-sm">Earlier private conversations ({archived.length})</summary>
            {archived.map(({ anchor, note, replies }) => <div key={note.id} className="space-y-2">
              <p className="break-words text-sm text-text-secondary">
                {anchor.start > 0 && anchor.path + ' · ' + anchor.start + ' · '}{anchor.reviewer?.finding?.body}
              </p>
              <PrivateConversation lines={anchor} note={note} replies={replies} />
            </div>)}
          </details>}
          {!!dismissed.length && <details className="space-y-2">
            <summary className="cursor-pointer text-sm">Dismissed drafts ({dismissed.length})</summary>
            {dismissed.map(draft => <DraftCard key={draft.id} draft={draft} notes={privateNotes.get(draft.id)} />)}
          </details>}
          {conversation.map(thread => <Thread key={thread.url} thread={thread} notes={privateNotes.get(thread.url)} hunkTheme={theme} />)}
          {earlier.length > 0 && <details onToggle={e => { if (e.currentTarget.open) setOpenedEarlier(true); }}>
            <summary className="cursor-pointer py-2 font-medium">Earlier inline comments ({earlier.length})</summary>
            {openedEarlier && earlier.map(thread => <Thread key={thread.url} thread={thread} notes={privateNotes.get(thread.url)} hunkTheme={theme} />)}
          </details>}
        </div>}
      </div>
      <div className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col">{files.length ? (
        <DiffView {...viewProps} diff={diff} viewMode={mode} theme={theme}
          positionKey={'diffity-position:pr:' + review.url}
          renderFile={props => {
            const path = getFilePath(props.file);
            return <FileDiff {...props} prUrl={review.url} privateNotes={privateNotes} inline={inline} inlineDrafts={inlineDrafts} fileThreads={fileThreads.get(path)}
              forceRenderLargeDiff={props.forceRenderLargeDiff || openInlineFiles.has(path)} />;
          }}
        />
      ) : <p role="status" className="p-4">{review.fileCount ? 'GitHub did not provide any file patches.' : 'No changed files.'}</p>}</div>
    </div>
    {showHelp && <ShortcutModal onClose={() => setShowHelp(false)} />}
  </div></DraftsUrl></ReviewContext.Provider>;
}

export function ErrorBoundary() {
  const error = useRouteError();
  return <main className="p-6 text-text"><h1>Couldn’t load the pull request</h1>
    <p>{error instanceof Error ? error.message : 'Check your workspace GitHub access and try again.'}</p>
    <BackToCheckout />
    <button className="mt-3 text-accent" onClick={() => location.reload()}>Try again</button></main>;
}
