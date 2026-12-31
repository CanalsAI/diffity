import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);
export async function publishedApi(...args: string[]) {
  const { stdout } = await run('gh', ['api', '--hostname', 'github.com', ...args], {
    timeout: 45_000, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

export async function matchesPublishedRepository(origin: string, base: string, head?: string, read = publishedApi) {
  const matches = (name: string) => name.toLowerCase() === base.toLowerCase() || name.toLowerCase() === head?.toLowerCase();
  if (matches(origin)) return true;
  // GitHub redirects old repository names even when the local remote hasn't been updated.
  try {
    return matches((await read('repos/' + origin, '--jq', '.full_name')).trim());
  } catch {
    return false;
  }
}

interface PullFile {
  filename: string; sha: string; previous_filename?: string; status: string; patch?: string;
}

const diffHeader = 'Accept: application/vnd.github.diff';

// GitHub can abbreviate the same blob IDs differently on consecutive reads.
// Keep the original IDs for blob lookups. Only normalize index headers for comparison.
function comparablePatch(patch: string) {
  return patch.replace(/^index ([0-9a-f]{7})[0-9a-f]*\.\.([0-9a-f]{7})[0-9a-f]*(?= |$)/gm, 'index $1..$2');
}

function parsePatchResponse(response: string) {
  const separator = /\r?\n\r?\n/.exec(response);
  if (!separator) return null;
  const etag = /^etag: ("[^"\r\n]+")$/im.exec(response.slice(0, separator.index))?.[1];
  return { patch: response.slice(separator.index + separator[0].length), etag };
}

async function readPatch(endpoint: string, read: typeof publishedApi, snapshot?: Promise<Pull>): Promise<{ patch: string; etag?: string; partial?: boolean }> {
  try {
    if (snapshot) {
      const early = parsePatchResponse(await read('-H', diffHeader, '--include', endpoint));
      if (early?.etag) return early;

      // Without a validator, fall back to reading the patch after the snapshot.
      await snapshot;
    }
    return { patch: await read('-H', diffHeader, endpoint) };
  } catch (error) {
    // gh writes GitHub's structured diff-limit error to stdout.
    const { stdout } = error as { stdout?: string };
    if (!stdout || !/"code"\s*:\s*"too_large"|diff exceeded the maximum/i.test(stdout)) throw error;
  }

  if (snapshot) await snapshot;
  // Keep the preview bounded. GitHub can omit individual patches, too.
  const files: PullFile[] = JSON.parse(await read(endpoint + '/files?per_page=100'));
  const patches: string[] = [];
  for (const { filename, sha, previous_filename, status, patch } of files) {
    if (!patch) continue;
    const from = previous_filename ?? filename;
    const header = [`diff --git ${JSON.stringify('a/' + from)} ${JSON.stringify('b/' + filename)}`];
    // The files endpoint only provides the new blob for edits and renames.
    if (sha && status !== 'added' && status !== 'removed') header.push(`index 0000000..${sha}`);
    if (status === 'added') header.push('--- /dev/null');
    if (status === 'removed') header.push('+++ /dev/null');
    if (status === 'renamed') header.push('rename from ' + JSON.stringify(from), 'rename to ' + JSON.stringify(filename));
    patches.push(...header, patch);
  }
  return { patch: patches.join('\n'), partial: true };
}

async function unchangedPatch(endpoint: string, etag: string, patch: string, read: typeof publishedApi) {
  try {
    const response = await read('-H', diffHeader, '-H', 'If-None-Match: ' + etag, '--include', endpoint);
    const current = parsePatchResponse(response);
    return current !== null && comparablePatch(current.patch) === comparablePatch(patch);
  } catch (error) {
    // gh exits with status 1 even for a successful conditional read.
    if (/^HTTP\/[\d.]+ 304\b/.test((error as { stdout?: string }).stdout ?? '')) return true;
    throw error;
  }
}

interface Entry {
  url: string;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  viewerDidAuthor?: boolean;
  id?: string;
  updatedAt?: string;
  viewerCanUpdate?: boolean;
  viewerCanDelete?: boolean;
}
interface Review extends Entry { state: string; submittedAt: string | null }
interface Reply extends Entry { diffHunk: string; state: 'PENDING' | 'SUBMITTED' }
interface Page<T> { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string } }
interface Anchors { subjectType: 'FILE' | 'LINE'; path: string; line: number | null; diffSide: 'LEFT' | 'RIGHT'; isOutdated: boolean; isResolved: boolean; viewerCanReply: boolean; viewerCanResolve: boolean; viewerCanUnresolve: boolean }
interface Thread extends Anchors { originalLine: number | null; id: string; comments: Page<Reply> }
export interface PublishedThread extends Partial<Anchors> {
  version?: string;
  observedAt?: number;
  url: string;
  id?: string;
  hunk?: string;
  comments: {
    author: string | null; body: string; at: string; own?: boolean;
    actions?: { id: string; updatedAt: string; canEdit: boolean; canDelete: boolean };
  }[];
}

const pageInfo = 'pageInfo { hasNextPage endCursor }';
const entry = 'url author { login } body createdAt viewerDidAuthor';
const comment = entry + ' id updatedAt viewerCanUpdate viewerCanDelete';
const replies = (after = '') => `comments(first:50${after}) { ${pageInfo} nodes { ${comment} diffHunk state } }`;
const fields = {
  comments: comment,
  reviews: entry + ' submittedAt state',
  reviewThreads: 'id path line originalLine subjectType diffSide isOutdated isResolved viewerCanReply viewerCanResolve viewerCanUnresolve ' + replies(),
};
interface Connections { comments: Page<Entry>; reviews: Page<Review>; reviewThreads: Page<Thread> }
interface Pull extends Connections {
  viewerDidAuthor: boolean;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  baseRefName: string;
  headRepository?: { nameWithOwner: string } | null;
  url: string; title: string; changedFiles: number; headRefName: string; headRefOid: string; baseRefOid: string;
}

function connection(name: keyof Connections, after = '') {
  return `${name}(first:50${after}) { ${pageInfo} nodes { ${fields[name]} } }`;
}

async function collect<T>(page: Page<T>, next: (cursor: string) => Promise<Page<T>>) {
  const result = [...page.nodes];
  while (page.pageInfo.hasNextPage) {
    page = await next(page.pageInfo.endCursor);
    result.push(...page.nodes);
  }
  return result;
}

export async function getPublishedReview(owner: string, repo: string, number: number, read = publishedApi, knownPatch?: string | null) {
  let queryCount = 0;
  async function query<T>(query: string, variables: string[]): Promise<T> {
    queryCount++;
    return JSON.parse(await read('graphql', '-f', 'query=' + query, ...variables)).data;
  }
  async function pull<T>(selection: string, cursor?: string): Promise<T> {
    const vars = ['-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'pr=' + number];
    if (cursor) vars.push('-f', 'cursor=' + cursor);
    const data = await query<{ repository: { pullRequest: T | null } | null }>(
      `query($owner:String!, $repo:String!, $pr:Int!${cursor ? ', $cursor:String!' : ''}) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$pr) { ${selection} } }
      }`, vars);
    if (!data.repository?.pullRequest) throw new Error('Pull request unavailable on GitHub.');
    return data.repository.pullRequest;
  }
  const revisions = 'baseRefOid headRefOid';
  const observedAt = Date.now();
  const endpoint = `repos/${owner}/${repo}/pulls/${number}`;
  const details = pull<Pull>([revisions, 'url title state mergeable baseRefName changedFiles headRefName viewerDidAuthor headRepository { nameWithOwner }',
    connection('comments'), connection('reviews'), connection('reviewThreads')].join(' '));
  const [snapshot, early] = await Promise.all([details, knownPatch ? null : readPatch(endpoint, read, details)]);
  function all<K extends keyof Connections, T>(name: K, page: Page<T>) {
    return collect(page, async cursor => (await pull<Record<K, Page<T>>>(connection(name, ', after:$cursor'), cursor))[name]);
  }
  const reusePatch = knownPatch === snapshot.baseRefOid + '..' + snapshot.headRefOid;
  const [diff, comments, reviews, threads] = await Promise.all([
    reusePatch ? null : early ?? readPatch(endpoint, read),
    all('comments', snapshot.comments), all('reviews', snapshot.reviews), all('reviewThreads', snapshot.reviewThreads),
  ]);
  const format = (c: Entry, at = c.createdAt) => ({
    author: c.author?.login ?? null, body: c.body, own: c.viewerDidAuthor, at,
    actions: c.viewerDidAuthor && c.id && c.updatedAt
      ? { id: c.id, updatedAt: c.updatedAt, canEdit: !!c.viewerCanUpdate, canDelete: !!c.viewerCanDelete }
      : undefined,
  });
  const discussion: PublishedThread[] = [
    ...comments.map(c => ({ url: c.url, comments: [format(c)] })),
    ...reviews.filter(r => r.state !== 'PENDING' && r.body.trim()).map(r => ({ url: r.url, comments: [format(r, r.submittedAt ?? r.createdAt)] })),
  ];
  for (const { id, comments, originalLine, ...anchor } of threads) {
    const entries = await collect(comments, async cursor => {
      const data = await query<{ node: { comments: Page<Reply> } }>(
        `query($id:ID!, $cursor:String!) { node(id:$id) { ... on PullRequestReviewThread { ${replies(', after:$cursor')} } } }`,
        ['-f', 'id=' + id, '-f', 'cursor=' + cursor]);
      return data.node.comments;
    });
    const published = entries.filter(c => c.state === 'SUBMITTED');
    if (entries[0]?.state !== 'SUBMITTED') continue;
    if (anchor.subjectType === 'LINE' && anchor.diffSide === 'LEFT' && !anchor.isOutdated) anchor.line ??= originalLine;
    discussion.push({ id, ...anchor, url: entries[0].url, hunk: entries[0].diffHunk, comments: published.map(c => format(c)) });
  }
  // Either concurrent read could have landed before a push. Verify both after they finish.
  if (!reusePatch || queryCount > 1) {
    const [current, unchanged] = await Promise.all([
      pull<Pick<Pull, 'baseRefOid' | 'headRefOid'>>(revisions),
      early?.etag ? unchangedPatch(endpoint, early.etag, early.patch, read) : true,
    ]);
    if (!unchanged || snapshot.baseRefOid !== current.baseRefOid || snapshot.headRefOid !== current.headRefOid) {
      throw new Error('The PR changed while loading. Try again to read the latest revision.');
    }
  }
  for (const thread of discussion) {
    thread.observedAt = observedAt;
    const content = JSON.stringify(thread.comments, ['author', 'body', 'own', 'at']);
    thread.version = createHash('sha256').update(content).digest('hex');
  }
  const review = { url: snapshot.url, title: snapshot.title, branch: snapshot.headRefName, fileCount: snapshot.changedFiles,
    ...(reviews.length ? { ownReviewUrls: reviews.filter(r => r.viewerDidAuthor).map(r => r.url) } : {}),
    state: snapshot.state, pendingReview: reviews.some(r => r.state === 'PENDING' && r.viewerDidAuthor),
    viewerDidAuthor: snapshot.viewerDidAuthor, baseBranch: snapshot.baseRefName, mergeable: snapshot.state === 'OPEN' ? snapshot.mergeable : null,
    head: snapshot.headRefOid, base: snapshot.baseRefOid, headRepository: snapshot.headRepository?.nameWithOwner,
    threads: discussion.sort((a, b) => a.comments[0].at.localeCompare(b.comments[0].at)) };
  if (diff === null) return { ...review, patch: null, revision: null };
  const { patch } = diff;
  // The target branch can advance without changing the PR's diff.
  const revision = createHash('sha256').update(snapshot.headRefOid).update(comparablePatch(patch)).digest('hex');
  return { ...review, patch, revision, ...(diff.partial && { partial: true }) };
}
export async function getPublishedBlob(owner: string, repo: string, oid: string, read = publishedApi): Promise<string[] | null> {
  const query = `query($owner:String!, $repo:String!, $oid:String!) {
    repository(owner:$owner,name:$repo) { object(expression:$oid) { ... on Blob { text isTruncated } } }
  }`;
  const response = await read('graphql', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-f', 'oid=' + oid);
  const blob = JSON.parse(response).data.repository?.object;
  if (blob?.text == null || blob.isTruncated) return null;
  const lines: string[] = blob.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export type PublishedReviewResponse = Awaited<ReturnType<typeof getPublishedReview>>;
export type PublishedReview = Extract<PublishedReviewResponse, { patch: string }>;
