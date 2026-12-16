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
    (request, item, pr, head, branch, instructions, thread, context, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`);
  db.transaction(() => {
    const conflict = db.prepare(`SELECT 1 FROM pr_requests WHERE pr = ? AND thread = ?
      AND (summary IS NOT NULL OR (created >= unixepoch('now', '-1 day') AND json_extract(context, '$.delivered') = 1))
      AND (json_extract(context, '$.version') = ? OR json_extract(context, '$.observedAt') > ?) LIMIT 1`);
    for (const thread of threads) {
      if (conflict.get(pr, thread.url, thread.version, thread.observedAt ?? 0)) {
        throw new Error('This conversation was already sent or has newer feedback. Refresh the PR.');
      }
    }
    threads.forEach((thread, index) => insert.run(id, index + 1, pr, head, branch,
      index === 0 ? instructions : '', thread.url, JSON.stringify(thread)));
  }).immediate();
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
  const result = getDb().prepare(`UPDATE pr_requests SET summary = ?, suggestion = ?,
    context = json_object('url', thread, 'version', json_extract(context, '$.version'),
      'observedAt', json_extract(context, '$.observedAt'))
    WHERE request = ? AND item = ? AND branch = ? AND summary IS NULL`)
    .run(summary.trim(), suggestion?.trim() || null, id, item, getCurrentBranch());
  if (!result.changes) throw new Error('Unknown or already answered request item in this checkout.');
  getDb().prepare(`UPDATE pr_requests SET instructions = ''
    WHERE request = ? AND NOT EXISTS (SELECT 1 FROM pr_requests WHERE request = ? AND summary IS NULL)`).run(id, id);
}

export function confirmDelivery(pr: string, request: string) {
  getDb().prepare(`UPDATE pr_requests SET context = json_set(context, '$.delivered', 1)
    WHERE pr = ? AND request = ? AND summary IS NULL AND json_extract(context, '$.delivered') IS NULL`).run(pr, request);
}

export function getAnswers(pr: string) {
  return getDb().prepare(`SELECT request, thread, summary, suggestion, json_extract(context, '$.version') AS version,
    summary IS NOT NULL OR json_extract(context, '$.delivered') IS 1 AS confirmed
    FROM pr_requests WHERE rowid IN (SELECT max(rowid) FROM pr_requests WHERE pr = ?
      AND (summary IS NOT NULL OR created >= unixepoch('now', '-1 day')) GROUP BY thread)`)
    .all(pr) as {
      request: string; thread: string; version: string | null; confirmed: number; summary: string | null; suggestion: string | null;
    }[];
}

export function cancelRequest(pr: string, request: string) {
  getDb().prepare('DELETE FROM pr_requests WHERE pr = ? AND request = ? AND summary IS NULL').run(pr, request);
}

export function dismissSuggestion(pr: string, request: string, thread: string) {
  return getDb().prepare('UPDATE pr_requests SET suggestion = NULL WHERE pr = ? AND request = ? AND thread = ? AND suggestion IS NOT NULL')
    .run(pr, request, thread).changes;
}

// Claim the draft before calling GitHub so two tabs cannot post it concurrently.
export async function publishSuggestion(pr: string, draft: { request: string; thread: string }, post: () => Promise<void>) {
  const db = getDb();
  const { request, thread } = draft;
  const original = db.transaction(() => {
    const row = db.prepare(`SELECT request, suggestion FROM pr_requests
      WHERE pr = ? AND thread = ? ORDER BY rowid DESC LIMIT 1`).get(pr, thread) as
      { request: string; suggestion: string | null } | undefined;
    if (row?.request !== request || !row?.suggestion) {
      throw new Error('This draft is no longer available. Refresh the PR.');
    }
    dismissSuggestion(pr, request, thread);
    return row.suggestion;
  }).immediate();
  try {
    await post();
  } catch (error) {
    db.prepare('UPDATE pr_requests SET suggestion = ? WHERE pr = ? AND request = ? AND thread = ?')
      .run(original, pr, request, thread);
    throw error;
  }
}
