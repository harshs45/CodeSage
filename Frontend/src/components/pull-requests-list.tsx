"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { useConnectionBanner } from "@/components/app-shell";
import { StatusBadge } from "@/components/status";
import type {
  PullRequestApiFetchResult,
  PullRequestCoverageFilter,
  PullRequestListQuery,
  PullRequestListResponse,
  PullRequestSortBy,
  PullRequestSortOrder,
  PullRequestStatusFilter,
} from "@/lib/pull-requests-api";

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function buildPullRequestsUrl(query: PullRequestListQuery): string {
  const params = new URLSearchParams();
  if (query.page && query.page > 1) params.set("page", String(query.page));
  if (query.pageSize && query.pageSize !== 10) {
    params.set("pageSize", String(query.pageSize));
  }
  if (query.q && query.q.trim().length > 0) params.set("q", query.q.trim());
  if (query.status && query.status !== "all") params.set("status", query.status);
  if (query.coverage && query.coverage !== "all") {
    params.set("coverage", query.coverage);
  }
  if (query.sortBy && query.sortBy !== "recent") {
    params.set("sortBy", query.sortBy);
  }
  if (query.sortOrder && query.sortOrder !== "desc") {
    params.set("sortOrder", query.sortOrder);
  }
  const qs = params.toString();
  return qs ? `/pull-requests?${qs}` : "/pull-requests";
}

export function PullRequestsListSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading pull requests">
      <div className="mb-5">
        <h2 className="text-xl font-semibold">Pull Requests</h2>
        <p className="mt-1 text-xs text-[#858b99]">
          Loading review history and persisted findings...
        </p>
      </div>
      <div className="mb-3 h-9 animate-pulse rounded-md border border-[#282e3a] bg-[#151923]" />
      <div className="h-64 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923]" />
    </main>
  );
}

export function PullRequestsList({
  result,
  currentQuery,
}: Readonly<{
  result: PullRequestApiFetchResult<PullRequestListResponse>;
  currentQuery: PullRequestListQuery;
}>) {
  const router = useRouter();
  const { setBanner } = useConnectionBanner();
  const [isPending, startTransition] = useTransition();
  const [searchInput, setSearchInput] = useState(currentQuery.q ?? "");

  useEffect(() => {
    if (result.ok) {
      if (result.mode === "demo") {
        setBanner({
          mode: "demo",
          label: "DEMO DATA",
          detail: `Hosted demo mode · ${result.data.pagination.totalItems} simulated pull request review(s)`,
        });
      } else {
        setBanner({
          mode: "live",
          label: "LIVE",
          detail: `Connected to local API · ${result.data.pagination.totalItems} review run(s) in PostgreSQL`,
        });
      }
    } else {
      setBanner({
        mode: "disconnected",
        label: "DISCONNECTED",
        detail: "Local Pull Requests API unavailable · Showing no mock data",
      });
    }
  }, [result, setBanner]);

  const navigateWithQuery = (patch: Partial<PullRequestListQuery>) => {
    const next: PullRequestListQuery = {
      ...currentQuery,
      ...patch,
    };
    startTransition(() => {
      router.replace(buildPullRequestsUrl(next));
    });
  };

  // Debounce server-side query updates while typing in search box
  useEffect(() => {
    const trimmed = searchInput.trim();
    const activeQ = (currentQuery.q ?? "").trim();
    if (trimmed === activeQ) return;

    const timer = setTimeout(() => {
      startTransition(() => {
        router.replace(
          buildPullRequestsUrl({
            ...currentQuery,
            q: trimmed || undefined,
            page: 1,
          })
        );
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, currentQuery, router]);

  const sortValue = `${currentQuery.sortBy ?? "recent"}:${currentQuery.sortOrder ?? "desc"}`;
  const isDemoMode = result.mode === "demo";

  return (
    <main>
      <div className="mb-5 flex items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-xl font-semibold">Pull Requests</h2>
            {isDemoMode && (
              <span className="rounded border border-[#4a3e1f] bg-[#2a2415] px-2 py-0.5 text-[10px] font-medium tracking-wider text-[#ddb96b]">
                DEMO DATA
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-[#858b99]">
            {isDemoMode
              ? "Hosted demo sample pull request reviews and simulated findings"
              : "PostgreSQL review history and consolidated findings"}
          </p>
        </div>
        {isPending && (
          <span className="text-[11px] text-[#858b99]">Updating...</span>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          navigateWithQuery({ q: searchInput.trim() || undefined, page: 1 });
        }}
        className="mb-3 flex flex-col gap-2 sm:flex-row"
      >
        <label className="flex h-9 flex-1 items-center gap-2 rounded-md border border-[#282e3a] bg-[#151923] px-3 text-xs">
          <Search size={14} className="text-[#858b99]" />
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="w-full bg-transparent outline-none"
            placeholder="Search repository, PR #, or SHA"
            maxLength={100}
          />
        </label>

        <label className="flex h-9 items-center gap-2 rounded-md border border-[#282e3a] bg-[#151923] px-3 text-xs">
          <SlidersHorizontal size={14} />
          <select
            value={currentQuery.status ?? "all"}
            onChange={(e) =>
              navigateWithQuery({
                status: e.target.value as PullRequestStatusFilter,
                page: 1,
              })
            }
            className="bg-transparent outline-none"
            aria-label="Filter by status"
          >
            <option value="all">All statuses</option>
            <option value="completed">Completed</option>
            <option value="in_progress">In progress</option>
            <option value="failed">Failed</option>
            <option value="superseded">Superseded</option>
            <option value="interrupted">Interrupted</option>
            <option value="closed_pr">Closed PR</option>
            <option value="expired">Expired</option>
          </select>
        </label>

        <select
          value={currentQuery.coverage ?? "all"}
          onChange={(e) =>
            navigateWithQuery({
              coverage: e.target.value as PullRequestCoverageFilter,
              page: 1,
            })
          }
          className="h-9 rounded-md border border-[#282e3a] bg-[#151923] px-3 text-xs outline-none"
          aria-label="Filter by coverage"
        >
          <option value="all">All coverage</option>
          <option value="FULL">FULL</option>
          <option value="PARTIAL">PARTIAL</option>
        </select>

        <select
          value={sortValue}
          onChange={(e) => {
            const [sortBy, sortOrder] = e.target.value.split(":") as [
              PullRequestSortBy,
              PullRequestSortOrder,
            ];
            navigateWithQuery({ sortBy, sortOrder, page: 1 });
          }}
          className="h-9 rounded-md border border-[#282e3a] bg-[#151923] px-3 text-xs outline-none"
          aria-label="Sort pull requests"
        >
          <option value="recent:desc">Newest first</option>
          <option value="recent:asc">Oldest first</option>
          <option value="findings:desc">Most findings</option>
          <option value="pr_number:desc">PR # (high to low)</option>
          <option value="pr_number:asc">PR # (low to high)</option>
        </select>
      </form>

      {!result.ok ? (
        <section
          role="alert"
          className="rounded-lg border border-[#57343a] bg-[#28191d] p-6"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle size={20} className="mt-0.5 shrink-0 text-[#df8b95]" />
            <div>
              <h3 className="text-sm font-semibold text-[#f4f6fa]">
                Unable to Load Pull Request Reviews
              </h3>
              <p className="mt-2 text-xs leading-5 text-[#df8b95]">
                {result.error}
              </p>
              <button
                type="button"
                onClick={() => router.refresh()}
                className="mt-4 inline-flex items-center gap-2 rounded-md border border-[#57343a] bg-[#151923] px-3 py-1.5 text-xs font-medium text-[#f4f6fa] hover:border-[#8177d8]"
              >
                <RefreshCw size={13} />
                Retry
              </button>
            </div>
          </div>
        </section>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-[#282e3a] bg-[#151923]">
            <table className="w-full min-w-[960px] text-left text-xs">
              <thead className="border-b border-[#282e3a] text-[10px] uppercase text-[#858b99]">
                <tr>
                  {[
                    "Repository",
                    "PR",
                    "Head SHA",
                    "Status",
                    "Conclusion",
                    "Findings",
                    "Coverage",
                    "Files",
                    "Review date",
                  ].map((h) => (
                    <th key={h} className="px-4 py-3 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#282e3a]">
                {result.data.items.map((review) => (
                  <tr key={review.reviewRunId} className="hover:bg-[#191d27]">
                    <td className="px-4 py-3 text-[#bfc5d0]">
                      <Link
                        href={`/pull-requests/${review.reviewRunId}`}
                        className="font-medium hover:text-[#9b8df2]"
                      >
                        {review.repository}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <Link
                        href={`/pull-requests/${review.reviewRunId}`}
                        className="hover:text-[#9b8df2]"
                      >
                        #{review.prNumber}
                      </Link>
                      <span className="ml-1.5 text-[10px] text-[#858b99]">
                        ({review.prState})
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-[#858b99]">
                      <Link
                        href={`/pull-requests/${review.reviewRunId}`}
                        className="hover:text-[#9b8df2]"
                      >
                        {review.headSha.slice(0, 12)}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={review.status} />
                    </td>
                    <td className="px-4 py-3">
                      {review.conclusion ? (
                        <StatusBadge status={review.conclusion} />
                      ) : (
                        <span className="text-[#858b99]">pending</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-medium">{review.findingsCount}</span>
                      {review.findingsCount > 0 && (
                        <span className="ml-1.5 text-[10px] text-[#858b99]">
                          ({review.severityCounts.critical}C ·{" "}
                          {review.severityCounts.high}H ·{" "}
                          {review.severityCounts.medium}M ·{" "}
                          {review.severityCounts.low}L)
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {review.coverageStatus ? (
                        <StatusBadge status={review.coverageStatus} />
                      ) : (
                        <span className="text-[#858b99]">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-[#858b99]">
                      {review.filesReviewed}/{review.filesReceived}
                    </td>
                    <td className="px-4 py-3 text-[#858b99]">
                      {formatDateTime(review.completedAt ?? review.startedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {result.data.items.length === 0 && (
              <div className="p-10 text-center text-xs text-[#858b99]">
                {currentQuery.q ||
                (currentQuery.status && currentQuery.status !== "all") ||
                (currentQuery.coverage && currentQuery.coverage !== "all")
                  ? "No pull request reviews match the active filters."
                  : isDemoMode
                    ? "No demo pull request reviews are configured."
                    : "No pull request reviews have been persisted in PostgreSQL yet."}
              </div>
            )}
          </div>

          <div className="mt-3 flex items-center justify-between text-xs text-[#858b99]">
            <span>
              Page {result.data.pagination.page} of{" "}
              {result.data.pagination.totalPages} ·{" "}
              {result.data.pagination.totalItems} total review run(s)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={result.data.pagination.page <= 1 || isPending}
                onClick={() =>
                  navigateWithQuery({
                    page: Math.max(1, result.data.pagination.page - 1),
                  })
                }
                className="inline-flex h-8 items-center gap-1 rounded-md border border-[#282e3a] bg-[#151923] px-2.5 text-xs text-[#f4f6fa] disabled:cursor-not-allowed disabled:opacity-40 hover:border-[#8177d8]"
              >
                <ChevronLeft size={14} />
                Previous
              </button>
              <button
                type="button"
                disabled={
                  result.data.pagination.page >=
                    result.data.pagination.totalPages || isPending
                }
                onClick={() =>
                  navigateWithQuery({
                    page: result.data.pagination.page + 1,
                  })
                }
                className="inline-flex h-8 items-center gap-1 rounded-md border border-[#282e3a] bg-[#151923] px-2.5 text-xs text-[#f4f6fa] disabled:cursor-not-allowed disabled:opacity-40 hover:border-[#8177d8]"
              >
                Next
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </>
      )}
    </main>
  );
}
