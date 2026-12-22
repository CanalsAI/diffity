import { useEffect, useEffectEvent, useState } from 'react';

export function reviewHost() {
  if (window.parent === window || !/^\d+--/.test(location.hostname)) return null;
  const host = new URL(location.origin);
  host.hostname = host.hostname.replace(/^\d+(?=--)/, 'diff-viewer');
  if (!document.referrer || new URL(document.referrer).origin !== host.origin) return null;
  return host;
}

export function useReviewHost(refresh: () => Promise<boolean>, pause: () => void, onPublishedPr?: (url: string | null) => void) {
  const [hidden, setHidden] = useState(false);
  const resume = useEffectEvent(refresh);
  const freeze = useEffectEvent(pause);

  // A hidden parent cannot prevent a cross-origin child editor from taking focus.
  useEffect(() => {
    if (!hidden) return;
    const previous = document.body.inert;
    document.body.inert = true;
    return () => { document.body.inert = previous; };
  }, [hidden]);

  useEffect(() => {
    const host = reviewHost();
    if (!host) return;

    let disposed = false;
    const send = (kind: string, detail = {}) => {
      if (!disposed) window.parent.postMessage({ source: 'diffity', kind, ...detail }, host.origin);
    };
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== host.origin || event.data?.source !== 'diffity-host') return;
      const { kind, requestId } = event.data;
      if (kind === 'review-hidden') {
        freeze();
        setHidden(true);
      }
      if (kind === 'position-flush') {
        freeze();
        send('position-flushed');
      }
      if (kind === 'published-pr') onPublishedPr?.(event.data.pr);
      if (kind === 'review-shown') setHidden(false);
      if (kind === 'review-resume' && typeof requestId === 'number') {
        void resume().then(
          ok => send('review-resumed', { requestId, ok }),
          () => send('review-resumed', { requestId, ok: false }),
        );
      }
    };
    const unavailable = () => send('review-unavailable');
    window.addEventListener('message', receive);
    window.addEventListener('pagehide', unavailable);
    send('review-ready', { canFlushPosition: true });
    return () => {
      unavailable();
      disposed = true;
      window.removeEventListener('message', receive);
      window.removeEventListener('pagehide', unavailable);
    };
  }, [onPublishedPr]);

  return hidden;
}
