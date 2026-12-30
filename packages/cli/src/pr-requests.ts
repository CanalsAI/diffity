import { randomUUID } from 'node:crypto';
import { getCurrentBranch } from '@diffity/git';
import { UnconfirmedComment, type PublishedThread } from '@diffity/github';
import { getDb } from './db.js';

interface RequestBody {
  instructions: string;
  threads?: PublishedThread[];
  followUp?: { replyTo: string; thread: PublishedThread; regenerate?: boolean };
  selection?: { reviewer?: { finding?: { id: string; body: string } }; path: string; side: 'old' | 'new'; start: number; end: number; snippet: string; replyTo?: string; revision?: string };
}

export function createRequest(pr: string, head: string, { instructions, threads, selection, followUp }: RequestBody, revision?: string) {
  if (typeof instructions !== 'string') throw new Error('Expected instructions.');
  const id = randomUUID();
  const db = getDb();
  const branch = getCurrentBranch();
  const insert = db.prepare(`INSERT INTO pr_requests
    (request, item, pr, head, branch, instructions, thread, context, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`);
  if (followUp) {
    const { thread, replyTo } = followUp;
    if (threads || selection || !instructions.trim() || !thread?.url?.startsWith(pr + '#') ||
        !Array.isArray(thread.comments) || !thread.comments.length) {
      throw new Error('Expected a follow-up to an answered PR conversation.');
    }
    return db.transaction(() => {
      const answers = new Map(getAnswers(pr, head, false, revision).map(answer => [answer.thread, answer]));
      const root = answers.get(thread.url);
      if (!root?.summary || root.version !== thread.version || (root.followUps?.at(-1) ?? root.request) !== replyTo) {
        throw new Error('This conversation changed. Refresh the PR before replying.');
      }
      const privateConversation = [thread.url, ...(root.followUps ?? [])].map(key => {
        const turn = answers.get(key);
        if (!turn?.summary) throw new Error('Wait for the agent to answer before replying.');
        return { question: turn.instructions, answer: turn.summary };
      });
      const regenerate = followUp.regenerate === true;
      if (regenerate && (root.replied || thread.isResolved || (thread.id && !thread.viewerCanReply))) {
        throw new Error('This conversation is no longer open for replies.');
      }
      const context = { ...thread, replyTo: root.request, privateConversation, regenerate };
      insert.run(id, 1, pr, head, branch, instructions, id, JSON.stringify(context));
      return { id };
    })();
  }
  if (selection) {
    const { path, side, start, end, snippet, replyTo, revision } = selection;
    const general = selection.reviewer && path === '__general__' && start === 0 && end === 0;
    if (threads || !instructions.trim() || typeof path !== 'string' || !path || typeof snippet !== 'string' ||
        (replyTo !== undefined && typeof replyTo !== 'string') || (revision !== undefined && typeof revision !== 'string') ||
        !['old', 'new'].includes(side) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || (!general && start < 1) || end < start) {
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
  return { pr, head, branch, instructions, threads: rows.map(({ item, context, summary, thread }) => {
    const data = JSON.parse(context);
    return { item, thread: data, previousAnswer: summary, canSuggest: !summary && (thread !== id || data.regenerate === true) };
  }) };
}

export function answerRequest(id: string, item: string, summary: string, suggestion?: string) {
  if (!/^[1-9]\d*$/.test(item) || !summary.trim() || (suggestion?.length ?? 0) > 65536) {
    throw new Error('Expected an item, private summary and optional suggestion of at most 65,536 characters.');
  }
  const draft = suggestion?.trim() || null;
  const result = getDb().prepare(`UPDATE pr_requests SET summary = ?, suggestion = CASE
      WHEN thread != request OR json_extract(context, '$.regenerate') = 1 THEN ? END,
    context = CASE WHEN thread = request AND json_extract(context, '$.replyTo') IS NOT NULL
      THEN json_object('url', json_extract(context, '$.url'), 'replyTo', json_extract(context, '$.replyTo'),
        'regenerated', json_extract(context, '$.regenerate') = 1 AND ? IS NOT NULL)
      WHEN thread = request THEN json_remove(context, '$.selection.conversation')
      ELSE json_object('url', thread, 'version', json_extract(context, '$.version'),
        'observedAt', json_extract(context, '$.observedAt')) END
    WHERE request = ? AND item = ? AND branch = ? AND summary IS NULL`)
    .run(summary.trim(), draft, draft, id, item, getCurrentBranch());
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
  pendingSeconds: number | null;
  summary: string | null;
  suggestion: string | null;
  suggestionRequest?: string;
  regenerating?: boolean;
  replied: number | null;
  instructions: string;
  created: number;
  selection?: RequestBody['selection'];
  followUps?: string[];
  earlier?: Answer[];
}

const visible = `pr = @pr AND (summary IS NOT NULL OR created >= unixepoch('now', '-1 day'))`;

export function getAnswers(pr: string, head: string, historyOnly = false, revision?: string) {
  const rows = getDb().prepare(`SELECT request, thread, summary, created,
    CASE WHEN NOT @history AND branch = @branch THEN suggestion END AS suggestion,
    (SELECT first.instructions FROM pr_requests AS first WHERE first.request = r.request AND first.item = 1) AS instructions,
    json_extract(context, '$.version') AS version,
    json_extract(context, '$.replyTo') AS parent, json_extract(context, '$.url') AS url,
    json_extract(context, '$.regenerated') AS regenerated, json_extract(context, '$.regenerate') AS regenerate,
    json_extract(context, '$.replied') AS replied,
    json_remove(json_extract(context, '$.selection'), '$.conversation') AS anchor,
    CASE WHEN summary IS NULL THEN unixepoch() - created END AS pendingSeconds,
    summary IS NOT NULL OR json_extract(context, '$.delivered') IS 1 AS confirmed
    FROM pr_requests AS r WHERE ${visible}
      AND ((branch = @branch AND NOT @history)
        OR (summary IS NOT NULL AND (@history OR @revision IS NOT NULL)))
      AND (@history OR branch = @branch OR thread = request OR NOT EXISTS (
        SELECT 1 FROM pr_requests WHERE ${visible} AND branch = @branch AND thread = r.thread
      ))
      AND (thread != request OR json_extract(context, '$.replyTo') IS NOT NULL OR (head = @head AND (@revision IS NULL OR
        coalesce(json_extract(context, '$.selection.revision'), @revision) = @revision)))
    ORDER BY rowid DESC`)
    .all({ pr, head, branch: getCurrentBranch(), history: Number(historyOnly), revision: revision ?? null }) as (Answer & { anchor: string | null; regenerated: number | null; regenerate: number | null; parent: string | null; url: string | null })[];
  const versions = new Map<string, Map<string | null, Answer>>();
  // Bulk requests share an ID across threads. Group each private exchange by both ID and URL.
  const roots = new Map<string, Answer>();
  for (const { anchor, parent, url, regenerated, regenerate, ...row } of rows) {
    if (anchor && row.thread === row.request) row.selection = JSON.parse(anchor);
    if (parent) row.suggestion = null; // Only expose the current draft on its GitHub thread.
    if (row.thread !== row.request) roots.set(row.request + row.thread, row);
    // Rows are newest first. Keep one attempt per version, preferring an answer over a pending retry.
    const attempts = versions.get(row.thread) ?? new Map<string | null, Answer>();
    const current = attempts.get(row.version);
    if (!current || (!current.summary && row.summary)) attempts.set(row.version, row);
    versions.set(row.thread, attempts);
  }
  for (const { request, parent, url, regenerated, regenerate, suggestion } of rows.reverse()) {
    if (!parent || !url) continue;
    const root = roots.get(parent + url);
    if (!root) continue;
    (root.followUps ??= []).push(request);
    if (regenerate) root.regenerating = true;
    // A dismissed or posted replacement must still supersede older drafts.
    if (regenerated) {
      root.suggestionRequest = request;
      root.suggestion = suggestion;
    }
  }
  return [...versions.values()].map(attempts => {
    const [latest, ...earlier] = attempts.values();
    if (latest.replied) latest.suggestion = null;
    if (earlier.length) latest.earlier = earlier.map(row => ({ ...row, suggestion: null }));
    return latest;
  });
}

// Read only the requested items and retries of those same threads. A late answer
// to a previous attempt also ends the wait for this version of a conversation.
export function pendingAnswers(pr: string, ids: string[]) {
  // Start with the IDs so SQLite uses the request key instead of scanning every row for the PR.
  return getDb().prepare(`SELECT request, thread, unixepoch() - created AS pendingSeconds, json_extract(context, '$.delivered') IS 1 AS confirmed
    FROM json_each(@ids) AS ids CROSS JOIN pr_requests AS pending ON pending.request = ids.value
    WHERE ${visible} AND branch = @branch AND summary IS NULL
      AND (thread = request OR NOT EXISTS (
        SELECT 1 FROM pr_requests WHERE ${visible} AND branch = @branch AND thread = pending.thread AND
          (rowid > pending.rowid OR summary IS NOT NULL) AND
          json_extract(context, '$.version') IS json_extract(pending.context, '$.version')
      ))`).all({ pr, branch: getCurrentBranch(), ids: JSON.stringify(ids) });
}

export function cancelRequest(pr: string, request: string) {
  getDb().prepare('DELETE FROM pr_requests WHERE pr = ? AND branch = ? AND request = ? AND summary IS NULL').run(pr, getCurrentBranch(), request);
}

export function dismissSuggestion(pr: string, request: string, thread: string) {
  return getDb().prepare(`UPDATE pr_requests SET suggestion = NULL WHERE pr = ? AND branch = ? AND request = ?
    AND COALESCE(json_extract(context, '$.url'), thread) = ? AND suggestion IS NOT NULL`)
    .run(pr, getCurrentBranch(), request, thread).changes;
}

// Claim the draft before calling GitHub so two tabs cannot post it concurrently.
export async function publishSuggestion(pr: string, head: string, draft: { request: string; thread: string; revision?: string; manual?: boolean }, post: () => Promise<void>) {
  const db = getDb();
  const { request, thread } = draft;
  const branch = getCurrentBranch();
  const original = db.transaction(() => {
    const row = getAnswers(pr, head, false, draft.revision).find(answer => answer.thread === thread);
    if (!row?.summary || row.regenerating || row.replied || (row.suggestionRequest ?? row.request) !== request ||
        (!draft.manual && !row.suggestion)) {
      throw new Error('This draft is no longer available. Refresh the PR.');
    }
    // Claim this conversation version too, so a stale tab can't regenerate
    // a draft while GitHub is still processing a suggested or manual reply.
    db.prepare("UPDATE pr_requests SET context = json_set(context, '$.replied', 1) WHERE pr = ? AND request = ? AND thread = ?")
      .run(pr, row.request, thread);
    if (row.suggestion) dismissSuggestion(pr, request, thread);
    return row;
  }).immediate();
  try {
    await post();
  } catch (error) {
    if (error instanceof UnconfirmedComment) throw error;
    db.transaction(() => {
      db.prepare("UPDATE pr_requests SET context = json_remove(context, '$.replied') WHERE pr = ? AND request = ? AND thread = ?")
        .run(pr, original.request, thread);
      if (original.suggestion) db.prepare(`UPDATE pr_requests SET suggestion = ? WHERE pr = ? AND branch = ? AND request = ? AND COALESCE(json_extract(context, '$.url'), thread) = ?`)
        .run(original.suggestion, pr, branch, request, thread);
    })();
    throw error;
  }
}
