// Runs in the initial document before the route loader and its dependencies arrive.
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
  const urls = ['/api/info?' + query + '&includeThreads=true'];
  if (ref) urls.push('/api/diff/summary?' + query + '&includeDiff=true');
  for (const url of urls) {
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'fetch';
    link.crossOrigin = 'anonymous';
    link.href = url;
    document.head.appendChild(link);
  }
}
