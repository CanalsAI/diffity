import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parseGitHubPrUrl } from './pr-url.js';
import type { ReviewAnchor, ReviewSubmission } from './types.js';

type InlineComment = { body: string; anchor: ReviewAnchor };
type PostedReview = {
  url: string; viewerDidAuthor: boolean; state: string; body: string;
  commit: { oid: string } | null; comments: { totalCount: number };
};
type PostedThread = {
  path: string; line: number | null; originalLine: number | null;
  startLine: number | null; originalStartLine: number | null;
  subjectType: string; isOutdated: boolean; diffSide: string; startDiffSide: string | null;
  comments: { nodes: { body: string; pullRequestReview: { url: string } }[] };
};

export class UnconfirmedReview extends Error {
  constructor() {
    super('Delivery is uncertain. Check the PR on GitHub before trying again.');
  }
}

const run = promisify(execFile);
const states = { APPROVE: 'APPROVED', COMMENT: 'COMMENTED', REQUEST_CHANGES: 'CHANGES_REQUESTED' };

// Only read after a lost response. Never retry the write.
async function confirmReview(pr: string, head: string, input: ReviewSubmission, inline: InlineComment[], previous: string[]) {
  const target = parseGitHubPrUrl(pr);
  if (!target || inline.length > 100) return false;
  const { owner, repo, number } = target;
  const query = `query($owner:String!, $repo:String!, $pr:Int!) {
    repository(owner:$owner,name:$repo) { pullRequest(number:$pr) {
      reviews(last:5) { nodes { url viewerDidAuthor state body commit { oid } comments { totalCount } } }
      reviewThreads(last:${Math.min(100, inline.length + 5)}) { nodes {
        path line originalLine startLine originalStartLine subjectType diffSide isOutdated startDiffSide
        comments(first:1) { nodes { body pullRequestReview { url } } }
      } }
    } }
  }`;
  for (const delay of [0, 1000, 2000]) {
    await wait(delay);
    try {
      const { stdout } = await run('gh', ['api', '--hostname', 'github.com', 'graphql',
        '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'pr=' + number], { timeout: 3000 });
      const pull = JSON.parse(stdout).data.repository.pullRequest;
      const matches = (pull.reviews.nodes as PostedReview[]).filter(r => r.viewerDidAuthor && !previous.includes(r.url) &&
        r.commit?.oid === head && r.state === states[input.event] && r.body === input.body && r.comments.totalCount === inline.length);
      if (matches.length !== 1) continue;
      const threads = (pull.reviewThreads.nodes as PostedThread[]).filter(t => t.comments.nodes[0]?.pullRequestReview?.url === matches[0].url);
      // A current left-side thread can omit line; originalLine is the anchor GitHub kept.
      for (const thread of threads) {
        if (thread.subjectType === 'LINE' && thread.diffSide === 'LEFT' && !thread.isOutdated) {
          thread.line ??= thread.originalLine;
          thread.startLine ??= thread.originalStartLine;
        }
      }
      if (threads.length === inline.length && inline.every(({ body, anchor }) => {
        const side = anchor.side === 'old' ? 'LEFT' : 'RIGHT';
        const i = threads.findIndex(t => t.path === anchor.path && t.diffSide === side && t.line === anchor.end &&
          (t.startLine ?? t.line) === anchor.start && (t.startDiffSide ?? side) === side && t.comments.nodes[0].body === body);
        if (i < 0) return false;
        threads.splice(i, 1);
        return true;
      })) return true;
    } catch { /* A failed read leaves delivery uncertain. */ }
  }
  return false;
}

export function submitReview(pr: string, head: string, input: ReviewSubmission, inline: InlineComment[], previous: string[]) {
  const { event, body } = input;
  const comments = inline.map(({ body, anchor }) => {
    const { path, start, end, side } = anchor;
    const direction = side === 'old' ? 'LEFT' : 'RIGHT';
    return { body, path, line: end, side: direction,
      ...(start !== end && { start_line: start, start_side: direction }) };
  });
  const endpoint = 'repos' + new URL(pr).pathname.replace(/\/pull\/(\d+)$/, '/pulls/$1/reviews');
  const payload = JSON.stringify({ commit_id: head, event, body, ...(comments.length && { comments }) });
  return new Promise<void>((resolve, reject) => {
    const child = execFile('gh', ['api', '--hostname', 'github.com', endpoint, '--method', 'POST', '--input', '-'],
      { timeout: 45000 }, (error, out, stderr) => {
        if (/\(HTTP 4(?!08)\d\d\)/.test(stderr)) {
          return reject(new Error(stderr.trim()));
        }
        try {
          if (!error && JSON.parse(out)?.submitted_at) return resolve();
        } catch {}
        reject(new UnconfirmedReview());
      });
    child.stdin?.on('error', () => reject(new UnconfirmedReview())).end(payload);
  }).catch(async error => {
    if (error instanceof UnconfirmedReview && await confirmReview(pr, head, input, inline, previous)) return;
    throw error;
  });
}
