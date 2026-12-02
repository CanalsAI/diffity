import { redirect, useRouteError, useNavigate, type ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/diff";
import { queryClient } from "../lib/query-client";
import { diffOptions } from "../queries/diff";
import { reviewThreadsOptions } from "../hooks/use-review-threads";
import { repoInfoOptions } from "../queries/info";
import { viewedOptions } from "../queries/viewed";
import { DiffPage } from "../components/diff/diff-page";
import { CommentDraftProvider } from "../components/comments/comment-drafts";
import { ErrorPage } from "../components/error-page";
import { ChangesSelect } from "../components/layout/changes-select";
import { isWorkingTreeRef, type ViewMode } from "../lib/diff-utils";
import { allowOneLargeDiffLoad, consumeLargeDiffLoad } from "../lib/large-diff-gate";
import { fetchDiffSummary } from "../lib/api";
import { getViewMode } from "../lib/view-mode";

export function shouldRevalidate({ currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  const current = new URL(currentUrl);
  const next = new URL(nextUrl);
  current.searchParams.delete("view");
  next.searchParams.delete("view");
  const viewChanged = currentUrl.searchParams.get("view") !== nextUrl.searchParams.get("view");
  return current.href === next.href && viewChanged ? false : defaultShouldRevalidate;
}

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  const url = new URL(request.url);
  const ref = url.searchParams.get("ref") || "work";
  const view = getViewMode(url.searchParams.get("view"));
  const explicitRef = !!url.searchParams.get("ref");
  const hint = explicitRef ? undefined : globalThis.document?.head?.querySelector<HTMLMetaElement>('meta[name="diffity-checkout"]')?.content;
  if (hint) syncRefSelection(url, ref, decodeURIComponent(hint));

  const selection = queryClient.ensureQueryData(repoInfoOptions(ref, true)).then(info => {
    if (!hint) syncRefSelection(url, ref, `${info.hostname}:${info.root}`);
    if (info.capabilities?.reviews && info.sessionId && !request.signal.aborted) {
      void queryClient.prefetchQuery(reviewThreadsOptions(info.sessionId));
    }
  });
  // A bare link can redirect to a saved ref before any diff work is needed.
  if (!explicitRef && !hint) await selection;

  const allowLargeDiff = consumeLargeDiffLoad(url.searchParams.get("load"));
  const [, largeDiff] = await Promise.all([selection, loadDiff(ref, allowLargeDiff, request.signal)]);
  return { ref, view, largeDiff, allowLargeDiff };
}

function syncRefSelection(url: URL, ref: string, checkout: string) {
  let storedRef: string | null = null;

  try {
    const storageKey = `diffity-changes:${checkout}`;
    if (!url.searchParams.get("ref")) {
      storedRef = localStorage.getItem(storageKey);
    } else if (isWorkingTreeRef(ref)) {
      localStorage.setItem(storageKey, ref);
    }
  } catch {}

  if (storedRef && storedRef !== ref && isWorkingTreeRef(storedRef)) {
    url.searchParams.set("ref", storedRef);
    url.searchParams.delete("load");
    throw redirect(`${url.pathname}${url.search}${url.hash}`);
  }
}

async function loadDiff(ref: string, allowLargeDiff: boolean, signal: AbortSignal) {
  if (!allowLargeDiff) {
    const diffKey = diffOptions(false, ref).queryKey;
    const viewedKey = viewedOptions(ref).queryKey;
    const summary = await fetchDiffSummary(ref, !queryClient.getQueryData(diffKey), signal);
    if (summary.fileCount > summary.threshold) return summary;

    signal.throwIfAborted();
    if (summary.diff && !queryClient.getQueryData(diffKey)) {
      queryClient.setQueryData(diffKey, summary.diff);
    }
    if (summary.viewed && !queryClient.getQueryData(viewedKey)) {
      queryClient.setQueryData(viewedKey, summary.viewed);
    }
  }

  signal.throwIfAborted();
  await Promise.all([
    queryClient.ensureQueryData(diffOptions(false, ref)),
    // Viewed state is optional on first load; a failed fetch shouldn't block
    // the diff. Later refetches throw so react-query keeps the last good data.
    queryClient.ensureQueryData(viewedOptions(ref)).catch(() =>
      queryClient.setQueryData(viewedOptions(ref).queryKey, { viewed: [], viewedAt: {} })
    ),
  ]);

  return null;
}

export default function DiffRoute({ loaderData }: Route.ComponentProps) {
  if (loaderData.largeDiff) {
    return <LargeDiffPrompt fileCount={loaderData.largeDiff.fileCount} diffRef={loaderData.ref} viewMode={loaderData.view || 'split'} />;
  }
  return <CommentDraftProvider key={loaderData.ref}><DiffPage /></CommentDraftProvider>;
}

function LargeDiffPrompt({ fileCount, diffRef, viewMode }: { fileCount: number; diffRef: string; viewMode: ViewMode }) {
  const navigate = useNavigate();

  return (
    <div className="flex flex-col items-center justify-center min-h-screen bg-bg text-text font-sans gap-4 p-6 text-center">
      <h1 className="text-lg font-medium">Large diff not loaded</h1>
      <p className="text-sm text-text-secondary">
        {fileCount.toLocaleString()} files changed. Loading the full diff may slow your browser.
      </p>
      {isWorkingTreeRef(diffRef) && <ChangesSelect diffRef={diffRef} viewMode={viewMode} />}
      <button
        className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover cursor-pointer"
        onClick={() => {
          const url = new URL(window.location.href);
          url.searchParams.set("load", allowOneLargeDiffLoad());
          navigate(`${url.pathname}${url.search}`);
        }}
      >
        Load diff
      </button>
    </div>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const navigate = useNavigate();

  return (
    <ErrorPage
      error={error}
      actions={[
        { label: "View working changes", primary: true, onClick: () => navigate("/diff") },
        { label: "Browse files", onClick: () => navigate("/tree") },
      ]}
    />
  );
}
