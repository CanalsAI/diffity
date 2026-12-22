import { ViewModeToggle, BranchBadge, DiffSummaryStats } from './toolbar-controls';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchReviewCommentCount, type GitHubDetails } from '../../lib/api';
import { useState, useCallback } from 'react';
import type { DiffLine, ParsedDiff } from '@diffity/parser';
import { getFilePath, isWorkingTreeRef } from '../../lib/diff-utils';
import { EyeIcon } from '../icons/eye-icon';
import { EyeOffIcon } from '../icons/eye-off-icon';
import { CollapseAllIcon } from '../icons/collapse-all-icon';
import { ExpandAllIcon } from '../icons/expand-all-icon';
import { KeyboardIcon } from '../icons/keyboard-icon';
import { GitHubIcon } from '../icons/github-icon';
import { DiffSearchBar } from '../diff/diff-search-bar';
import { GitHubDialog } from './github-dialog';
import { CommentToolbarActions } from '../comments/comment-toolbar-actions';
import { GeneralComments } from '../comments/general-comments';
import type { CommentActions } from '../../hooks/use-comment-actions';
import { OptionsMenu, menuItemClass } from './options-menu';
import { ChangesSelect } from './changes-select';
import { GENERAL_THREAD_FILE_PATH } from '../comments/types';
import type { ViewMode } from '../../lib/diff-utils';
import type { CommentThread } from '../comments/types';
import { isThreadResolved } from '../comments/types';

interface ToolbarProps {
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  hideWhitespace: boolean;
  onHideWhitespaceChange: (hide: boolean) => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  autoCollapse: boolean;
  onToggleAutoCollapse: () => void;
  onShowHelp: () => void;
  diff?: ParsedDiff;
  diffRef?: string;
  threads: CommentThread[];
  commentsEnabled: boolean;
  commentActions: CommentActions;
  onDeleteAllComments: () => void;
  onScrollToThread: (threadId: string, filePath: string) => void;
  repoName: string | null;
  branch: string | null;
  description: string | null;
  githubDetails?: GitHubDetails | null;
  sessionId?: string | null;
  onGitHubPulled?: () => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchMatchCount: number;
  searchCurrentIndex: number;
  onSearchNext: () => void;
  onSearchPrev: () => void;
}

function matchingLines(diff: ParsedDiff | undefined, thread: CommentThread): DiffLine[] | null {
  const { filePath, side, startLine, endLine, anchorContent } = thread;
  const file = diff?.files.find(f => getFilePath(f) === filePath);
  if (!file) return null;

  const lines: DiffLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const lineNum = side === 'old' ? line.oldLineNumber : line.newLineNumber;
      if (lineNum !== null && lineNum >= startLine && lineNum <= endLine) {
        lines.push(line);
      }
    }
  }

  if (lines.length !== endLine - startLine + 1) return null;
  if (anchorContent != null && lines.map(line => line.content).join('\n') !== anchorContent) return null;
  return lines;
}

function formatThreadsForCopy(threads: CommentThread[], diff?: ParsedDiff, diffRef?: string): string {
  const unresolvedThreads = threads.filter(t => !isThreadResolved(t));
  if (unresolvedThreads.length === 0) {
    return '';
  }

  const parts: string[] = [];

  if (diffRef) {
    parts.push(`Diff ref: ${diffRef}`);
    parts.push('');
  }

  for (const thread of unresolvedThreads) {
    if (thread.filePath === GENERAL_THREAD_FILE_PATH) {
      parts.push('## General comment');
    } else {
      const lineRange = thread.startLine === thread.endLine
        ? `${thread.startLine}`
        : `${thread.startLine}-${thread.endLine}`;
      const sideDesc = thread.side === 'old' ? 'before change' : 'after change';
      parts.push(`## ${thread.filePath}:${lineRange} (${sideDesc})`);
    }

    const codeLines = matchingLines(diff, thread);
    if (!codeLines && thread.anchorContent != null) {
      parts.push('Original selection', '```', thread.anchorContent, '```');
    } else if (codeLines?.length) {
      parts.push('```diff');
      for (const line of codeLines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
        parts.push(`${prefix} ${line.content}`);
      }
      parts.push('```');
    }

    const uniqueAuthors = new Set(thread.comments.map(c => c.author.name));
    const singleAuthor = uniqueAuthors.size === 1;

    for (const comment of thread.comments) {
      if (singleAuthor) {
        parts.push(comment.body);
      } else {
        const authorName = comment.author.name === 'You' ? 'User' : comment.author.name;
        parts.push(`**${authorName}:** ${comment.body}`);
      }
    }
    parts.push('');
  }

  return parts.join('\n');
}

export function Toolbar(props: ToolbarProps) {
  const {
    viewMode,
    onViewModeChange,
    hideWhitespace,
    onHideWhitespaceChange,
    theme,
    onToggleTheme,
    autoCollapse,
    onToggleAutoCollapse,
    onShowHelp,
    diff,
    diffRef,
    threads,
    commentsEnabled,
    commentActions,
    onDeleteAllComments,
    onScrollToThread,
    repoName,
    branch,
    description,
    githubDetails,
    sessionId,
    onGitHubPulled,
    searchQuery,
    onSearchQueryChange,
    searchMatchCount,
    searchCurrentIndex,
    onSearchNext,
    onSearchPrev,
  } = props;
  const queryClient = useQueryClient();
  const countKey = ['github-review-comment-count', githubDetails?.prUrl];
  const commentCount = useQuery({
    queryKey: countKey,
    queryFn: githubDetails ? ({ signal }) => fetchReviewCommentCount(githubDetails.prNumber, signal) : skipToken,
    staleTime: 60_000,
  });

  async function refreshCommentCount() {
    await queryClient.cancelQueries({ queryKey: countKey, exact: true });
    await queryClient.invalidateQueries({ queryKey: countKey, exact: true });
  }

  const [showGitHub, setShowGitHub] = useState(false);

  const formatForCopy = useCallback(() => {
    return formatThreadsForCopy(threads, diff, diffRef);
  }, [threads, diff, diffRef]);

  return (
    <div className="relative z-40 flex items-center gap-3 px-4 py-1.5 bg-bg-secondary border-b border-border font-sans text-xs">
      <div className="flex items-center gap-2.5 min-w-0 shrink">
        {repoName && <span className="font-semibold text-text text-sm truncate">{repoName}</span>}
        {branch && <BranchBadge branch={branch} />}
        {isWorkingTreeRef(diffRef) ? (
          <ChangesSelect diffRef={diffRef} viewMode={viewMode} />
        ) : description && <span className="text-text-muted truncate hidden lg:inline">{description}</span>}
        {diff && <DiffSummaryStats diff={diff} />}
        {githubDetails && (
          <button
            onClick={() => setShowGitHub(true)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-bg-tertiary rounded-md font-mono text-[11px] text-text-muted hover:text-text transition-colors cursor-pointer shrink-0"
          >
            <GitHubIcon className="w-3 h-3" />
            #{githubDetails.prNumber}
          </button>
        )}
      </div>
      <div className="flex items-center gap-2 ml-auto shrink-0">
        <DiffSearchBar
          query={searchQuery}
          onQueryChange={onSearchQueryChange}
          matchCount={searchMatchCount}
          currentIndex={searchCurrentIndex}
          onNext={onSearchNext}
          onPrev={onSearchPrev}
        />
        <ViewModeToggle value={viewMode} onChange={onViewModeChange} />
        {commentsEnabled && <GeneralComments threads={threads} commentActions={commentActions} />}
        <CommentToolbarActions
          threads={threads}
          onScrollToThread={onScrollToThread}
          onDeleteAllComments={onDeleteAllComments}
          formatForCopy={formatForCopy}
        />
        <OptionsMenu
          theme={theme}
          onToggleTheme={onToggleTheme}
          renderExtraItems={(close) => (
            <>
              <button
                className={menuItemClass}
                onClick={() => {
                  onHideWhitespaceChange(!hideWhitespace);
                  close();
                }}
              >
                {hideWhitespace ? <EyeOffIcon className="w-3.5 h-3.5" /> : <EyeIcon className="w-3.5 h-3.5" />}
                {hideWhitespace ? 'Show whitespace' : 'Hide whitespace'}
                {hideWhitespace && <span className="ml-auto text-accent text-[10px]">On</span>}
              </button>
              <button
                className={menuItemClass}
                onClick={() => {
                  onToggleAutoCollapse();
                  close();
                }}
              >
                {autoCollapse ? <ExpandAllIcon className="w-3.5 h-3.5" /> : <CollapseAllIcon className="w-3.5 h-3.5" />}
                Auto-collapse files
                {autoCollapse && <span className="ml-auto text-accent text-[10px]">On</span>}
              </button>
              <button
                className={menuItemClass}
                onClick={() => {
                  onShowHelp();
                  close();
                }}
              >
                <KeyboardIcon className="w-3.5 h-3.5" />
                Keyboard shortcuts
                <span className="ml-auto text-text-muted">?</span>
              </button>
            </>
          )}
        />
      </div>
      {showGitHub && githubDetails && (
        <GitHubDialog
          details={githubDetails}
          matchesDiff={thread => matchingLines(diff, thread) !== null}
          commentCount={commentCount.isError ? undefined : commentCount.data}
          countFailed={commentCount.isError}
          onPushed={refreshCommentCount}
          threads={threads}
          sessionId={sessionId ?? null}
          onPulled={() => onGitHubPulled?.()}
          onClose={() => setShowGitHub(false)}
        />
      )}
    </div>
  );
}
