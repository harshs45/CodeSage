import { Suspense } from "react";
import {
  PullRequestsList,
  PullRequestsListSkeleton,
} from "@/components/pull-requests-list";
import {
  fetchPullRequestsList,
  PullRequestCoverageFilter,
  PullRequestListQuery,
  PullRequestSortBy,
  PullRequestSortOrder,
  PullRequestStatusFilter,
} from "@/lib/pull-requests-api";

type RawSearchParams = Record<string, string | string[] | undefined>;

const ALLOWED_STATUSES = new Set<PullRequestStatusFilter>([
  "all",
  "in_progress",
  "completed",
  "failed",
  "superseded",
  "interrupted",
  "closed_pr",
  "expired",
]);
const ALLOWED_COVERAGE = new Set<PullRequestCoverageFilter>(["all", "FULL", "PARTIAL"]);
const ALLOWED_SORT_BY = new Set<PullRequestSortBy>(["recent", "findings", "pr_number"]);
const ALLOWED_SORT_ORDER = new Set<PullRequestSortOrder>(["asc", "desc"]);

function firstParam(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function normalizeQuery(raw: RawSearchParams): PullRequestListQuery {
  const pageRaw = Number(firstParam(raw.page) ?? "1");
  const page =
    Number.isInteger(pageRaw) && pageRaw >= 1 && pageRaw <= 10000 ? pageRaw : 1;

  const sizeRaw = Number(firstParam(raw.pageSize) ?? "10");
  const pageSize =
    Number.isInteger(sizeRaw) && sizeRaw >= 1 && sizeRaw <= 50 ? sizeRaw : 10;

  const qRaw = firstParam(raw.q);
  const q = qRaw && qRaw.length > 0 ? qRaw.slice(0, 100) : undefined;

  const statusRaw = firstParam(raw.status) as PullRequestStatusFilter | undefined;
  const status: PullRequestStatusFilter =
    statusRaw && ALLOWED_STATUSES.has(statusRaw) ? statusRaw : "all";

  const coverageRaw = firstParam(raw.coverage) as PullRequestCoverageFilter | undefined;
  const coverage: PullRequestCoverageFilter =
    coverageRaw && ALLOWED_COVERAGE.has(coverageRaw) ? coverageRaw : "all";

  const sortByRaw = firstParam(raw.sortBy) as PullRequestSortBy | undefined;
  const sortBy: PullRequestSortBy =
    sortByRaw && ALLOWED_SORT_BY.has(sortByRaw) ? sortByRaw : "recent";

  const sortOrderRaw = firstParam(raw.sortOrder) as PullRequestSortOrder | undefined;
  const sortOrder: PullRequestSortOrder =
    sortOrderRaw && ALLOWED_SORT_ORDER.has(sortOrderRaw) ? sortOrderRaw : "desc";

  return {
    page,
    pageSize,
    ...(q ? { q } : {}),
    status,
    coverage,
    sortBy,
    sortOrder,
  };
}

async function PullRequestsLoader({
  searchParamsPromise,
}: {
  searchParamsPromise: Promise<RawSearchParams>;
}) {
  const rawParams = await searchParamsPromise;
  const query = normalizeQuery(rawParams);
  const result = await fetchPullRequestsList(query);
  return <PullRequestsList result={result} currentQuery={query} />;
}

export default function PullRequestsPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  return (
    <Suspense fallback={<PullRequestsListSkeleton />}>
      <PullRequestsLoader searchParamsPromise={searchParams} />
    </Suspense>
  );
}
