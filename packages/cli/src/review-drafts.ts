import { createHash, randomUUID } from 'node:crypto';
import { parseDiff } from '@diffity/parser';
import type { EarlierDraft, PublishedReview, ReviewAnchor, ReviewDraft, ReviewDrafts } from '@diffity/github';
import { getDb } from './db.js';

type Range = {
  path: string;
  oldStart: number; oldCount: number; old?: string[];
  newStart: number; newCount: number; new?: string[];
};
type Run = { id: string; pr: string; revision: string; round: number; ranges: string | null };
type StoredReview = { url: string; head: string; patch: string | null; revision: string | null };

// Revisions saved before index lines were normalized hashed the head and the raw patch.
export function useStoredRevision<T extends StoredReview>(review: T): T {
  if (review.patch === null || review.revision === null) return review;
  const legacy = createHash('sha256').update(review.head).update(review.patch).digest('hex');
  if (legacy === review.revision) return review;
  const db = getDb();
  const alias = db.prepare('SELECT stored FROM pr_revision_aliases WHERE pr = ? AND revision = ?')
    .pluck().get(review.url, review.revision) as string | undefined;
  if (alias) return { ...review, revision: alias };
  const stored = db.prepare('SELECT 1 FROM pr_review_drafts WHERE pr = ? AND revision = ? LIMIT 1').get(review.url, legacy)
    ?? db.prepare('SELECT 1 FROM pr_review_runs WHERE pr = ? AND revision = ? LIMIT 1').get(review.url, legacy)
    ?? db.prepare('SELECT 1 FROM pr_submissions WHERE pr = ? AND revision = ? LIMIT 1').get(review.url, legacy);
  if (!stored) return review;
  db.prepare('INSERT OR IGNORE INTO pr_revision_aliases (pr, revision, stored) VALUES (?, ?, ?)').run(review.url, review.revision, legacy);
  return { ...review, revision: legacy };
}

export function startReview(review: Pick<PublishedReview, 'url' | 'head' | 'revision' | 'patch'>, head: string, round: number) {
  if (review.head !== head) throw new Error('The PR head changed. Start a new review on the latest commit.');
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('Expected a positive review round');
  const db = getDb();
  const { url: pr, revision } = useStoredRevision(review);
  const run = db.transaction(() => {
    const last = db.prepare(`SELECT id, revision, round, ranges IS NULL AS complete,
      json_type(ranges, '$[0].new') IS NULL AND ranges != '[]' AS missingLines
      FROM pr_review_runs WHERE pr = ? ORDER BY round DESC LIMIT 1`).get(pr) as
      (Pick<Run, 'id' | 'revision' | 'round'> & { complete: number; missingLines: number }) | undefined;
    if (last && last.round >= round) {
      if (last.round !== round || last.revision !== revision) throw new Error('Start a new review round for this revision');
      if (last.complete || !last.missingLines) return { id: last.id, revision, complete: !!last.complete };
    }
    const ranges = parseDiff(review.patch).files.flatMap(file => file.hunks.map(
      ({ oldStart, oldCount, newStart, newCount, lines }) => ({
        path: file.status === 'deleted' ? file.oldPath : file.newPath, oldStart, oldCount, newStart, newCount,
        old: lines.filter(line => line.oldLineNumber !== null).map(line => line.content),
        new: lines.filter(line => line.newLineNumber !== null).map(line => line.content),
      })));
    if (last?.round === round) {
      // Older runs stored only hunk bounds. Resume with the matching patch's line content.
      db.prepare('UPDATE pr_review_runs SET ranges = ? WHERE id = ?').run(JSON.stringify(ranges), last.id);
      return { id: last.id, revision, complete: false };
    }
    // Only the active run needs hunk text. Persist just the selected snippet with each finding.
    db.prepare('UPDATE pr_review_runs SET ranges = NULL WHERE pr = ? AND ranges IS NOT NULL').run(pr);
    const id = randomUUID();
    db.prepare('INSERT INTO pr_review_runs (id, pr, head, revision, round, ranges) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, pr, head, revision, round, JSON.stringify(ranges));
    return { id, revision, complete: false };
  }).immediate();
  // Submitted findings still inform a resumed review, even though they are no longer drafts.
  const findings = run.complete ? [] : db.prepare<[string, string], {
    anchor: string | null; body: string; status: ReviewDraft['status'] | 'submitted';
  }>(`SELECT json_remove(anchor, '$.snippet') AS anchor, body, status
    FROM pr_review_drafts WHERE pr = ? AND revision = ? AND source = 'agent' ORDER BY rowid`)
    .all(pr, revision)
    .map(({ anchor, body, status }) => ({ anchor: anchor && JSON.parse(anchor), body, status }));
  return { ...run, findings };
}

function checkBody(body: string) {
  if (typeof body !== 'string' || !body.trim() || body.length > 65536) throw new Error('Expected a non-empty comment up to 65536 characters');
  return body.trim();
}

function checkAnchor(anchor?: ReviewAnchor | null) {
  if (anchor == null) return null;
  const { path, side, start, end } = anchor;
  if (!path || typeof path !== 'string' || (side !== 'new' && side !== 'old') ||
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    throw new Error('Expected a file and a valid line range on the old or new side');
  }
  return { path, side, start, end };
}

function insert(pr: string, revision: string, source: ReviewDraft['source'], text: string, anchor: ReviewAnchor | null, snippet?: string) {
  const body = checkBody(text);
  // Retry the same finding without overwriting edits or reintroducing dismissed drafts.
  const id = source === 'agent'
    ? createHash('sha256').update(JSON.stringify([pr, revision, anchor, body])).digest('hex')
    : randomUUID();
  getDb().prepare(`INSERT INTO pr_review_drafts (id, pr, revision, source, anchor, body, status)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET anchor = excluded.anchor
    WHERE json_extract(pr_review_drafts.anchor, '$.snippet') IS NULL
      AND json_extract(excluded.anchor, '$.snippet') IS NOT NULL`)
    .run(id, pr, revision, source, anchor && JSON.stringify({ ...anchor,
      snippet: typeof snippet === 'string' ? snippet.slice(0, 4096) : undefined }), body, source === 'agent' ? 'pending' : 'included');
  return id;
}

export function recordFinding(id: string, finding: { body: string; anchor?: ReviewAnchor }) {
  const db = getDb();
  return db.transaction(() => {
    const run = db.prepare(`SELECT * FROM pr_review_runs r WHERE id = ? AND
      round = (SELECT max(round) FROM pr_review_runs WHERE pr = r.pr)`).get(id) as Run | undefined;
    if (!run?.ranges) throw new Error('Review is complete, superseded or missing in this checkout');
    const anchor = checkAnchor(finding.anchor);
    let snippet;
    if (anchor) {
      const ranges: Range[] = JSON.parse(run.ranges);
      const { path, side, start, end } = anchor;
      const hunk = ranges.find(r => r.path === path && start >= r[`${side}Start`] && end < r[`${side}Start`] + r[`${side}Count`]);
      if (!hunk) throw new Error('Choose lines within one hunk of the published diff');
      const lines = hunk[side];
      if (!lines) throw new Error('Resume this round with review-start before saving inline findings');
      const offset = hunk[`${side}Start`];
      snippet = lines.slice(start - offset, end - offset + 1).join('\n');
    }
    return insert(run.pr, run.revision, 'agent', finding.body, anchor, snippet);
  }).immediate();
}

export function completeReview(id: string) {
  const changed = getDb().prepare('UPDATE pr_review_runs SET ranges = NULL WHERE id = ?').run(id);
  if (!changed.changes) throw new Error('Review not found in this checkout');
}

// Allow for a 45s GitHub write, three confirmation reads and process delays.
export const submissionTimeoutSeconds = 120;

function pendingSubmission(pr: string, revision: string) {
  const row = getDb().prepare<[string, string], { drafts: string; unconfirmed: string | null }>(`
    SELECT drafts, CASE WHEN started < unixepoch() - ${submissionTimeoutSeconds} THEN attempt END AS unconfirmed
    FROM pr_submissions WHERE pr = ? AND revision = ? AND started IS NOT NULL`).get(pr, revision);
  if (!row) return;
  const drafts: [string, number, string][] = JSON.parse(row.drafts);
  return { ids: new Set(drafts.map(([id]) => id)), unconfirmed: row.unconfirmed };
}

export function reviewDrafts(pr: string, revision: string): ReviewDrafts {
  const db = getDb();
  const run = db.prepare('SELECT round, ranges IS NULL AS complete FROM pr_review_runs WHERE pr = ? AND revision = ? ORDER BY round DESC LIMIT 1')
    .get(pr, revision) as { round: number; complete: number } | undefined;
  const earlierCount = db.prepare("SELECT count(*) FROM pr_review_drafts WHERE pr = ? AND revision != ? AND status != 'submitted'")
    .pluck().get(pr, revision) as number;
  const rows = db.prepare(`SELECT id, source, json_remove(anchor, '$.snippet') AS anchor, body, status, restore_status AS restoreStatus, version
    FROM pr_review_drafts WHERE pr = ? AND revision = ? AND status != 'submitted' ORDER BY rowid`)
    .all(pr, revision) as (Omit<ReviewDraft, 'anchor'> & { anchor: string | null })[];
  const submission = pendingSubmission(pr, revision);
  return {
    ...(submission && (submission.unconfirmed ? { unconfirmed: submission.unconfirmed } : { submitting: true })),
    earlierCount,
    run: run && { round: run.round, complete: !!run.complete },
    drafts: rows.map(row => ({
      ...row, anchor: row.anchor && JSON.parse(row.anchor),
      ...(submission?.ids.has(row.id) && { locked: true }),
    })),
  };
}

export function earlierDrafts(pr: string, revision: string): EarlierDraft[] {
  const rows = getDb().prepare(`SELECT id, source, anchor, body, status,
    (SELECT head FROM pr_review_runs WHERE pr = d.pr AND revision = d.revision LIMIT 1) AS head
    FROM pr_review_drafts d WHERE pr = ? AND revision != ? AND status != 'submitted' ORDER BY rowid DESC`)
    .all(pr, revision) as (Omit<EarlierDraft, 'anchor'> & { anchor: string | null })[];
  return rows.map(row => ({ ...row, anchor: row.anchor && JSON.parse(row.anchor) }));
}

export function saveDraft(pr: string, revision: string, input: Pick<EarlierDraft, 'body' | 'anchor'> | Omit<ReviewDraft, 'source' | 'anchor'>) {
  if (!('id' in input)) return insert(pr, revision, 'user', input.body, checkAnchor(input.anchor), input.anchor?.snippet);
  const { status, version, id } = input;
  if (!['pending', 'included', 'dismissed'].includes(status)) throw new Error('Invalid review status');
  const db = getDb();
  // Serialize the check and edit with the reservation made by publishDrafts, even across processes.
  return db.transaction(() => {
    if (pendingSubmission(pr, revision)?.ids.has(id)) {
      throw new Error('This draft is part of a pending submission. Check Finish review before editing.');
    }
    const result = db.prepare(`UPDATE pr_review_drafts SET body = ?,
      restore_status = CASE WHEN ? = 'dismissed' THEN coalesce(restore_status, status) END,
      status = ?, version = version + 1 WHERE pr = ? AND revision = ? AND id = ? AND version = ? AND status != 'submitted'`)
      .run(checkBody(input.body), status, status, pr, revision, id, version);
    if (!result.changes) throw new Error('This draft changed. Check the latest version before saving.');
    return id;
  }).immediate();
}
