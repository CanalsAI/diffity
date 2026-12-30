import { Discussion, general, useAsking, type LineReceipt } from './review-drafts';
import { AgentAnswers } from './pr-agent-review';
import { canReply, conversationVersion, reviewerAgentEnabled, threadContext } from '../../lib/pr-agent';
import { useCommentDraftState } from './comment-drafts';
import { PrCommentMenu } from './pr-comment-menu';
import { CommentEditor } from './comment-form';
import { PrActions, ReviewContext, postGitHubAction, type QuoteDraft } from './pr-actions';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import { parseDiff } from '@diffity/parser';
import { useFileSyntax } from '../../hooks/use-file-syntax';
import { HunkBlock } from '../diff/hunk-block';
import type { PublishedAction, PublishedThread } from '@diffity/github';
import { formatRelativeTime } from './comment-bubble';
import { ProgressLabel } from '../icons/spinner';
import { ChevronDownIcon } from '../icons/chevron-down-icon';

const bugbotFooter = /\n<sup>Reviewed by \[Cursor Bugbot\]\([^()\n]+\) for commit [a-f0-9]+\. Configure \[here\]\([^()\n]+\)\.<\/sup>\s*$/i;
const isBugbot = (author: string | null | undefined) => /^cursor(?:\[bot\])?$/i.test(author ?? '');

// Preserve GitHub disclosures and formatting without importing attributes from comment HTML.
const inlineTags = ['p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'ol', 'ul', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'th', 'tr', 'td', 'details', 'summary', 'sup', 'hr'] as const;
const elements = Object.fromEntries(inlineTags.map(Tag => [Tag, ({ children }: { children?: React.ReactNode }) =>
  Tag === 'br' || Tag === 'hr' ? <Tag /> : <Tag>{children}</Tag>]));

const InsideLink = createContext(false);

function CommentImage({ src, alt }: { src?: string; alt?: string }) {
  const linked = useContext(InsideLink);
  const label = alt || 'Open image';
  if (linked || !src || !/^https?:\/\//i.test(src)) return <span>{label}</span>;
  return <a href={src} target="_blank" rel="noreferrer">{label}</a>;
}

function CommentCode({ children, className }: { children?: React.ReactNode; className?: string }) {
  if (className !== 'language-diff' || typeof children !== 'string') return <code>{children}</code>;
  return <code>{children.split('\n').map((line, i) => {
    let color;
    if (line.startsWith('+')) color = 'bg-diff-add-bg text-added';
    else if (line.startsWith('-')) color = 'bg-diff-del-bg text-deleted';
    else if (line.startsWith('@@')) color = 'text-diff-hunk-text';
    else if (line.startsWith('diff --git')) color = 'text-accent';
    return <span key={i}>{i > 0 && '\n'}<span className={color}>{line}</span></span>;
  })}</code>;
}

function CommentBody({ body, url }: { body: string; url: string }) {
  return <div className="max-w-[82ch] space-y-2.5 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-text-secondary break-words text-sm leading-relaxed [&_a]:text-accent [&_a:hover]:underline [&_code]:rounded [&_code]:bg-bg-secondary [&_code]:px-1 [&_code]:font-mono [&_h3]:text-base [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-bg-secondary [&_pre]:p-3 [&_pre_code]:px-0 [&_summary]:cursor-pointer [&_sup]:align-baseline [&_sup]:text-xs [&_sup]:text-text-muted [&_ul]:list-disc [&_ul]:pl-5">
    <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeRaw]} unwrapDisallowed allowedElements={[...inlineTags, 'a', 'img', 'div', 'span', 'picture']}
      components={{ ...elements, code: CommentCode, div: ({ children }) => <div>{children}</div>, span: ({ children }) => <>{children}</>,
        picture: ({ children }) => <span className="mr-2 inline-block rounded-md border border-border px-2 py-0.5 text-xs font-medium">{children}</span>,
        a: ({ href, children }) => <a href={href && URL.canParse(href, url) ? new URL(href, url).href : undefined} target="_blank" rel="noreferrer"><InsideLink.Provider value>{children}</InsideLink.Provider></a>,
        img: CommentImage,
      }}>{body}</Markdown>
  </div>;
}

function OriginalHunk({ path, patch, theme }: { path: string; patch: string; theme: 'dark' | 'light' }) {
  // GitHub supplies a bare hunk. The parser expects a file header before it.
  const file = useMemo(() => parseDiff('diff --git a/file b/file\n' + patch).files[0], [patch]);
  const { syntaxMap } = useFileSyntax(path, file, theme);
  return <div className="mt-2 max-h-48 overflow-auto rounded border border-border">
    {file?.hunks.length ? <table className="w-full border-collapse">
      {file.hunks.map(hunk => <HunkBlock key={hunk.header} hunk={hunk} syntaxMap={syntaxMap} />)}
    </table> : <pre>{patch}</pre>}
  </div>;
}

type CommentChange = Extract<PublishedAction, { kind: 'edit' | 'delete' }>;

export function PrThread({ thread, hunkTheme, notes }: { thread: PublishedThread; notes?: LineReceipt[]; hunkTheme?: 'dark' | 'light' }) {
  const review = useContext(ReviewContext)!;
  const client = useQueryClient();
  const [draft, setChange] = useCommentDraftState<CommentChange | null>('change:' + thread.url, null);
  const change = draft && thread.comments.some(c => c.actions?.id === draft.comment) ? draft : null;
  const update = useMutation({
    retry: false,
    mutationFn: (action: CommentChange) => postGitHubAction(review, action),
    onSuccess: async () => {
      setChange(null);
      await client.invalidateQueries({ queryKey: ['published-review', review.url] });
    },
  });
  const cancelChange = () => { update.reset(); setChange(null); };
  const answer = useContext(AgentAnswers)?.get(thread.url);
  const [asking, setAsking] = useAsking('thread:' + thread.url + ':asking');
  const canAsk = !review.viewerDidAuthor && reviewerAgentEnabled();
  const ready = answer?.version === conversationVersion(thread) && answer?.summary;
  const [quote, setQuote] = useCommentDraftState<QuoteDraft | null>('quote:' + thread.url, null);
  const onQuote = !quote && canReply(thread)
    ? (text: string) => setQuote({ text: text.trim().split(/\r?\n/).map(line => '> ' + line).join('\n') + '\n\n' })
    : undefined;
  const first = thread.comments[0];
  const bot = isBugbot(first?.author);
  const title = bot && first.body.match(/^#{1,6} +(.+)$/m)?.[1];
  const [open, setOpen] = useCommentDraftState('open:' + thread.url, !bot && !thread.isResolved);
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = article.current;
    if (!element) return;
    const openThread = () => setOpen(true);
    element.addEventListener('diffity:focus-thread', openThread);
    return () => element.removeEventListener('diffity:focus-thread', openThread);
  }, []);
  const replies = thread.comments.length - 1;
  return <article ref={article} data-thread-id={thread.url} data-unresolved-thread={thread.isResolved ? undefined : ''} className="my-1 w-full overflow-hidden rounded-lg border border-border bg-bg text-left font-sans text-text">
    <details open={open} onToggle={e => setOpen(e.currentTarget.open)} className="group/thread">
      <summary className="thread-card flex min-h-11 cursor-pointer list-none items-center gap-2 bg-bg-secondary px-3 py-2 text-base font-medium hover:bg-hover [&::-webkit-details-marker]:hidden">
        <ChevronDownIcon className="size-6 shrink-0 -rotate-90 text-text-secondary group-open/thread:rotate-0" />
        <span className="min-w-0 flex-1 truncate">{thread.line && <>Comment on line <b>{thread.diffSide === 'LEFT' ? 'L' : 'R'}{thread.line}</b> · </>}
          {bot ? 'Bugbot · ' + (title || 'Review summary') : first?.author || 'Conversation'}</span>
        {!open && ready && <span className="shrink-0 text-xs text-accent">
          {review.viewerDidAuthor && answer?.suggestion && !thread.isResolved && canReply(thread) ? 'Reply ready' : 'Agent answered'}
        </span>}
        {replies > 0 && <span>{replies} {replies === 1 ? 'reply' : 'replies'}</span>}
        {[thread.isOutdated && 'Outdated', thread.isResolved && 'Resolved'].filter(Boolean).map(label =>
          <span key={String(label)} className="rounded-full border border-border px-2 text-xs font-medium text-text-secondary">{label}</span>)}
      </summary>
      {open && <>{hunkTheme && thread.path && <div className="border-t border-border px-4 py-2 font-mono text-xs">{thread.path}
        {thread.hunk && <OriginalHunk theme={hunkTheme} path={thread.path} patch={thread.hunk} />}</div>}
      {thread.comments.map((c, i) => {
        const actions = c.actions;
        const active = change?.comment === actions?.id ? change : null;
        return <div key={actions?.id ?? i} className="space-y-2 border-t border-border px-4 py-3">
          <header className="flex items-center gap-2 text-sm">
            <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full border border-border bg-bg-secondary text-xs font-semibold">{isBugbot(c.author) ? <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z" /></svg> : c.author?.[0]?.toUpperCase() || '?'}</span>
            <strong>{isBugbot(c.author) ? 'cursor[bot]' : c.author || 'Deleted user'}</strong>
            <time dateTime={c.at} title={new Date(c.at).toLocaleString()} className="text-xs text-text-muted">{formatRelativeTime(c.at)}</time>
            {!change && !update.isPending && (onQuote || actions?.canEdit || actions?.canDelete) &&
              <PrCommentMenu body={c.body} onQuote={onQuote}
                onEdit={actions?.canEdit ? () => setChange({ kind: 'edit', comment: actions.id, updatedAt: actions.updatedAt, body: c.body }) : undefined}
                onDelete={actions?.canDelete ? () => setChange({ kind: 'delete', comment: actions.id, updatedAt: actions.updatedAt }) : undefined} />}
          </header>
          {active?.kind !== 'edit' && <CommentBody url={thread.url} body={isBugbot(c.author) ? c.body.replace(bugbotFooter, '') : c.body} />}
          {active && <fieldset disabled={update.isPending} className="min-w-0 space-y-2">
            {active.kind === 'edit' ? <CommentEditor autoFocus ariaLabel="Edit GitHub comment" submitLabel="Save on GitHub"
              maxLength={65536} body={active.body} onChange={body => setChange({ ...active, body })}
              onSubmit={() => active.body === c.body ? cancelChange() : update.mutate(active)} onCancel={cancelChange} />
              : <div className="flex flex-wrap items-center gap-3 text-sm">
                Delete this comment from GitHub?
                <button autoFocus className="text-text-secondary hover:underline" onClick={cancelChange}>Cancel</button>
                <button className="font-medium text-deleted hover:underline" onClick={() => update.mutate(active)}>Delete on GitHub</button>
              </div>}
            {update.isPending && <p role="status" className="text-xs">
              <ProgressLabel>{active.kind === 'edit' ? 'Saving on GitHub…' : 'Deleting on GitHub…'}</ProgressLabel>
            </p>}
            {update.error && <p role="alert" className="text-xs text-deleted">{update.error.message}</p>}
          </fieldset>}
        </div>;
      })}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2">
        <div className="w-full space-y-2">
          <Discussion notes={notes} />
          {asking && canAsk ? <PrActions key="question"
            lines={{ ...general, snippet: JSON.stringify(threadContext(thread)), reviewer: { threadUrl: thread.url } }}
            onCancel={() => setAsking(false)} onSent={() => setAsking(false)} />
            : <PrActions thread={thread} quote={quote} setQuote={setQuote} onAsk={canAsk ? () => setAsking(true) : undefined} />}
        </div>
        <a href={thread.url} target="_blank" rel="noreferrer" className="ml-auto text-xs text-accent hover:underline">View on GitHub</a>
      </footer></>}
    </details>
  </article>;
}
