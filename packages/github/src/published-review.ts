import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);
async function api(...args: string[]) {
  const { stdout } = await run('gh', ['api', '--hostname', 'github.com', ...args], {
    timeout: 45_000, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

interface PullFile {
  filename: string; sha: string; previous_filename?: string; status: string; patch?: string;
}

async function readPatch(endpoint: string, read: typeof api) {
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

interface Pull {
  url: string; title: string; changedFiles: number; headRefName: string; headRefOid: string; baseRefOid: string;
}

export async function getPublishedReview(owner: string, repo: string, number: number, read = api) {
  async function pull<T>(selection: string): Promise<T> {
    const query = `query($owner:String!, $repo:String!, $pr:Int!) {
      repository(owner:$owner,name:$repo) { pullRequest(number:$pr) { ${selection} } }
    }`;
    const response = await read('graphql', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'pr=' + number);
    const data = JSON.parse(response).data as { repository: { pullRequest: T | null } | null };
    if (!data.repository?.pullRequest) throw new Error('Pull request unavailable on GitHub.');
    return data.repository.pullRequest;
  }
  const revisions = 'baseRefOid headRefOid';
  const snapshot = await pull<Pull>(revisions + ' url title changedFiles headRefName');
  const patch = await readPatch(`repos/${owner}/${repo}/pulls/${number}`, read);
  // The diff endpoint always serves the latest patch. Check that the revision still matches.
  const current = await pull<Pick<Pull, 'baseRefOid' | 'headRefOid'>>(revisions);
  if (snapshot.baseRefOid !== current.baseRefOid || snapshot.headRefOid !== current.headRefOid) {
    throw new Error('The PR changed while loading. Try again to read the latest revision.');
  }
  // The target branch can advance without changing the PR's diff.
  const revision = createHash('sha256').update(snapshot.headRefOid).update(patch).digest('hex');
  return { revision, url: snapshot.url, title: snapshot.title, branch: snapshot.headRefName, fileCount: snapshot.changedFiles,
    head: snapshot.headRefOid, base: snapshot.baseRefOid, patch };
}
export async function getPublishedBlob(owner: string, repo: string, oid: string): Promise<string[] | null> {
  const query = `query($owner:String!, $repo:String!, $oid:String!) {
    repository(owner:$owner,name:$repo) { object(expression:$oid) { ... on Blob { text isTruncated } } }
  }`;
  const response = await api('graphql', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-f', 'oid=' + oid);
  const blob = JSON.parse(response).data.repository?.object;
  return blob?.text != null && !blob.isTruncated ? blob.text.split('\n') : null;
}

export type PublishedReview = Awaited<ReturnType<typeof getPublishedReview>>;
