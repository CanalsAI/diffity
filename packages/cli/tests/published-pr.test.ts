import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePublishedPr, PublishedRevisions } from '../src/published-pr.js';

const url = 'https://github.com/Example/Shop/pull/42';
const review = { url, base: 'base', head: 'head', revision: 'current' };

test('review targets require the published repository even on a fork checkout', () => {
  assert.deepEqual(parsePublishedPr(url), { owner: 'Example', repo: 'Shop', number: 42 });
  assert.equal(parsePublishedPr('42'), null);
  assert.equal(parsePublishedPr(url + '/files'), null);
});

test('drafts and refreshes use the canonical PR after a repository rename', () => {
  const cache = new PublishedRevisions();
  const alias = url.replace('Shop', 'OldShop');
  cache.begin(alias, null).record(review);

  assert.equal(cache.get(alias)?.url, url);
  assert.equal(cache.begin(url.toLowerCase(), 'base..head').knownPatch, 'base..head');
});

test('an older response cannot restore a stale revision after a newer poll', () => {
  const cache = new PublishedRevisions();
  cache.begin(url, null).record(review);
  const slow = cache.begin(url.toLowerCase(), null);
  cache.begin(url, 'base..head').record({ ...review, revision: null });

  slow.record({ ...review, head: 'previous', revision: 'old' });

  assert.equal(cache.get(url)?.revision, 'current');
  assert.equal(cache.begin(url, 'base..previous').knownPatch, null);
});

test('a checked revision stays unwritable until the client commits it', () => {
  const cache = new PublishedRevisions();
  const next = { ...review, head: 'next', revision: 'next' };
  cache.begin(url, null).record(review);
  cache.begin(url, 'base..head').stage(next);

  assert.equal(cache.get(url)?.revision, 'current');
  assert.equal(cache.commit(url, 'other'), null);
  assert.equal(cache.commit(url, 'next'), 'updated');
  assert.equal(cache.get(url)?.revision, 'next');
  assert.equal(cache.begin(url, 'base..next').knownPatch, 'base..next');
  assert.equal(cache.commit(url, 'next'), 'current');
});

test('releasing a commit the view rejected restores the revision it replaced', () => {
  const cache = new PublishedRevisions();
  const next = { ...review, head: 'next', revision: 'next' };
  cache.begin(url, null).record(review);
  cache.begin(url, 'base..head').stage(next);
  assert.equal(cache.commit(url, 'next'), 'updated');
  // A later poll of the same revision must keep the previous one restorable.
  cache.begin(url, 'base..next').record(next);

  assert.equal(cache.release(url, 'nope'), false);
  assert.equal(cache.release(url, 'current'), true);
  assert.equal(cache.get(url)?.revision, 'current');
  assert.equal(cache.begin(url, 'base..head').knownPatch, 'base..head');
  assert.equal(cache.release(url, 'current'), true);
});

test('an older check cannot replace a revision recorded while it was in flight', () => {
  const cache = new PublishedRevisions();
  const stale = { ...review, head: 'stale', revision: 'stale' };
  cache.begin(url, null).record(review);
  const slow = cache.begin(url, 'base..head');
  slow.stage(stale);
  cache.begin(url, 'base..head').record({ ...review, head: 'newer', revision: 'newer' });

  assert.equal(cache.commit(url, 'stale'), null);
  assert.equal(cache.get(url)?.revision, 'newer');
  slow.stage(stale);
  assert.equal(cache.commit(url, 'stale'), null);
  assert.equal(cache.get(url)?.revision, 'newer');
});
