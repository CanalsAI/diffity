// Runs in the initial document before the route loader and its dependencies arrive.
const preloadUrls = [];
if (/^\/diff\/*$/.test(location.pathname)) {
  let ref = new URLSearchParams(location.search).get('ref');
  const checkout = document.querySelector('meta[name="diffity-checkout"]')?.content;
  if (!ref && checkout) {
    ref = 'work';
    try {
      const saved = localStorage.getItem('diffity-changes:' + decodeURIComponent(checkout));
      if (saved === 'staged' || saved === 'unstaged') ref = saved;
    } catch {}
  }

  const query = new URLSearchParams({ ref: ref || 'work' });
  preloadUrls.push('/api/info?' + query + '&includeThreads=true');
  if (ref) preloadUrls.push('/api/diff/summary?' + query + '&includeDiff=true');
} else if (/^\/pr\/*$/.test(location.pathname)) {
  const pr = new URLSearchParams(location.search).get('pr');
  if (pr) preloadUrls.push('/api/github/published-review?' + new URLSearchParams({ pr }));
}
for (const href of preloadUrls) {
  const link = document.createElement('link');
  Object.assign(link, { rel: 'preload', as: 'fetch', crossOrigin: 'anonymous', href });
  document.head.appendChild(link);
}
