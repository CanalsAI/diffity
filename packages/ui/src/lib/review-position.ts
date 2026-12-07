import type { ViewMode } from './diff-utils';

export type ReviewPosition = {
  path: string;
  exact?: { revision: string; offset: number; layout: string; largeDiffExpanded?: boolean };
};

type FileSize = Pick<DOMRect, 'width' | 'height'>;

export function fileLayout(mode: ViewMode, { width, height }: FileSize) {
  return `${mode}:${width}:${height}`;
}

export function createRestoreOffset(saved: ReviewPosition['exact'], mode: ViewMode) {
  let matched = false;
  return (size: FileSize, lastFrame: boolean): number | undefined => {
    if (!saved) return 0;
    const sameWidthAndMode = saved.layout.startsWith(`${mode}:${size.width}:`);
    if (sameWidthAndMode && saved.offset < size.height) {
      matched ||= saved.layout === fileLayout(mode, size);
      if (matched) return saved.offset;
    }
    // Wait for a compatible measurement, then fall back to the file header at the deadline.
    return !lastFrame && (sameWidthAndMode || matched) ? undefined : 0;
  };
}

let optedIn = false;

function positionHost(): string | null {
  optedIn ||= new URLSearchParams(location.search).has('positionHost');
  if (!optedIn || window.parent === window || !/^\d+--/.test(location.hostname)) return null;
  const host = new URL(location.origin);
  host.hostname = host.hostname.replace(/^\d+(?=--)/, 'diff-viewer');
  return host.origin;
}

function parsePosition(value: string | null): ReviewPosition | null {
  if (!value) return null;
  try {
    const saved = JSON.parse(value);
    if (typeof saved?.path !== 'string') return null;
    const { exact } = saved;
    if (typeof exact?.revision === 'string' && typeof exact.layout === 'string' &&
        Number.isFinite(exact.offset) && exact.offset >= 0) {
      const { revision, offset, layout } = exact;
      return { path: saved.path, exact: { revision, offset, layout, largeDiffExpanded: exact.largeDiffExpanded === true } };
    }
    return { path: saved.path };
  } catch {
    return null;
  }
}

export function readPosition(key: string, onPosition: (position: ReviewPosition | null) => void): (() => void) | undefined {
  const host = positionHost();
  if (!host) {
    let value: string | null = null;
    try { value = localStorage.getItem(key); } catch {}
    onPosition(parsePosition(value));
    return;
  }
  const handleMessage = (event: MessageEvent) => {
    const message = event.data;
    if (event.origin !== host || event.source !== window.parent || message?.source !== 'diffity-host' ||
        message.kind !== 'position' || message.key !== key) return;
    window.removeEventListener('message', handleMessage);
    onPosition(parsePosition(typeof message.value === 'string' ? message.value : null));
  };
  window.addEventListener('message', handleMessage);
  window.parent.postMessage({ source: 'diffity', kind: 'position-read', key }, host);
  return () => window.removeEventListener('message', handleMessage);
}

export function savePosition(key: string, position: ReviewPosition) {
  const value = JSON.stringify(position);
  const host = positionHost();
  if (host) {
    window.parent.postMessage({ source: 'diffity', kind: 'position-write', key, value }, host);
    return;
  }
  try {
    if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
  } catch {}
}
