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
