import type { PublishedReviewResponse } from '@diffity/github';

export function parsePublishedPr(url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

type Snapshot = Pick<PublishedReviewResponse, 'url' | 'base' | 'head' | 'revision'>;
type Prior = { revision: string; patch: string };
type Entry = { url: string; revision: string; patch: string; order: number; prior?: Prior };
type Staged = { url: string; base: string; head: string; revision: string; order: number };

export class PublishedRevisions {
  private readonly aliases = new Map<string, string>();
  private readonly latest = new Map<string, Entry>();
  private readonly staged = new Map<string, Staged>();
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
        this.put(pr, review, order, previous?.revision);
      },
      // A check can see a new revision without making it writable. The client
      // commits only after it decides to show that revision.
      stage: (review: Snapshot) => {
        if (!review.revision || review.revision === previous?.revision) return;
        if ((this.get(pr)?.order ?? 0) > order) return;
        const requested = pr.toLowerCase();
        const existing = this.staged.get(requested);
        if (existing && existing.order > order) return;
        this.staged.set(requested, {
          url: review.url, base: review.base, head: review.head, revision: review.revision, order,
        });
      },
    };
  }

  // 'current' means a newer request already pinned this revision; the caller must not roll that back.
  commit(pr: string, revision: string): 'updated' | 'current' | null {
    if (this.get(pr)?.revision === revision) return 'current';
    const staged = this.staged.get(pr.toLowerCase());
    if (!staged || staged.revision !== revision || (this.get(pr)?.order ?? 0) > staged.order) return null;
    const wrote = this.put(pr, staged, staged.order);
    return wrote ? 'updated' : null;
  }

  release(pr: string, revision: string) {
    const current = this.get(pr);
    if (!current) return false;
    if (current.revision === revision) return true;
    if (current.prior?.revision !== revision) return false;
    current.revision = current.prior.revision;
    current.patch = current.prior.patch;
    current.prior = undefined;
    return true;
  }

  private put(pr: string, review: Snapshot, order: number, fallback?: string) {
    // A slow response must not make an earlier revision writable again.
    const key = review.url.toLowerCase();
    if ((this.get(pr)?.order ?? 0) > order) return false;
    this.aliases.set(pr.toLowerCase(), key);
    const current = this.latest.get(key);
    if ((current?.order ?? 0) > order) return false;
    const revision = review.revision ?? fallback;
    if (!revision) return false;
    this.latest.set(key, {
      url: review.url, revision, patch: review.base + '..' + review.head, order,
      prior: current && current.revision !== revision ? { revision: current.revision, patch: current.patch } : current?.prior,
    });
    const pending = this.staged.get(pr.toLowerCase());
    if (!pending || pending.order <= order) this.staged.delete(pr.toLowerCase());
    return true;
  }
}
