import { createHash, randomUUID } from 'node:crypto';
import { submitReview, UnconfirmedReview, type PublishedReview, type ReviewSubmission } from '@diffity/github';
import { parseDiff } from '@diffity/parser';
import { getDb } from './db.js';
import { reviewDrafts, submissionTimeoutSeconds } from './review-drafts.js';

type Target = Pick<PublishedReview, 'url' | 'head' | 'revision' | 'patch' | 'viewerDidAuthor' | 'pendingReview' | 'state' | 'ownReviewUrls'>;

export function resolveSubmission(pr: string, revision: string, attempt: string, result: 'posted' | 'missing' | 'confirmed') {
  const db = getDb();
  db.transaction(() => {
    const row = db.prepare(`SELECT drafts FROM pr_submissions WHERE pr = ? AND revision = ? AND attempt = ?
      AND started IS NOT NULL AND (? OR started < unixepoch() - ${submissionTimeoutSeconds})`)
      .get(pr, revision, attempt, Number(result === 'confirmed')) as { drafts: string } | undefined;
    if (!row) throw new Error('The submission changed. Reopen the preview.');
    if (result === 'missing') {
      db.prepare('DELETE FROM pr_submissions WHERE pr = ? AND revision = ?').run(pr, revision);
      return;
    }
    const update = db.prepare('UPDATE pr_review_drafts SET status = ?, version = version + 1 WHERE id = ? AND version = ?');
    for (const [id, version, status = 'submitted'] of JSON.parse(row.drafts)) update.run(status, id, version);
    db.prepare('UPDATE pr_submissions SET started = NULL, drafts = NULL WHERE pr = ? AND revision = ?').run(pr, revision);
  }).immediate();
}

export async function publishDrafts(review: Target, revision: string, input: ReviewSubmission, send = submitReview) {
  const { url: pr, head, patch } = review;
  if (review.revision !== revision || review.state !== 'OPEN') throw new Error('The PR changed or closed. Refresh before submitting.');
  if (review.pendingReview) throw new Error('Finish or discard your pending GitHub review first.');
  const { body, event, drafts } = input;
  if (!['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(event) || (review.viewerDidAuthor && event !== 'COMMENT')) {
    throw new Error('This review action is unavailable.');
  }
  if (typeof body !== 'string' || body.length > 65536 || (event === 'REQUEST_CHANGES' && !body.trim())) {
    throw new Error('Check the review summary. Request changes requires a summary.');
  }
  const db = getDb();
  if (!Array.isArray(drafts)) throw new Error('Expected selected drafts.');
  const selected = drafts.map(d => [d.id, d.version]);
  const digest = createHash('sha256').update(JSON.stringify([event, body, selected])).digest('hex');
  const attempt = randomUUID();
  const inline = db.transaction(() => {
    const included = reviewDrafts(pr, revision).drafts.filter(d => d.status === 'included');
    if (included.length !== drafts.length ||
        included.some((d, i) => d.id !== drafts[i]?.id || d.version !== drafts[i]?.version)) {
      throw new Error('Your drafts changed. Reopen the preview before submitting.');
    }
    // General drafts share one editable summary. Only consume each unchanged block once.
    const remaining = ['\n\n' + body.trim() + '\n\n'];
    // Match the full comment before a shorter draft can consume one of its paragraphs.
    const longestFirst = [...included].sort((a, b) => b.body.length - a.body.length);
    const outcomes = longestFirst.map(({ id, version, anchor, body }) => {
      if (anchor) return [id, version, 'submitted'];
      const block = '\n\n' + body + '\n\n';
      const index = remaining.findIndex(part => part.includes(block));
      if (index < 0) return [id, version, 'pending'];
      // Keep the two sides separate so removing a match cannot create a new one.
      const part = remaining[index];
      const start = part.indexOf(block);
      remaining.splice(index, 1, part.slice(0, start + 2), part.slice(start + block.length - 2));
      return [id, version, 'submitted'];
    });
    const files = parseDiff(patch).files;
    const comments = included.flatMap(({ anchor, body }) => {
      if (!anchor) return [];
      const { path, start, end, side } = anchor;
      const file = files.find(f => (f.status === 'deleted' ? f.oldPath : f.newPath) === path);
      if (!file?.hunks.some(h => start >= h[`${side}Start`] && end < h[`${side}Start`] + h[`${side}Count`])) {
        throw new Error(`Check the selected lines in ${path} before submitting.`);
      }
      return [{ anchor, body }];
    });
    if (event === 'COMMENT' && !body.trim() && !comments.length) throw new Error('Add at least one comment.');
    // Reserve the revision across tabs and processes before contacting GitHub.
    const lock = db.prepare(`INSERT INTO pr_submissions (pr, revision, digest, started, attempt, drafts) VALUES (?, ?, ?, unixepoch(), ?, ?)
      ON CONFLICT (pr, revision) DO UPDATE SET digest = excluded.digest, started = excluded.started,
        attempt = excluded.attempt, drafts = excluded.drafts
      WHERE started IS NULL AND digest != excluded.digest`).run(pr, revision, digest, attempt, JSON.stringify(outcomes));
    if (!lock.changes) throw new Error('This review was already sent or is awaiting confirmation. Check GitHub.');
    return comments;
  }).immediate();
  try {
    await send(pr, head, input, inline, review.ownReviewUrls ?? []);
  } catch (error) {
    if (error instanceof UnconfirmedReview) {
      // Checks finished. Only an interrupted process needs the timeout.
      db.prepare('UPDATE pr_submissions SET started = 0 WHERE pr = ? AND revision = ? AND attempt = ?').run(pr, revision, attempt);
    } else {
      db.prepare('DELETE FROM pr_submissions WHERE pr = ? AND revision = ? AND attempt = ?').run(pr, revision, attempt);
    }
    throw error;
  }
  resolveSubmission(pr, revision, attempt, 'confirmed');
}
