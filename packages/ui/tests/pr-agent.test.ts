import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoutesStub } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { PublishedReview } from '@diffity/github';
import { parseDiff } from '@diffity/parser';
import { addressReview, answersUrl, reviewDraftsEnabled, bulkTargetKey, bulkThreads, completedReviewRequests, agentMessage, sendAgent, UnconfirmedDelivery } from '../src/lib/pr-agent';
import ReviewPage from '../src/routes/pr';
import { selectedLines } from '../src/lib/pr-review';

const review: PublishedReview = {
  viewerDidAuthor: true,
  baseBranch: 'main', mergeable: 'MERGEABLE', headRepository: 'org/repo',
  url: 'https://github.com/org/repo/pull/1', title: 'Feature', branch: 'feature', fileCount: 1,
  base: 'b', head: 'a', revision: 'a', patch: '', threads: [],
};
afterEach(() => vi.unstubAllGlobals());

it('includes the entire quoted conversation and requests a private response', () => {
  const thread = { url: review.url + '#discussion_r100', hunk: '-foo', comments: [
    { author: 'Ben', body: 'Change foo', at: '' }, { author: 'Sam', body: 'Keep foo instead', at: '' },
  ] };
  const message = agentMessage(review, thread, 'Explain the options');
  const context = JSON.parse(message.slice(message.indexOf('{')));

  expect(message).toContain('Explain the options');
  expect(message).toContain('Do not post, reply, resolve');
  expect(context).toMatchObject({ pr: review.url, reviewedCommit: review.head, thread: thread.url, snippet: '-foo',
    conversation: [{ author: 'Ben', body: 'Change foo' }, { author: 'Sam', body: 'Keep foo instead' }] });
});

it('captures a reversed selection on the original side of a renamed file', () => {
  const [file] = parseDiff('diff --git a/old b/new\nrename from old\nrename to new\n@@ -3,2 +8,2 @@\n-old\n+new\n shared').files;
  expect(selectedLines(file, file.hunks[0], 'old', 4, 3)).toEqual({
    file: 'old', path: 'new', side: 'old', start: 3, end: 4, snippet: 'old\nshared',
  });
});

function workspace() {
  const host = 'https://diff-viewer--one.example.com';
  const parent = { postMessage: vi.fn() };
  const browser = Object.assign(new EventTarget(), { parent, setTimeout, clearTimeout });
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', { referrer: host + '/review' });
  vi.stubGlobal('location', new URL('https://1234--one.example.com/pr?workspaceAgent=1'));
  return { host, parent, browser };
}

it.each([true, false])('shows private review only on someone else’s PR (viewerDidAuthor=%s)', viewerDidAuthor => {
  workspace();
  vi.stubGlobal('document', { ...document, documentElement: { getAttribute: () => null } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  const App = createRoutesStub([{ id: 'pr', path: '/', Component: ReviewPage }]);
  const loaderData = { pr: { ...review, fileCount: 0, viewerDidAuthor } };

  const page = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(App, { hydrationData: { loaderData } })));

  expect(page).toContain('Conversation');
  expect(page.includes('Private review')).toBe(!viewerDidAuthor);
});

it('accepts only a matching receipt from the same workspace host', async () => {
  const { host, parent, browser } = workspace();
  const send = sendAgent(review, 'Private instructions');
  const [[request, origin]] = parent.postMessage.mock.calls;
  const data = { source: 'diffity-host', kind: 'pr-agent-result', requestId: request.requestId, status: 'sent' };
  function receipt(origin: string, id: string, status: string) {
    const event = Object.assign(new Event('message'), { source: parent, origin, data: { ...data, requestId: id, status } });
    browser.dispatchEvent(event);
  }

  receipt('https://other.example.com', data.requestId, 'error');
  receipt(host, 'old', 'error');
  receipt(host, data.requestId, 'queued');

  expect(origin).toBe(host);
  expect(request).toMatchObject({ kind: 'pr-agent-request', pr: review.url, head: review.head, message: 'Private instructions' });
  await expect(send).resolves.toBe('queued');
});

it('keeps the saved request available to the agent after an unconfirmed handoff', async () => {
  const { host, parent, browser } = workspace();
  const save = vi.fn(async () => Response.json({ id: 'saved' }));
  vi.stubGlobal('fetch', save);
  parent.postMessage.mockImplementation(({ requestId }) => {
    const data = { source: 'diffity-host', kind: 'pr-agent-result', requestId, status: 'unconfirmed' };
    browser.dispatchEvent(Object.assign(new Event('message'), { source: parent, origin: host, data }));
  });

  const thread = { url: review.url + '#discussion_r1', comments: [{ author: 'alex', body: 'Check', at: '1' }] };
  await expect(addressReview(review, [thread], '')).rejects.toBeInstanceOf(UnconfirmedDelivery);
  expect(save).toHaveBeenCalledTimes(1);
  expect(parent.postMessage.mock.calls[0][0]).toMatchObject({ request: 'saved', message: '' });
});

it('sends selected lines as their own private request', async () => {
  const { host, parent, browser } = workspace();
  const selection = { file: 'a.ts', path: 'a.ts', side: 'new' as const, start: 2, end: 4, snippet: 'return total;' };
  const save = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ id: 'question' }));
  vi.stubGlobal('fetch', save);
  parent.postMessage.mockImplementation(({ requestId }) => {
    const data = { source: 'diffity-host', kind: 'pr-agent-result', requestId, status: 'sent' };
    browser.dispatchEvent(Object.assign(new Event('message'), { source: parent, origin: host, data }));
  });

  await expect(addressReview(review, selection, 'Why?')).resolves.toEqual({ id: 'question', status: 'sent' });
  expect(JSON.parse(save.mock.calls[0][1].body)).toEqual({ selection, instructions: 'Why?' });
  const payload = parent.postMessage.mock.calls[0][0];
  expect(payload.request).toBe('question');
  expect(JSON.parse(payload.message)).toEqual({ instructions: 'Why?', selection, head: review.head });

  const followUp = { ...selection, conversation: [{ question: 'Why?', answer: 'To return the sum.' }] };
  await addressReview(review, followUp, 'Which sum?');
  expect(JSON.parse(parent.postMessage.mock.calls[1][0].message).selection).toEqual(followUp);

  await addressReview(review, { ...selection, snippet: 'ä'.repeat(5000) }, 'Why?');
  expect(parent.postMessage.mock.calls[2][0]).toMatchObject({ request: 'question', message: '' });
});

it('keeps reviewer questions off the author channel even on older hosts', async () => {
  const { host, parent, browser } = workspace();
  const other = { ...review, viewerDidAuthor: false };
  const selection = { file: 'a.ts', path: 'a.ts', side: 'new' as const, start: 1, end: 1, snippet: 'return;',
    reviewer: { finding: { id: 'one', body: 'Early return' } } };
  const save = vi.fn(async () => Response.json({ id: 'question' }));
  vi.stubGlobal('fetch', save);

  await expect(addressReview(other, selection, 'Why?')).rejects.toThrow(/supported workspace/);
  expect(save).not.toHaveBeenCalled();
  expect(parent.postMessage).not.toHaveBeenCalled();

  location.search = '?reviewHistory=1&reviewerAgent=1';
  expect(reviewDraftsEnabled()).toBe(false);
  expect(answersUrl(review)).toContain('reviewHistory=1');
  expect(answersUrl(other)).not.toContain('reviewHistory=1');
  await expect(addressReview(other, [], 'Fix it')).rejects.toThrow(/unavailable/);
  await expect(addressReview(review, selection, 'Why?')).rejects.toThrow(/unavailable/);
  parent.postMessage.mockImplementation(({ requestId }) => {
    const data = { source: 'diffity-host', kind: 'reviewer-agent-result', requestId, status: 'sent' };
    browser.dispatchEvent(Object.assign(new Event('message'), { source: parent, origin: host, data }));
  });
  await addressReview(other, selection, 'Why?');

  expect(parent.postMessage.mock.calls[0][0].kind).toBe('reviewer-agent-request');
});

it('addresses open human and Bugbot threads but skips general, own, resolved and outdated comments', () => {
  const open = { id: 'one', url: 'url', comments: [{ author: 'alex', body: 'Review', at: '' }] };
  const bot = { ...open, id: 'two', comments: [{ ...open.comments[0], author: 'cursor[bot]' }] };
  expect(bulkThreads([open, bot, { ...open, id: undefined }, { ...open, isResolved: true },
    { ...open, isOutdated: true }, { ...open, comments: [{ ...open.comments[0], own: true }] }])).toEqual([open, bot]);
});

it('keeps bulk instructions tied to the same revision and conversations across refreshes', () => {
  const first = { id: 'one', url: 'url', comments: [], version: '1' };
  const second = { ...first, id: 'two' };
  const key = bulkTargetKey('head', [first, second]);

  expect(bulkTargetKey('head', [second, first])).toBe(key);
  expect(bulkTargetKey('head', [first, { ...second, id: 'three' }])).not.toBe(key);
  expect(bulkTargetKey('head', [first, { ...second, version: '2' }])).not.toBe(key);
  expect(bulkTargetKey('push', [first, second])).not.toBe(key);
});

it('excludes previously sent versions until a reviewer updates the conversation', () => {
  const thread = { id: 'one', url: 'url', version: 'first', comments: [{ author: 'alex', body: 'Review', at: '' }] };
  const sent = new Map([['url', { version: 'first', confirmed: 1 }]]);
  const uncertain = new Map([['url', { version: 'first', confirmed: 0 }]]);
  expect(bulkThreads([thread], uncertain)).toEqual([thread]);
  expect(bulkThreads([thread], sent)).toEqual([]);
  const updated = { ...thread, version: 'second' };
  expect(bulkThreads([updated], sent)).toEqual([updated]);
});

it('waits for reviewer feedback after I reply to an open thread', () => {
  const reviewer = { author: 'alex', body: 'Review', at: '1' };
  const mine = { author: 'me', body: 'Fixed', at: '2', own: true };
  const thread = { id: 'one', url: 'url', comments: [reviewer, mine] };
  expect(bulkThreads([thread])).toEqual([]);
  const updated = { ...thread, comments: [...thread.comments, { ...reviewer, at: '3' }] };
  expect(bulkThreads([updated])).toEqual([updated]);
});

it('counts a batch as complete only after the last answer, independent of other requests', () => {
  const first = { thread: 'one', request: 'batch', summary: 'Fixed' };
  const second = { ...first, thread: 'two', summary: null };
  const other = { ...second, thread: 'three', request: 'unrelated' };

  expect(completedReviewRequests([first, second, other])).toEqual(new Set());
  expect(completedReviewRequests([first, { ...second, summary: 'Skipped' }, other])).toEqual(new Set(['batch']));
});

it('excludes private line questions from completed reviews', () => {
  const lines = { thread: 'selection', request: 'selection', summary: 'Explanation' };
  expect(completedReviewRequests([lines])).toEqual(new Set());
});
