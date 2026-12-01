import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoutesStub } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import preloadDiff from '../src/lib/preload-diff.js?raw';
import { queryClient } from '../src/lib/query-client';
import { clientLoader } from '../src/routes/diff';
import { Layout } from '../src/root';

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

it('includes the preload script in the document head', () => {
  const App = createRoutesStub([{ path: '/', Component: () => createElement(Layout, { children: null }) }]);
  const [head] = renderToStaticMarkup(createElement(App)).split('</head>');
  expect(head).toContain(`<script>${preloadDiff}</script>`);
});

it.each([
  { search: '', expectedRef: 'staged' },
  { search: '?ref=feature%2Fone', expectedRef: 'feature/one' },
])('preloads the loader requests for $expectedRef when staged is saved', async ({ search, expectedRef }) => {
  const location = new URL('/diff' + search, 'http://localhost');
  const links: HTMLLinkElement[] = [];
  const checkout = 'localhost:/my repo';
  runInNewContext(preloadDiff, {
    location, URLSearchParams,
    localStorage: { getItem: (key: string) => key === 'diffity-changes:' + checkout ? 'staged' : null },
    document: {
      querySelector: (selector: string) => selector === 'meta[name="diffity-checkout"]' ? { content: encodeURIComponent(checkout) } : null,
      createElement: (tag: string) => ({ tag }),
      head: { appendChild: (link: HTMLLinkElement) => links.push(link) },
    },
  });

  const fetch = vi.fn((url: string) => Promise.resolve(Response.json(
    url.startsWith('/api/info?') ? { hostname: 'localhost', root: '/my repo' } : { fileCount: 501, threshold: 500 },
  )));
  vi.stubGlobal('fetch', fetch);
  location.searchParams.set('ref', expectedRef); // The loader redirects a bare URL to the saved ref.
  await clientLoader({ request: new Request(location) } as Parameters<typeof clientLoader>[0]);

  const requests = fetch.mock.calls.map(([href]) => href);
  expect(requests).toHaveLength(2);
  expect(links).toEqual(expect.arrayContaining(requests.map(href => ({
    tag: 'link', rel: 'preload', as: 'fetch', crossOrigin: 'anonymous', href,
  }))));
  expect(links).toHaveLength(2);
});
