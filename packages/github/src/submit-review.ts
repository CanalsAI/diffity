import { execFile } from 'node:child_process';
import type { ReviewAnchor, ReviewSubmission } from './types.js';

type InlineComment = { body: string; anchor: ReviewAnchor };

export class UnconfirmedReview extends Error {
  constructor() {
    super('Delivery is uncertain. Check the PR on GitHub before trying again.');
  }
}

export function submitReview(pr: string, head: string, { event, body }: ReviewSubmission, inline: InlineComment[]) {
  const comments = inline.map(({ body, anchor }) => {
    const { path, start, end, side } = anchor;
    const direction = side === 'old' ? 'LEFT' : 'RIGHT';
    return { body, path, line: end, side: direction,
      ...(start !== end && { start_line: start, start_side: direction }) };
  });
  const endpoint = 'repos' + new URL(pr).pathname.replace(/\/pull\/(\d+)$/, '/pulls/$1/reviews');
  const payload = JSON.stringify({ commit_id: head, event, body, ...(comments.length && { comments }) });
  return new Promise<void>((resolve, reject) => {
    const child = execFile('gh', ['api', '--hostname', 'github.com', endpoint, '--method', 'POST', '--input', '-'],
      { timeout: 45000 }, (error, out, stderr) => {
        if (/\(HTTP 4(?!08)\d\d\)/.test(stderr)) {
          return reject(new Error(stderr.trim()));
        }
        try {
          if (!error && JSON.parse(out)?.submitted_at) return resolve();
        } catch {}
        reject(new UnconfirmedReview());
      });
    child.stdin?.on('error', () => reject(new UnconfirmedReview())).end(payload);
  });
}
