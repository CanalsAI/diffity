import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { exec, execSilent } from './exec.js';
import type { GitHubRemote, GitHubDetails } from './types.js';

const execFileAsync = promisify(execFile);

export function getRemote(): { owner: string; repo: string } | null {
  try {
    const url = exec('git remote get-url origin');
    const match = url.match(/github\.com[:/]([^/]+)\/([^/]+)/);
    if (match) {
      return { owner: match[1], repo: match[2].replace(/\.git$/, '') };
    }
    return null;
  } catch {
    return null;
  }
}

export function isCliInstalled(): boolean {
  return execSilent('gh --version');
}

export function isAuthenticated(): boolean {
  return execSilent('gh auth status');
}

export function detectRemote(): GitHubRemote | null {
  const remote = getRemote();
  if (!remote) {
    return null;
  }
  return remote;
}

export async function fetchDetails(): Promise<GitHubDetails | null> {
  const pr = await getPr();
  if (!pr) {
    return null;
  }

  return {
    prNumber: pr.number,
    prTitle: pr.title,
    prUrl: pr.url,
    prCreatedAt: pr.createdAt,
    headSha: pr.headSha,
  };
}

interface PrData {
  number: number;
  title: string;
  url: string;
  headSha: string;
  createdAt: string;
}

async function getPr(): Promise<PrData | null> {
  try {
    const { stdout } = await execFileAsync('gh', ['pr', 'view', '--json', 'number,title,url,headRefOid,createdAt']);
    const data = JSON.parse(stdout);
    if (data.number && data.url && data.headRefOid) {
      return {
        number: data.number,
        title: data.title,
        url: data.url,
        headSha: data.headRefOid,
        createdAt: data.createdAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function getReviewCommentCount(owner: string, repo: string, prNumber: number): Promise<number> {
  const { stdout } = await execFileAsync('gh', ['api', `repos/${owner}/${repo}/pulls/${prNumber}`, '--jq', '.review_comments']);
  const count = Number(stdout.trim());
  if (!stdout.trim() || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Invalid GitHub review comment count');
  }
  return count;
}
