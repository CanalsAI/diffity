import { randomUUID } from 'node:crypto';
import { getCurrentBranch } from '@diffity/git';
import type { PublishedThread } from '@diffity/github';
import { getDb } from './db.js';

interface RequestBody {
  instructions: string;
  threads?: PublishedThread[];
  selection?: { path: string; side: 'old' | 'new'; start: number; end: number; snippet: string };
}

export function createRequest(pr: string, head: string, { instructions, threads, selection }: RequestBody) {
  if (typeof instructions !== 'string') throw new Error('Expected instructions.');
  const id = randomUUID();
  const db = getDb();
  const branch = getCurrentBranch();
  const insert = db.prepare(`INSERT INTO pr_requests
    (request, item, pr, head, branch, instructions, thread, context, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`);
  if (selection) {
    const { path, side, start, end, snippet } = selection;
    if (threads || !instructions.trim() || typeof path !== 'string' || !path || typeof snippet !== 'string' ||
        !['old', 'new'].includes(side) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new Error('Expected a selection and instructions.');
    }
    // Each question has its own answer, even for repeated selections of the same lines.
    insert.run(id, 1, pr, head, branch, instructions, id, JSON.stringify({ selection }));
    return { id };
  }
  if (!Array.isArray(threads) || !threads.length ||
      threads.some(t => !t.url?.startsWith(pr + '#') || !Array.isArray(t.comments) || !t.comments.length || t.isResolved)) {
    throw new Error('Expected open PR conversations.');
  }
  db.transaction(() => {
    const conflict = db.prepare(`SELECT 1 FROM pr_requests WHERE pr = ? AND branch = ? AND thread = ?
      AND (summary IS NOT NULL OR (created >= unixepoch('now', '-1 day') AND json_extract(context, '$.delivered') = 1))
      AND (json_extract(context, '$.version') = ? OR json_extract(context, '$.observedAt') > ?) LIMIT 1`);
    for (const thread of threads) {
      if (conflict.get(pr, branch, thread.url, thread.version, thread.observedAt ?? 0)) {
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

export function answerRequest(id: string, item: string, summary: string) {
  if (!/^[1-9]\d*$/.test(item) || !summary.trim()) {
    throw new Error('Expected an item and private summary.');
  }
  const result = getDb().prepare(`UPDATE pr_requests SET summary = ?,
    context = json_object('url', thread, 'version', json_extract(context, '$.version'),
      'observedAt', json_extract(context, '$.observedAt'))
    WHERE request = ? AND item = ? AND branch = ? AND summary IS NULL`)
    .run(summary.trim(), id, item, getCurrentBranch());
  if (!result.changes) throw new Error('Unknown or already answered request item in this checkout.');
  getDb().prepare(`UPDATE pr_requests SET instructions = ''
    WHERE request = ? AND NOT EXISTS (SELECT 1 FROM pr_requests WHERE request = ? AND summary IS NULL)`).run(id, id);
}

export function confirmDelivery(pr: string, request: string) {
  getDb().prepare(`UPDATE pr_requests SET context = json_set(context, '$.delivered', 1)
    WHERE pr = ? AND branch = ? AND request = ? AND summary IS NULL AND json_extract(context, '$.delivered') IS NULL`).run(pr, getCurrentBranch(), request);
}

interface Answer {
  request: string;
  thread: string;
  version: string | null;
  confirmed: number;
  summary: string | null;
}

export function getAnswers(pr: string, head: string) {
  const rows = getDb().prepare(`SELECT request, thread, summary, json_extract(context, '$.version') AS version,
    summary IS NOT NULL OR json_extract(context, '$.delivered') IS 1 AS confirmed
    FROM pr_requests WHERE pr = ? AND branch = ? AND (thread != request OR head = ?)
      AND (summary IS NOT NULL OR created >= unixepoch('now', '-1 day')) ORDER BY rowid DESC`)
    .all(pr, getCurrentBranch(), head) as Answer[];
  const answers = new Map<string, Answer>();
  for (const row of rows) {
    const latest = answers.get(row.thread);
    // A late answer to an earlier attempt still applies to the same conversation.
    if (!latest || (row.version === latest.version && !latest.summary && row.summary)) answers.set(row.thread, row);
  }
  return [...answers.values()];
}

export function cancelRequest(pr: string, request: string) {
  getDb().prepare('DELETE FROM pr_requests WHERE pr = ? AND branch = ? AND request = ? AND summary IS NULL').run(pr, getCurrentBranch(), request);
}
