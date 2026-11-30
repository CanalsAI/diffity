import { redirect, useRouteError, useNavigate, type ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/diff";
import { queryClient } from "../lib/query-client";
import { diffOptions } from "../queries/diff";
import { repoInfoOptions } from "../queries/info";
import { fetchDiffSummary } from "../lib/api";
import { DiffPage } from "../components/diff/diff-page";
import { CommentDraftProvider } from "../components/comments/comment-drafts";
import { ErrorPage } from "../components/error-page";
import { ChangesSelect } from "../components/layout/changes-select";
import { isWorkingTreeRef, type ViewMode } from "../lib/diff-utils";
import { allowOneLargeDiffLoad, consumeLargeDiffLoad } from "../lib/large-diff-gate";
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
  const info = await queryClient.ensureQueryData(repoInfoOptions(ref));
  let storedRef: string | null = null;

  try {
    const storageKey = `diffity-changes:${info.hostname}:${info.root}`;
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

  const summary = consumeLargeDiffLoad(url.searchParams.get("load")) ? null : await fetchDiffSummary(ref);
  if (summary && summary.fileCount > summary.threshold) {
    return { ref, view, largeDiff: summary, files: null };
  }
  request.signal.throwIfAborted();
  const options = diffOptions(false, ref);
  // A new summary supersedes any cached or in-flight patch for this ref.
  queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
  if (summary?.fileCount === 0) {
    queryClient.setQueryData(options.queryKey, {
      files: [],
      requestStartedAt: performance.now(),
      viewedState: { viewed: [], viewedAt: {} },
      stats: { filesChanged: 0, totalAdditions: 0, totalDeletions: 0 },
    });
    return { ref, view, largeDiff: null, files: [] };
  }
  void queryClient.prefetchQuery(options);
  return { ref, view, largeDiff: null, files: summary?.files ?? null };
}

export default function DiffRoute({ loaderData }: Pick<Route.ComponentProps, "loaderData">) {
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
