import { randomUUID } from 'node:crypto';
import { getCurrentBranch } from '@diffity/git';
import type { PublishedThread } from '@diffity/github';
import { getDb } from './db.js';

interface RequestBody {
  instructions: string;
  threads: PublishedThread[];
}

export function createRequest(pr: string, head: string, { instructions, threads }: RequestBody) {
  if (typeof instructions !== 'string' || !Array.isArray(threads) || !threads.length ||
      threads.some(t => !t.url?.startsWith(pr + '#') || !Array.isArray(t.comments) || !t.comments.length || t.isResolved)) {
    throw new Error('Expected open PR conversations.');
  }
  const id = randomUUID();
  const db = getDb();
  const branch = getCurrentBranch();
  const insert = db.prepare(`INSERT INTO pr_requests
    (request, item, pr, head, branch, instructions, thread, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    threads.forEach((thread, index) => insert.run(id, index + 1, pr, head, branch,
      index === 0 ? instructions : '', thread.url, JSON.stringify(thread)));
  })();
  return { id };
}

export function readRequest(id: string, number: string) {
  const rows = getDb().prepare(`SELECT item, pr, head, branch, instructions, context, summary
    FROM pr_requests WHERE request = ? ORDER BY item`).all(id) as {
      item: number; pr: string; head: string; branch: string; instructions: string; context: string; summary: string | null;
    }[];
  const first = rows[0];
  if (!first || first.pr.split('/').pop() !== number || first.branch !== getCurrentBranch()) {
    throw new Error('Request unavailable for this PR and checkout.');
  }
  const { pr, head, branch, instructions } = first;
  return { pr, head, branch, instructions, threads: rows.map(({ item, context, summary }) =>
    ({ item, thread: JSON.parse(context), previousAnswer: summary })) };
}

export function answerRequest(id: string, item: string, summary: string, suggestion?: string) {
  if (!/^[1-9]\d*$/.test(item) || !summary.trim() || (suggestion?.length ?? 0) > 65536) {
    throw new Error('Expected an item, private summary and optional suggestion of at most 65,536 characters.');
  }
  const result = getDb().prepare(`UPDATE pr_requests SET summary = ?, suggestion = ?
    WHERE request = ? AND item = ? AND branch = ? AND summary IS NULL`)
    .run(summary.trim(), suggestion?.trim() || null, id, item, getCurrentBranch());
  if (!result.changes) throw new Error('Unknown or already answered request item in this checkout.');
}

export function getAnswers(pr: string, head: string) {
  return getDb().prepare(`SELECT request, thread, summary, suggestion FROM pr_requests
    WHERE rowid IN (SELECT max(rowid) FROM pr_requests WHERE pr = ? AND head = ? AND summary IS NOT NULL GROUP BY thread)`)
    .all(pr, head);
}

export function dismissSuggestion(pr: string, head: string, request: string, thread: string) {
  getDb().prepare('UPDATE pr_requests SET suggestion = NULL WHERE pr = ? AND head = ? AND request = ? AND thread = ?')
    .run(pr, head, request, thread);
}
