import { resolveSubmission, publishDrafts } from './submit-review.js';
import { parsePublishedPr, PublishedRevisions } from './published-pr.js';
import { earlierDrafts, reviewDrafts, saveDraft } from './review-drafts.js';
import { cancelRequest, confirmDelivery, createRequest, dismissSuggestion, getAnswers, pendingAnswers, publishSuggestion } from './pr-requests.js';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { execSync, execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { parseDiff, type ParsedDiff } from '@diffity/parser';
import {
  getDiff,
  getDiffWithUntracked,
  getDiffSummary,
  getDiffStatForRef,
  getDiffStat,
  getUntrackedFiles,
  getUntrackedSignature,
  getRepoInfo,
  getFileContent,
  getStagedFiles,
  getUnstagedFiles,
  getRecentCommits,
  getFileLineCount,
  resolveBaseRef,
  resolveDiffArgs,
  resolveRef,
  revertFile,
  revertHunk,
  getRefCapabilities,
  getCurrentBranch,
  getHeadHash,
  isDirty,
  getTree,
  getTreeEntries,
  getTreeFingerprint,
  getWorkingTreeFileContent,
  getWorkingTreeRawFile,
  WORKING_TREE_REFS,
} from '@diffity/git';
import {
  detectRemote as detectGitHubRemote,
  fetchDetails as fetchGitHubDetails,
  getPublishedBlob,
  getPublishedReview,
  matchesPublishedRepository,
  writePublishedReview,
  UnconfirmedComment,
  UnconfirmedReview,
  getReviewCommentCount,
  pushComments as pushGitHubComments,
  pullComments as pullGitHubComments,
  type PrComment,
} from '@diffity/github';
import { findOrCreateSession } from './session.js';
import { createThread, addReply, getThreadsForSession } from './threads.js';
import {
  getViewedRecords,
  setViewedFile,
  unsetViewedFile,
  hashDiffFile,
  filePathForFile,
} from './viewed.js';
import { getReviewThreads, handleReviewRoute } from './review-routes.js';
import { handleTourRoute } from './tour-routes.js';
import { sendJson, sendError, readBody } from './http-utils.js';
import {
  registerInstance,
  deregisterInstance
} from './registry.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LARGE_DIFF_FILE_THRESHOLD = 500;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

interface ServerOptions {
  port: number;
  portIsExplicit?: boolean;
  diffArgs: string[];
  description?: string;
  effectiveRef?: string;
  version?: string;
  registryInfo?: {
    repoRoot: string;
    repoHash: string;
    repoName: string;
  };
}

function serveStatic(res: ServerResponse, filePath: string, checkout?: string) {
  if (!existsSync(filePath)) {
    sendError(res, 404, 'Not found');
    return;
  }
  const ext = extname(filePath);
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = readFileSync(filePath);
  res.writeHead(200, { 'Content-Type': mime });
  res.end(checkout
    ? content.toString().replace('<head>', `<head><meta name="diffity-checkout" content="${encodeURIComponent(checkout)}">`)
    : content);
}

function descriptionForRef(ref: string): string {
  if (WORKING_TREE_REFS.has(ref)) {
    const labels: Record<string, string> = {
      staged: 'Staged changes',
      unstaged: 'Unstaged changes',
      work: 'All changes',
      '.': 'All changes',
    };
    return labels[ref] || ref;
  }
  if (ref.includes('..')) {
    return ref;
  }
  return `Changes from ${ref}`;
}

interface ServerResult {
  port: number;
  close: () => void;
}

export function startServer(options: ServerOptions): Promise<ServerResult> {
  const {
    port,
    portIsExplicit,
    diffArgs,
    description,
    effectiveRef,
    version,
    registryInfo,
  } = options;

  const includeUntracked = diffArgs.length === 0;

  function enrichWithLineCounts(diff: ParsedDiff, baseRef: string): ParsedDiff {
    for (const file of diff.files) {
      if (file.status === 'added' || file.isBinary) {
        continue;
      }
      const path = file.oldPath || file.newPath;
      const count = getFileLineCount(path, baseRef);
      if (count !== null) {
        file.oldFileLineCount = count;
      }
    }
    return diff;
  }

  function parseReviewDiff(patch: string, baseRef: string) {
    const diff = enrichWithLineCounts(parseDiff(patch, { includeBlobIds: true }), baseRef);
    const files = [...diff.files].sort((a, b) => {
      const left = filePathForFile(a);
      const right = filePathForFile(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const revision = createHash('sha256');
    for (const file of files) revision.update(JSON.stringify(file));
    return { ...diff, revision: revision.digest('hex') };
  }

  function getFullDiff(args: string[]): string {
    return includeUntracked ? getDiffWithUntracked(args) : getDiff(args);
  }

  // Per-file content hash for the current diff, keyed by display path. Built from the
  // canonical diff (never `-w`) so the "viewed" state survives whitespace toggling and
  // only resets when a file's actual content changes.
  function buildViewedHashByPath(ref: string | null): Map<string, string> {
    const raw = ref ? resolveRef(ref) : getFullDiff(diffArgs);
    return hashByPath(parseDiff(raw));
  }

  function hashByPath(parsed: ParsedDiff): Map<string, string> {
    const map = new Map<string, string>();
    for (const file of parsed.files) {
      map.set(filePathForFile(file), hashDiffFile(file));
    }
    return map;
  }

  function viewedRefKey(ref: string | null): string {
    return ref || effectiveRef || 'work';
  }

  function readViewed(ref: string | null, hashes: Map<string, string>) {
    const records = getViewedRecords(viewedRefKey(ref));
    const current = records.filter(record => hashes.get(record.filePath) === record.contentHash);
    return {
      viewed: current.map(record => record.filePath),
      viewedAt: Object.fromEntries(current.map(record => [record.filePath, record.viewedAt])),
    };
  }

  function tryReadViewedForDiff(ref: string, diff: ParsedDiff) {
    try {
      return readViewed(ref, hashByPath(diff));
    } catch {
      return undefined; // The client fetches missing Viewed state separately.
    }
  }

  const githubRemote = detectGitHubRemote();
  const publishedRevisions = new PublishedRevisions();
  let verifiedFork: { pr: string; branch: string; until: number } | undefined;
  const uiDir = join(__dirname, 'ui/client');

  let editorAvailable: 'vscode' | null = null;
  try {
    execSync('which code', { stdio: 'pipe' });
    editorAvailable = 'vscode';
  } catch {
    // VS Code CLI not found
  }

  const server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const url = new URL(req.url || '/', `http://localhost:${port}`);
        const pathname = url.pathname;

        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader(
          'Access-Control-Allow-Methods',
          'GET, POST, PATCH, DELETE, OPTIONS',
        );
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (pathname === '/api/revert-file' && req.method === 'POST') {
          try {
            const body = JSON.parse(await readBody(req));
            const { filePath: path, isUntracked, oldPath } = body;
            if (!path || typeof path !== 'string') {
              sendError(res, 400, 'Missing filePath');
              return;
            }
            revertFile(path, !!isUntracked, typeof oldPath === 'string' ? oldPath : undefined);
            sendJson(res, { ok: true });
          } catch (err) {
            sendError(res, 500, `Failed to revert file: ${err}`);
          }
          return;
        }

        if (pathname === '/api/revert-hunk' && req.method === 'POST') {
          try {
            const body = JSON.parse(await readBody(req));
            const { patch } = body;
            if (!patch || typeof patch !== 'string') {
              sendError(res, 400, 'Missing patch');
              return;
            }
            revertHunk(patch);
            sendJson(res, { ok: true });
          } catch (err) {
            sendError(res, 500, `Failed to revert hunk: ${err}`);
          }
          return;
        }

        if (pathname === '/api/open-in-editor' && req.method === 'POST') {
          if (!editorAvailable) {
            sendError(res, 404, 'No editor available');
            return;
          }
          try {
            const body = JSON.parse(await readBody(req));
            const { filePath, line } = body;
            if (typeof filePath !== 'string') {
              sendError(res, 400, 'Missing filePath');
              return;
            }
            const repoRoot = getRepoInfo().root;
            const fullPath = filePath ? join(repoRoot, filePath) : repoRoot;
            const gotoArg = line ? `${fullPath}:${line}` : fullPath;
            execFile('code', [repoRoot, '--goto', gotoArg], { timeout: 5000 }, () => {});
            sendJson(res, { ok: true });
          } catch (err) {
            sendError(res, 500, `Failed to open editor: ${err}`);
          }
          return;
        }

        if (pathname === '/api/overview') {
          try {
            const staged = getStagedFiles();
            const unstaged = getUnstagedFiles();
            const untracked = getUntrackedFiles();

            const fileMap = new Map<string, string>();
            for (const f of staged) {
              fileMap.set(f, 'staged');
            }
            for (const f of unstaged) {
              fileMap.set(f, 'modified');
            }
            for (const f of untracked) {
              fileMap.set(f, 'added');
            }

            const files = Array.from(fileMap.entries()).map(
              ([path, status]) => ({ path, status }),
            );

            sendJson(res, { files });
          } catch (err) {
            sendError(res, 500, `Failed to get overview: ${err}`);
          }
          return;
        }

        if (pathname === '/api/commits') {
          const count = parseInt(url.searchParams.get('count') || '10', 10);
          const skip = parseInt(url.searchParams.get('skip') || '0', 10);
          const search = url.searchParams.get('search') || undefined;
          try {
            const commits = getRecentCommits({ count, skip, search });
            sendJson(res, { commits, hasMore: commits.length === count });
          } catch (err) {
            sendError(res, 500, `Failed to get commits: ${err}`);
          }
          return;
        }

        if (pathname === '/api/diff-fingerprint') {
          const ref = url.searchParams.get('ref');
          let stat: string;
          if (ref) {
            stat = getDiffStatForRef(ref, registryInfo?.repoRoot);
          } else {
            stat = getDiffStat(diffArgs, registryInfo?.repoRoot);
            if (includeUntracked) {
              stat += '\n' + getUntrackedSignature();
            }
          }
          const hash = createHash('sha1')
            .update(stat)
            .digest('hex')
            .slice(0, 12);
          sendJson(res, { fingerprint: hash });
          return;
        }

        if (pathname === '/api/diff/ref') {
          const ref = url.searchParams.get('ref');
          const resolved = ref ? resolveDiffArgs(ref) : null;

          if (resolved) {
            sendJson(res, { args: resolved.args.join(' ') });
          } else {
            const args = diffArgs.length > 0 ? diffArgs : ['HEAD'];
            sendJson(res, { args: args.join(' ') });
          }
          return;
        }

        if (pathname === '/api/diff/summary') {
          const ref = url.searchParams.get('ref') || effectiveRef || 'work';
          const patchLimit = url.searchParams.get('includeDiff') === 'true' ? LARGE_DIFF_FILE_THRESHOLD : undefined;
          const { fileCount, patch } = getDiffSummary(ref, patchLimit, registryInfo?.repoRoot === process.cwd());
          const summary = { fileCount, threshold: LARGE_DIFF_FILE_THRESHOLD };
          if (patch === undefined) {
            sendJson(res, summary);
            return;
          }

          const diff = parseReviewDiff(patch, resolveBaseRef(ref));
          sendJson(res, { ...summary, diff, viewed: tryReadViewedForDiff(ref, diff) });
          return;
        }

        if (pathname === '/api/diff') {
          const ref = url.searchParams.get('ref');
          const whitespace = url.searchParams.get('whitespace');
          const extraArgs = whitespace === 'hide' ? ['-w'] : [];

          if (ref) {
            const baseRef = resolveBaseRef(ref);
            sendJson(res, parseReviewDiff(resolveRef(ref, extraArgs), baseRef));
            return;
          }

          const args = whitespace === 'hide' ? [...diffArgs, '-w'] : diffArgs;
          sendJson(
            res,
            parseReviewDiff(getFullDiff(args), 'HEAD'),
          );
          return;
        }

        if (pathname.startsWith('/api/file/')) {
          const filePath = decodeURIComponent(
            pathname.slice('/api/file/'.length),
          );
          const ref = url.searchParams.get('ref') || undefined;
          const baseRef = ref ? resolveBaseRef(ref) : 'HEAD';
          try {
            const content = getFileContent(filePath, baseRef, url.searchParams.get('blob') ?? undefined);
            sendJson(res, { path: filePath, content: content.split('\n') });
          } catch {
            sendError(res, 404, `File not found: ${filePath}`);
          }
          return;
        }

        if (pathname === '/api/info') {
          const ref = url.searchParams.get('ref') || effectiveRef;
          const info = getRepoInfo();
          let refDescription =
            description || diffArgs.join(' ') || 'Unstaged changes';
          if (url.searchParams.get('ref')) {
            refDescription = descriptionForRef(url.searchParams.get('ref')!);
          }
          const capabilities = getRefCapabilities(ref);
          let sessionId: string | null = null;
          if (ref) {
            const session = findOrCreateSession(ref);
            sessionId = session.id;
          }
          let threads;
          if (sessionId && capabilities.reviews && url.searchParams.get('includeThreads') === 'true') {
            try {
              threads = getReviewThreads(sessionId);
            } catch {
              // The regular threads query can retry without blocking repo info.
            }
          }
          sendJson(res, {
            ...info,
            threads,
            hostname: hostname(),
            description: refDescription,
            capabilities,
            sessionId,
            github: githubRemote,
            editor: editorAvailable,
          });
          return;
        }

        if (pathname === '/api/github/details') {
          sendJson(res, githubRemote ? await fetchGitHubDetails() : null);
          return;
        }

        if (pathname === '/api/github/published-review') {
          res.removeHeader('Access-Control-Allow-Origin');
          res.setHeader('Cache-Control', 'no-store');
          const agentHead = url.searchParams.get('agentHead');
          const drafts = url.searchParams.get('drafts');
          const submit = url.searchParams.get('submit');
          const action = submit !== null ? 'submit' : drafts !== null ? 'drafts' : agentHead !== null ? 'agent' : 'github';
          const write = req.method === 'POST' && req.headers['x-diffity-action'] === action;
          if ((!write && req.method !== 'GET') || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
            sendError(res, 403, 'Expected a same-origin review request');
            return;
          }
          const pr = url.searchParams.get('pr') ?? '';
          const match = parsePublishedPr(pr);
          if (!githubRemote || !match) {
            sendError(res, 400, 'Expected a GitHub pull request');
            return;
          }
          const pinning = url.searchParams.has('commit') || url.searchParams.has('release');
          const revisionPin = url.searchParams.get(url.searchParams.has('commit') ? 'commit' : 'release');
          if (pinning) {
            if (req.method !== 'GET' || drafts !== null || submit !== null || agentHead !== null ||
                (url.searchParams.has('commit') && url.searchParams.has('release')) ||
                !revisionPin || !/^[a-f0-9]{64}$/.test(revisionPin)) {
              sendError(res, 400, 'Expected a published revision');
              return;
            }
            if (url.searchParams.has('release')) {
              if (!publishedRevisions.release(pr, revisionPin)) {
                sendError(res, 409, 'The PR changed while refreshing. Try again.');
                return;
              }
              sendJson(res, { ok: true });
              return;
            }
            const committed = publishedRevisions.commit(pr, revisionPin);
            if (!committed) {
              sendError(res, 409, 'The PR changed while refreshing. Try again.');
              return;
            }
            sendJson(res, { updated: committed === 'updated' });
            return;
          }
          const { owner, repo, number } = match;
          const origin = githubRemote.owner + '/' + githubRemote.repo;
          if (submit !== null) {
            const current = publishedRevisions.get(pr);
            if (!write || drafts !== null || agentHead !== null || !current || current.revision !== submit) {
              sendError(res, 409, 'Refresh the PR before submitting a review.');
              return;
            }
            try {
              const input = JSON.parse(await readBody(req));
              if (input.result === 'posted' || input.result === 'missing') {
                resolveSubmission(current.url, submit, input.attempt, input.result);
              } else {
                const review = await getPublishedReview(owner, repo, number);
                if (review.url !== current.url || review.revision !== submit || review.state !== 'OPEN') {
                  sendError(res, 409, 'The PR changed or closed. Refresh before submitting.');
                  return;
                }
                await publishDrafts(review, submit, input);
              }
              sendJson(res, reviewDrafts(current.url, submit));
            } catch (error) {
              sendError(res, error instanceof UnconfirmedReview ? 502 : 400, (error as Error).message);
            }
            return;
          }
          if (drafts !== null) {
            // Drafts are local to this checkout. Never fall through to a GitHub action.
            if (!/^[a-f0-9]{64}$/.test(drafts) || agentHead !== null) {
              sendError(res, 400, 'Expected a published revision');
              return;
            }
            const raw = write ? await readBody(req) : null;
            const current = publishedRevisions.get(pr);
            if (current?.revision !== drafts) {
              sendError(res, 409, 'Refresh the PR to load drafts for its latest revision.');
              return;
            }
            if (url.searchParams.has('earlier')) {
              if (write) sendError(res, 405, 'Earlier drafts are read-only');
              else sendJson(res, earlierDrafts(current.url, drafts));
              return;
            }
            try {
              if (raw !== null) saveDraft(current.url, drafts, JSON.parse(raw));
              sendJson(res, reviewDrafts(current.url, drafts));
            } catch (error) {
              sendError(res, 400, (error as Error).message);
            }
            return;
          }
          const load = publishedRevisions.begin(pr, url.searchParams.get('knownPatch'));
          const pending = agentHead !== null && !write && url.searchParams.get('pending');
          if ((owner + '/' + repo).toLowerCase() !== origin.toLowerCase()) {
            // Only status polls may reuse a fork check, so polling doesn't run gh every three seconds.
            const branch = getCurrentBranch();
            if (!pending || verifiedFork?.pr !== pr || verifiedFork.branch !== branch || verifiedFork.until <= Date.now()) {
              if ((await fetchGitHubDetails())?.prUrl?.toLowerCase() !== pr.toLowerCase() &&
                  !await matchesPublishedRepository(origin, owner + '/' + repo)) {
                verifiedFork = undefined;
                sendError(res, 403, 'This PR does not belong to this checkout');
                return;
              }
              verifiedFork = branch === 'HEAD' ? undefined : { pr, branch, until: Date.now() + 60_000 };
            }
          }
          if (agentHead !== null) {
            if (!/^[a-f0-9]{40}$/.test(agentHead)) {
              sendError(res, 400, 'Invalid reviewed commit');
              return;
            }
            if (!write) {
              sendJson(res, pending ? pendingAnswers(pr, pending.split(',')) : getAnswers(pr, agentHead,
                url.searchParams.get('reviewHistory') === '1', url.searchParams.get('revision') ?? undefined));
              return;
            }
            try {
              const body = JSON.parse(await readBody(req));
              if (body.cancel || body.dismiss || body.delivered) {
                if (body.cancel) cancelRequest(pr, body.cancel);
                else if (body.delivered) confirmDelivery(pr, body.delivered);
                else dismissSuggestion(pr, body.dismiss, body.thread);
                sendJson(res, { ok: true });
              } else {
                sendJson(res, createRequest(pr, agentHead, body, url.searchParams.get('revision') ?? undefined));
              }
            } catch (error) {
              sendError(res, 400, (error as Error).message);
            }
            return;
          }
          if (write) {
            try {
              const { head, base, action, draft } = JSON.parse(await readBody(req));
              const post = () => writePublishedReview(owner, repo, number, head, base, action);
              if (draft && (action.kind === 'reply' || action.kind === 'comment')) await publishSuggestion(pr, head, draft, post);
              else await post();
              sendJson(res, { ok: true });
            } catch (err) {
              const error = err as Error & { stderr?: string };
              sendError(res, err instanceof UnconfirmedComment ? 502 : 400, error.stderr?.trim() || error.message);
            }
            return;
          }
          const blob = url.searchParams.get('blob');
          if (blob !== null && !/^[a-f0-9]{4,40}$/.test(blob)) {
            sendError(res, 400, 'Invalid Git blob ID');
            return;
          }
          if (blob) {
            sendJson(res, await getPublishedBlob(owner, repo, blob));
            return;
          }
          const review = await getPublishedReview(owner, repo, number, undefined, load.knownPatch);
          // A check must not switch the writable revision: the editor may have opened
          // while this refresh was in flight, and the client commits only if it adopts.
          if (!url.searchParams.has('check') || review.revision === publishedRevisions.get(pr)?.revision) load.record(review);
          else load.stage(review);
          sendJson(res, review);
          return;
        }

        if (pathname === '/api/github/review-comment-count') {
          const prNumber = Number(url.searchParams.get('pr'));
          if (!githubRemote || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
            sendError(res, 400, 'Expected a GitHub repository and PR number');
            return;
          }
          sendJson(res, await getReviewCommentCount(githubRemote.owner, githubRemote.repo, prNumber));
          return;
        }

        if (pathname === '/api/github/push-comments' && req.method === 'POST') {
          const details = githubRemote ? await fetchGitHubDetails() : null;
          if (!githubRemote || !details?.headSha) {
            sendError(res, 400, 'No GitHub PR detected');
            return;
          }
          const localHead = getHeadHash();
          if (localHead !== details.headSha) {
            sendError(res, 409, 'Local branch is out of sync with the PR. Push or pull your git changes first.');
            return;
          }
          if (isDirty()) {
            sendError(res, 409, 'You have uncommitted local changes. Commit or stash them first.');
            return;
          }
          const body = JSON.parse(await readBody(req));
          if (body.pr && (body.pr !== details.prUrl || body.head !== details.headSha)) {
            sendError(res, 409, 'The checkout PR changed. Reopen the diff before posting.');
            return;
          }
          const comments = body.comments as PrComment[];
          if (!Array.isArray(comments) || comments.length === 0) {
            sendError(res, 400, 'No comments provided');
            return;
          }
          const target = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/[1-9]\d*$/.exec(details.prUrl);
          const result = pushGitHubComments(
            target?.[1] ?? githubRemote.owner,
            target?.[2] ?? githubRemote.repo,
            details.prNumber,
            details.headSha,
            comments,
          );
          sendJson(res, result);
          return;
        }

        if (pathname === '/api/github/pull-comments' && req.method === 'POST') {
          if (!githubRemote) {
            sendError(res, 400, 'No GitHub repo detected');
            return;
          }
          const details = await fetchGitHubDetails();
          if (!details) {
            sendError(res, 400, 'No GitHub PR detected');
            return;
          }
          const body = JSON.parse(await readBody(req));
          const { sessionId: sid } = body;
          if (!sid) {
            sendError(res, 400, 'Missing sessionId');
            return;
          }

          const localHead = getHeadHash();
          if (localHead !== details.headSha) {
            sendError(res, 409, 'Local branch is out of sync with the PR. Push or pull your git changes first.');
            return;
          }
          if (isDirty()) {
            sendError(res, 409, 'You have uncommitted local changes. Commit or stash them first.');
            return;
          }

          const remoteThreads = pullGitHubComments(githubRemote.owner, githubRemote.repo, details.prNumber);
          const localThreads = getThreadsForSession(sid);

          let pulled = 0;
          let skipped = 0;
          for (const rt of remoteThreads) {
            const firstComment = rt.comments[0];
            const alreadyExists = localThreads.some(t =>
              t.filePath === rt.filePath &&
              t.side === rt.side &&
              t.startLine === rt.startLine &&
              t.endLine === rt.endLine &&
              t.comments.some(c => c.body === firstComment.body),
            );
            if (alreadyExists) {
              skipped++;
              continue;
            }
            const thread = createThread(sid, rt.filePath, rt.side, rt.startLine, rt.endLine, firstComment.body, {
              name: firstComment.authorName,
              type: firstComment.authorType,
            });
            for (let i = 1; i < rt.comments.length; i++) {
              const reply = rt.comments[i];
              addReply(thread.id, reply.body, {
                name: reply.authorName,
                type: reply.authorType,
              });
            }
            pulled++;
          }
          sendJson(res, { pulled, skipped });
          return;
        }

        if (pathname === '/api/tree/fingerprint') {
          const raw = getTreeFingerprint();
          const hash = createHash('sha1')
            .update(raw)
            .digest('hex')
            .slice(0, 12);
          sendJson(res, { fingerprint: hash });
          return;
        }

        if (pathname === '/api/tree') {
          try {
            const paths = getTree();
            sendJson(res, { paths });
          } catch (err) {
            sendError(res, 500, `Failed to get tree: ${err}`);
          }
          return;
        }

        if (pathname === '/api/tree/entries') {
          try {
            const dirPath = url.searchParams.get('path') || undefined;
            const entries = getTreeEntries('HEAD', dirPath);
            sendJson(res, { entries });
          } catch (err) {
            sendError(res, 500, `Failed to get tree entries: ${err}`);
          }
          return;
        }

        if (pathname.startsWith('/api/tree/file/')) {
          const filePath = decodeURIComponent(
            pathname.slice('/api/tree/file/'.length),
          );
          try {
            const content = getWorkingTreeFileContent(filePath);
            sendJson(res, { path: filePath, content: content.split('\n') });
          } catch {
            sendError(res, 404, `File not found: ${filePath}`);
          }
          return;
        }

        if (pathname.startsWith('/api/tree/raw/')) {
          const filePath = decodeURIComponent(
            pathname.slice('/api/tree/raw/'.length),
          );
          try {
            const { data } = getWorkingTreeRawFile(filePath);
            const ext = extname(filePath);
            const mime = MIME_TYPES[ext] || 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': mime });
            res.end(data);
          } catch {
            sendError(res, 404, `File not found: ${filePath}`);
          }
          return;
        }

        if (pathname === '/api/tree/info') {
          const info = getRepoInfo();
          const session = findOrCreateSession('__tree__');
          sendJson(res, {
            ...info,
            hostname: hostname(),
            description: 'Repository file browser',
            capabilities: { reviews: true, revert: false, staleness: false },
            sessionId: session.id,
            github: githubRemote,
            editor: editorAvailable,
          });
          return;
        }

        if (pathname === '/api/viewed' && req.method === 'GET') {
          const ref = url.searchParams.get('ref');
          const hashByPath = buildViewedHashByPath(ref);
          sendJson(res, readViewed(ref, hashByPath));
          return;
        }

        if (pathname === '/api/viewed' && req.method === 'PUT') {
          try {
            const body = JSON.parse(await readBody(req));
            const { filePath: path, ref } = body;
            if (!path || typeof path !== 'string') {
              sendError(res, 400, 'Missing filePath');
              return;
            }
            const refParam = typeof ref === 'string' ? ref : null;
            const hash = buildViewedHashByPath(refParam).get(path);
            if (hash) {
              setViewedFile(viewedRefKey(refParam), path, hash);
            }
            sendJson(res, { ok: true });
          } catch (err) {
            sendError(res, 500, `Failed to mark file viewed: ${err}`);
          }
          return;
        }

        if (pathname === '/api/viewed' && req.method === 'DELETE') {
          // Params come via the query string, not a body: the devspaces proxy
          // strips request bodies from DELETE while still forwarding their
          // Content-Length, which would hang readBody() forever.
          const path = url.searchParams.get('filePath');
          if (!path) {
            sendError(res, 400, 'Missing filePath');
            return;
          }
          const refParam = url.searchParams.get('ref');
          unsetViewedFile(viewedRefKey(refParam), path);
          sendJson(res, { ok: true });
          return;
        }

        if (handleReviewRoute(req, res, pathname, url)) {
          return;
        }

        if (handleTourRoute(req, res, pathname, url)) {
          return;
        }

        let filePath = join(uiDir, pathname);
        let checkout: string | undefined;
        if (pathname === '/' || /^\/(?:diff|pr)\/*$/.test(pathname)) {
          filePath = join(filePath, 'index.html');
          if (pathname !== '/' && !url.searchParams.get('ref')) {
            if (registryInfo) checkout = `${hostname()}:${registryInfo.repoRoot}`;
          }
        }
        if (!existsSync(filePath)) {
          filePath = join(uiDir, 'index.html');
        } else if (/^\/assets\/[^/]+-[\w-]{8}\.(?:js|css)$/.test(pathname)) {
          res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
        }
        serveStatic(res, filePath, checkout);
      } catch (err) {
        if (!res.headersSent) {
          sendError(res, 500, `${err instanceof Error ? err.message : err}`);
        }
      }
    },
  );

  const closeFn = () => {
    deregisterInstance(process.pid);
    server.close();
  };

  return new Promise((resolve, reject) => {
    let currentPort = port;
    let retries = 0;
    const maxRetries = portIsExplicit ? 0 : 10;

    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && retries < maxRetries) {
        retries++;
        server.close();
        currentPort++;
        setTimeout(() => server.listen(currentPort), 200);
      } else if (err.code === 'EADDRINUSE' && portIsExplicit) {
        reject(new Error(`Port ${port} is already in use`));
      } else {
        reject(err);
      }
    };

    server.on('error', onError);
    server.on('listening', () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string') {
        if (effectiveRef) {
          findOrCreateSession(effectiveRef);
        }
        if (registryInfo) {
          registerInstance({
            pid: process.pid,
            port: addr.port,
            repoRoot: registryInfo.repoRoot,
            repoHash: registryInfo.repoHash,
            repoName: registryInfo.repoName,
            ref: effectiveRef || 'work',
            description: description || 'Unstaged changes',
            startedAt: new Date().toISOString(),
            version,
          });
        }
        resolve({ port: addr.port, close: closeFn });
      }
    });

    server.listen(currentPort);
  });
}
