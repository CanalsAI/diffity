import { randomUUID } from 'node:crypto';
import { getCurrentBranch } from '@diffity/git';
import { UnconfirmedComment, type PublishedThread } from '@diffity/github';
import { getDb } from './db.js';

interface RequestBody {
  instructions: string;
  threads?: PublishedThread[];
  selection?: { path: string; side: 'old' | 'new'; start: number; end: number; snippet: string; replyTo?: string; revision?: string };
}

export function createRequest(pr: string, head: string, { instructions, threads, selection }: RequestBody) {
  if (typeof instructions !== 'string') throw new Error('Expected instructions.');
  const id = randomUUID();
  const db = getDb();
  const branch = getCurrentBranch();
  const insert = db.prepare(`INSERT INTO pr_requests
    (request, item, pr, head, branch, instructions, thread, context, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`);
  if (selection) {
    const { path, side, start, end, snippet, replyTo, revision } = selection;
    if (threads || !instructions.trim() || typeof path !== 'string' || !path || typeof snippet !== 'string' ||
        (replyTo !== undefined && typeof replyTo !== 'string') || (revision !== undefined && typeof revision !== 'string') ||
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
  const rows = getDb().prepare(`SELECT item, pr, head, branch, instructions, context, summary, thread
    FROM pr_requests WHERE request = ? ORDER BY item`).all(id) as {
      item: number; thread: string; pr: string; head: string; branch: string; instructions: string; context: string; summary: string | null;
    }[];
  const first = rows[0];
  if (!first || first.pr.split('/').pop() !== number || first.branch !== getCurrentBranch()) {
    throw new Error('Request unavailable for this PR and checkout.');
  }
  const { pr, head, branch, instructions } = first;
  return { pr, head, branch, instructions, threads: rows.map(({ item, context, summary, thread }) =>
    ({ item, thread: JSON.parse(context), previousAnswer: summary, canSuggest: thread !== id && !summary })) };
}

export function answerRequest(id: string, item: string, summary: string, suggestion?: string) {
  if (!/^[1-9]\d*$/.test(item) || !summary.trim() || (suggestion?.length ?? 0) > 65536) {
    throw new Error('Expected an item, private summary and optional suggestion of at most 65,536 characters.');
  }
  const result = getDb().prepare(`UPDATE pr_requests SET summary = ?, suggestion = CASE WHEN thread != request THEN ? END,
    context = CASE WHEN thread = request THEN json_remove(context, '$.selection.conversation')
      ELSE json_object('url', thread, 'version', json_extract(context, '$.version'),
        'observedAt', json_extract(context, '$.observedAt')) END
    WHERE request = ? AND item = ? AND branch = ? AND summary IS NULL`)
    .run(summary.trim(), suggestion?.trim() || null, id, item, getCurrentBranch());
  if (!result.changes) throw new Error('Unknown or already answered request item in this checkout.');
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
  pendingBranch: string | null;
  summary: string | null;
  suggestion: string | null;
  instructions: string;
  created: number;
  selection?: RequestBody['selection'];
}

interface AnswerScope {
  revision?: string;
  earlier?: boolean;
  thread?: string;
  branch?: string;
}

const visible = `pr = @pr AND (summary IS NOT NULL OR created >= unixepoch('now', '-1 day'))`;
const outdated = `thread = request AND json_extract(context, '$.selection.revision') != @revision`;

export function getAnswers(pr: string, head: string, historyOnly = false, scope: AnswerScope = {}) {
  const { revision, earlier, thread, branch = getCurrentBranch() } = scope;
  const filter = thread ? 'thread = @thread' : earlier ? outdated :
    `thread != request OR json_extract(context, '$.selection.revision') = @revision
      OR (json_extract(context, '$.selection.revision') IS NULL AND head = @head)
      OR (@revision IS NULL AND json_extract(context, '$.selection.revision') IS NOT NULL)`;
  // The same PR may be checked out under a different local name. Only the
  // current branch can supply a publishable suggestion or claim one for posting.
  const rows = getDb().prepare(`SELECT request, thread, summary,
    CASE WHEN NOT @history AND branch = @branch THEN suggestion END AS suggestion,
    CASE WHEN summary IS NULL AND branch != @branch THEN branch END AS pendingBranch,
    CASE WHEN item = 1 THEN instructions ELSE (
      SELECT first.instructions FROM pr_requests AS first WHERE first.request = r.request AND first.item = 1
    ) END AS instructions, created,
    json_extract(context, '$.version') AS version,
    json_remove(json_extract(context, '$.selection'), '$.conversation') AS anchor,
    summary IS NOT NULL OR json_extract(context, '$.delivered') IS 1 AS confirmed
    FROM pr_requests AS r WHERE ${visible} AND (@history OR @revision IS NOT NULL OR branch = @branch)
      AND (${filter}) ORDER BY rowid DESC`)
    .all({ pr, head, branch, history: Number(historyOnly), revision: revision ?? null, thread }) as (Answer & { anchor: string | null })[];
  const answers = new Map<string, Answer>();
  for (const { anchor, ...row } of rows) {
    if (anchor && row.thread === row.request) row.selection = JSON.parse(anchor);
    const latest = answers.get(row.thread);
    // For the same conversation, prefer a late reply, then a request the
    // agent can answer on this checkout, then one from another branch.
    if (latest && (latest.version !== row.version || latest.summary)) continue;
    if (!latest || row.summary || (latest.pendingBranch && !row.pendingBranch)) answers.set(row.thread, row);
  }
  return [...answers.values()];
}

export function reviewAnswers(pr: string, head: string, historyOnly: boolean, revision: string, earlier: boolean) {
  const answers = getAnswers(pr, head, historyOnly, { revision, earlier });
  const { count } = earlier ? { count: 0 } : getDb().prepare(`SELECT count(*) AS count FROM pr_requests
    WHERE ${visible} AND ${outdated} AND json_extract(context, '$.selection.replyTo') IS NULL`)
    .get({ pr, revision }) as { count: number };
  return { answers, earlierCount: count };
}

// Read only the requested items and retries of those same threads. A late answer
// to a previous attempt also ends the wait for this version of a conversation.
export function pendingAnswers(pr: string, ids: string[], branch = getCurrentBranch()) {
  // Start with the IDs so SQLite uses the request key instead of scanning every row for the PR.
  return getDb().prepare(`SELECT thread, json_extract(context, '$.delivered') IS 1 AS confirmed
    FROM json_each(@ids) AS ids CROSS JOIN pr_requests AS pending ON pending.request = ids.value
    WHERE ${visible} AND branch = @branch AND summary IS NULL
      AND (thread = request OR NOT EXISTS (
        SELECT 1 FROM pr_requests WHERE ${visible} AND thread = pending.thread AND
          ((rowid > pending.rowid AND (branch = @branch OR summary IS NOT NULL)) OR
            (summary IS NOT NULL AND json_extract(context, '$.version') IS json_extract(pending.context, '$.version')))
      ))`).all({ pr, branch, ids: JSON.stringify(ids) });
}

export function cancelRequest(pr: string, request: string) {
  getDb().prepare('DELETE FROM pr_requests WHERE pr = ? AND branch = ? AND request = ? AND summary IS NULL').run(pr, getCurrentBranch(), request);
}

export function dismissSuggestion(pr: string, request: string, thread: string) {
  return getDb().prepare('UPDATE pr_requests SET suggestion = NULL WHERE pr = ? AND branch = ? AND request = ? AND thread = ? AND suggestion IS NOT NULL')
    .run(pr, getCurrentBranch(), request, thread).changes;
}

// Claim the draft before calling GitHub so two tabs cannot post it concurrently.
export async function publishSuggestion(pr: string, head: string, draft: { request: string; thread: string }, post: () => Promise<void>) {
  const db = getDb();
  const { request, thread } = draft;
  const branch = getCurrentBranch();
  const original = db.transaction(() => {
    const row = getAnswers(pr, head, false, { thread, branch })[0];
    if (row?.request !== request || !row?.suggestion) {
      throw new Error('This draft is no longer available. Refresh the PR.');
    }
    dismissSuggestion(pr, request, thread);
    return row.suggestion;
  }).immediate();
  try {
    await post();
  } catch (error) {
    if (error instanceof UnconfirmedComment) throw error;
    db.prepare('UPDATE pr_requests SET suggestion = ? WHERE pr = ? AND branch = ? AND request = ? AND thread = ?')
      .run(original, pr, branch, request, thread);
    throw error;
  }
}
