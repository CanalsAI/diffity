import type { PublishedReviewResponse } from '@diffity/github';

export function parsePublishedPr(url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

type Snapshot = Pick<PublishedReviewResponse, 'url' | 'base' | 'head' | 'revision'>;

export class PublishedRevisions {
  private readonly aliases = new Map<string, string>();
  private readonly latest = new Map<string, { url: string; revision: string; patch: string; order: number }>();
  private order = 0;

  get(pr: string) {
    return this.latest.get(this.aliases.get(pr.toLowerCase()) ?? pr.toLowerCase());
  }

  begin(pr: string, requestedPatch: string | null) {
    const order = ++this.order;
    const previous = this.get(pr);
    const knownPatch = previous?.patch === requestedPatch ? requestedPatch : null;
    return {
      knownPatch,
      record: (review: Snapshot) => {
        // A slow response must not make an earlier revision writable again.
        const key = review.url.toLowerCase();
        if ((this.get(pr)?.order ?? 0) > order) return;
        this.aliases.set(pr.toLowerCase(), key);
        if ((this.latest.get(key)?.order ?? 0) > order) return;
        const revision = review.revision ?? previous?.revision;
        if (revision) this.latest.set(key, { url: review.url, revision, patch: review.base + '..' + review.head, order });
      },
    };
  }
}
