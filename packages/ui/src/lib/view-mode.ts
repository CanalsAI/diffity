import type { ShouldRevalidateFunctionArgs } from 'react-router';
import type { ViewMode } from './diff-utils';

const COOKIE_NAME = 'diffity-view-mode';

export function shouldRevalidate({ currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  const current = new URL(currentUrl);
  const next = new URL(nextUrl);
  const keys = current.pathname === '/pr' ? ['view', 'reviewMode'] : ['view'];
  const viewChanged = keys.some(key => current.searchParams.get(key) !== next.searchParams.get(key));
  for (const key of keys) {
    current.searchParams.delete(key);
    next.searchParams.delete(key);
  }
  return current.href === next.href && viewChanged ? false : defaultShouldRevalidate;
}

export function getViewMode(explicit?: string | null): ViewMode {
  if (explicit === 'split' || explicit === 'unified') return explicit;

  try {
    const saved = document.cookie.split('; ').find(cookie => cookie.startsWith(`${COOKIE_NAME}=`))?.split('=')[1];
    if (saved === 'split' || saved === 'unified') return saved;
  } catch {}

  return 'split';
}

export function saveViewMode(mode: ViewMode): void {
  try {
    // Devspaces app hosts use <port>--<workspace>.<domain>.
    const domain = window.location.hostname.match(/^[^.]+--[^.]+\.(.+)$/)?.[1];
    const scope = domain ? `; Domain=${domain}` : '';
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${COOKIE_NAME}=${mode}; Path=/; Max-Age=31536000; SameSite=Lax${scope}${secure}`;
  } catch {}
}
