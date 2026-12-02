import type { DiffFile, DiffLine } from '@diffity/parser';
import { getLineKey } from './diff-search';

export type ReviewPosition = { path: string; line: number | null };

const fingerprint = (line: DiffLine): number => {
  const text = `${line.type}:${line.content}`;
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
};

export function captureLine(file: DiffFile, key: string): number | null {
  for (const hunk of file.hunks) {
    const line = hunk.lines.find((line) => getLineKey(line) === key);
    if (line) return fingerprint(line);
  }
  return null;
}

export function findSavedLine(file: DiffFile, anchor: number): string | null {
  let match: string | null = null;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (fingerprint(line) !== anchor) continue;
      if (match) return null;
      match = getLineKey(line);
    }
  }
  return match;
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
    return { path: saved.path, line: Number.isInteger(saved.line) ? saved.line : null };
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
