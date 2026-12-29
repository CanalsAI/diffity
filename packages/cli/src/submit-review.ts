import { createHash } from 'node:crypto';
import { submitReview, UnconfirmedReview, type PublishedReview, type ReviewSubmission } from '@diffity/github';
import { parseDiff } from '@diffity/parser';
import { getDb } from './db.js';
import { reviewDrafts } from './review-drafts.js';

type Target = Pick<PublishedReview, 'url' | 'head' | 'revision' | 'patch' | 'viewerDidAuthor' | 'pendingReview' | 'state'>;

export function allowReviewRetry(pr: string, revision: string) {
  getDb().prepare('DELETE FROM pr_submissions WHERE pr = ? AND revision = ? AND started < unixepoch() - 60')
    .run(pr, revision);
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
  const digest = createHash('sha256').update(JSON.stringify([event, body, drafts.map(d => [d.id, d.version])])).digest('hex');
  const inline = db.transaction(() => {
    const included = reviewDrafts(pr, revision).drafts.filter(d => d.status === 'included');
    if (included.length !== drafts.length ||
        included.some((d, i) => d.id !== drafts[i]?.id || d.version !== drafts[i]?.version)) {
      throw new Error('Your drafts changed. Reopen the preview before submitting.');
    }
    if (!body.trim() && included.some(d => !d.anchor)) throw new Error('Keep a summary or remove the general comments.');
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
    const lock = db.prepare(`INSERT INTO pr_submissions (pr, revision, digest, started) VALUES (?, ?, ?, unixepoch())
      ON CONFLICT (pr, revision) DO UPDATE SET digest = excluded.digest, started = excluded.started
      WHERE started IS NULL AND digest != excluded.digest`).run(pr, revision, digest);
    if (!lock.changes) throw new Error('This review was already sent or is awaiting confirmation. Check GitHub.');
    return comments;
  }).immediate();
  try {
    await send(pr, head, input, inline);
  } catch (error) {
    if (!(error instanceof UnconfirmedReview)) {
      db.prepare('DELETE FROM pr_submissions WHERE pr = ? AND revision = ? AND digest = ?').run(pr, revision, digest);
    }
    throw error;
  }
  db.transaction(() => {
    const sent = db.prepare("UPDATE pr_review_drafts SET status = 'submitted', version = version + 1 WHERE id = ? AND version = ?");
    for (const { id, version } of drafts) sent.run(id, version);
    db.prepare('UPDATE pr_submissions SET started = NULL WHERE pr = ? AND revision = ? AND digest = ?').run(pr, revision, digest);
  }).immediate();
}
