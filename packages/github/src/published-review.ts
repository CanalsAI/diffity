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

interface PullFile {
  filename: string; sha: string; previous_filename?: string; status: string; patch?: string;
}

async function readPatch(endpoint: string, read: typeof publishedApi) {
  try {
    return await read('-H', 'Accept: application/vnd.github.diff', endpoint);
  } catch (error) {
    // gh writes GitHub's structured diff-limit error to stdout.
    const { stdout } = error as { stdout?: string };
    if (!stdout || !/"code"\s*:\s*"too_large"|diff exceeded the maximum/i.test(stdout)) throw error;
  }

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
  return patches.join('\n');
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
  const snapshot = await pull<Pull>([revisions, 'url title changedFiles headRefName',
    connection('comments'), connection('reviews'), connection('reviewThreads')].join(' '));
  function all<K extends keyof Connections, T>(name: K, page: Page<T>) {
    return collect(page, async cursor => (await pull<Record<K, Page<T>>>(connection(name, ', after:$cursor'), cursor))[name]);
  }
  const endpoint = `repos/${owner}/${repo}/pulls/${number}`;
  const reusePatch = knownPatch === snapshot.baseRefOid + '..' + snapshot.headRefOid;
  const [patch, comments, reviews, threads] = await Promise.all([
    reusePatch ? null : readPatch(endpoint, read),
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
  // A patch download or extra pages can span a push. A single snapshot needs no second check.
  if (!reusePatch || queryCount > 1) {
    const current = await pull<Pick<Pull, 'baseRefOid' | 'headRefOid'>>(revisions);
    if (snapshot.baseRefOid !== current.baseRefOid || snapshot.headRefOid !== current.headRefOid) {
      throw new Error('The PR changed while loading. Try again to read the latest revision.');
    }
  }
  for (const thread of discussion) {
    thread.observedAt = observedAt;
    const content = JSON.stringify(thread.comments, ['author', 'body', 'own', 'at']);
    thread.version = createHash('sha256').update(content).digest('hex');
  }
  const review = { url: snapshot.url, title: snapshot.title, branch: snapshot.headRefName, fileCount: snapshot.changedFiles,
    head: snapshot.headRefOid, base: snapshot.baseRefOid,
    threads: discussion.sort((a, b) => a.comments[0].at.localeCompare(b.comments[0].at)) };
  if (patch === null) return { ...review, patch: null, revision: null };
  // The target branch can advance without changing the PR's diff.
  const revision = createHash('sha256').update(snapshot.headRefOid).update(patch).digest('hex');
  return { ...review, patch, revision };
}
export async function getPublishedBlob(owner: string, repo: string, oid: string): Promise<string[] | null> {
  const query = `query($owner:String!, $repo:String!, $oid:String!) {
    repository(owner:$owner,name:$repo) { object(expression:$oid) { ... on Blob { text isTruncated } } }
  }`;
  const response = await publishedApi('graphql', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-f', 'oid=' + oid);
  const blob = JSON.parse(response).data.repository?.object;
  return blob?.text != null && !blob.isTruncated ? blob.text.split('\n') : null;
}

export type PublishedReviewResponse = Awaited<ReturnType<typeof getPublishedReview>>;
export type PublishedReview = Extract<PublishedReviewResponse, { patch: string }>;
