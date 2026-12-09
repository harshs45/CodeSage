import { resolveDashboardMode, type DashboardMode } from "@/lib/dashboard-mode";
import {
  getDemoPullRequestDetail,
  getDemoPullRequestsList,
} from "@/lib/demo-dashboard";

export type PullRequestSeverity = "critical" | "high" | "medium" | "low" | "info";

export type PullRequestStatusFilter =
  | "all"
  | "in_progress"
  | "completed"
  | "failed"
  | "superseded"
  | "interrupted"
  | "closed_pr"
  | "expired";

export type PullRequestCoverageFilter = "all" | "FULL" | "PARTIAL";
export type PullRequestSortBy = "recent" | "findings" | "pr_number";
export type PullRequestSortOrder = "asc" | "desc";

export interface PullRequestSeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface PullRequestListItem {
  reviewRunId: string;
  repository: string;
  owner: string;
  repoName: string;
  prNumber: number;
  prState: string;
  headSha: string;
  status: string;
  coverageStatus: "FULL" | "PARTIAL" | null;
  conclusion: string | null;
  model: string;
  filesReceived: number;
  filesReviewed: number;
  totalTokens: number;
  findingsCount: number;
  anchoredCount: number;
  unanchoredCount: number;
  severityCounts: PullRequestSeverityCounts;
  startedAt: string;
  completedAt: string | null;
  updatedAt: string;
}

export interface PullRequestListResponse {
  generatedAt: string;
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  items: PullRequestListItem[];
}

export interface PullRequestListQuery {
  page?: number;
  pageSize?: number;
  q?: string;
  status?: PullRequestStatusFilter;
  coverage?: PullRequestCoverageFilter;
  sortBy?: PullRequestSortBy;
  sortOrder?: PullRequestSortOrder;
}

export interface PullRequestFindingSource {
  agentId: string;
  promptVersion: string;
  severity: PullRequestSeverity;
  confidence: string;
  category: string;
  line: number | null;
  message: string;
  suggestion: string;
}

export interface PullRequestFindingItem {
  sortOrder: number;
  isAnchored: boolean;
  filename: string;
  line: number | null;
  severity: PullRequestSeverity;
  category: string;
  confidence: string;
  primaryAgentId: string;
  supportingAgents: string[];
  agreementCount: number;
  hasConflict: boolean;
  conflictNote: string | null;
  message: string;
  suggestion: string;
  sources: PullRequestFindingSource[];
}

export interface PullRequestAgentRun {
  agentId: string;
  promptVersion: string;
  model: string;
  status: string;
  attemptCount: number;
  findingsCount: number;
  totalTokens: number;
  errorCode: string | null;
  safeMessage: string | null;
}

export interface PullRequestReviewDetailResponse {
  generatedAt: string;
  review: {
    reviewRunId: string;
    repository: string;
    owner: string;
    repoName: string;
    prNumber: number;
    prState: string;
    headSha: string;
    status: string;
    coverageStatus: "FULL" | "PARTIAL" | null;
    conclusion: string | null;
    model: string;
    checkRunId: number | null;
    filesReceived: number;
    filesReviewed: number;
    filesExcludedByPolicy: number;
    filesSkippedByLimits: number;
    filesTruncated: number;
    unparseableFiles: number;
    hitFileListingCap: boolean;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    filteredFindingsCount: number;
    revalidatedUnanchoredCount: number;
    conflictFindingsCount: number;
    findingsCount: number;
    anchoredCount: number;
    unanchoredCount: number;
    severityCounts: PullRequestSeverityCounts;
    errorCode: string | null;
    safeErrorMessage: string | null;
    findingsPersistedAt: string | null;
    checkRunCompletedAt: string | null;
    startedAt: string;
    completedAt: string | null;
  };
  findings: PullRequestFindingItem[];
  agentRuns: PullRequestAgentRun[];
}

export type PullRequestApiFetchResult<T> =
  | { ok: true; mode: DashboardMode; data: T }
  | {
      ok: false;
      mode: DashboardMode;
      error: string;
      statusCode?: number;
      notFound?: boolean;
    };

const DEFAULT_LOCAL_BACKEND_API_URL = "http://127.0.0.1:3001";
const REVIEW_RUN_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getBackendBaseUrl(): string {
  if (typeof window !== "undefined") {
    throw new Error("pull-requests-api must only execute on the server.");
  }
  const raw = process.env.BACKEND_API_URL?.trim() || DEFAULT_LOCAL_BACKEND_API_URL;
  return raw.replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim().length > 0) {
      return body.error;
    }
  } catch {
    // Fallback to HTTP status message
  }
  return `Backend API returned HTTP ${response.status}.`;
}

export async function fetchPullRequestsList(
  query: PullRequestListQuery = {}
): Promise<PullRequestApiFetchResult<PullRequestListResponse>> {
  const mode = resolveDashboardMode();
  if (mode === "demo") {
    return {
      ok: true,
      mode: "demo",
      data: getDemoPullRequestsList(query),
    };
  }

  const baseUrl = getBackendBaseUrl();
  const params = new URLSearchParams();
  params.set("page", String(query.page ?? 1));
  params.set("pageSize", String(query.pageSize ?? 10));
  if (query.q && query.q.trim().length > 0) {
    params.set("q", query.q.trim().slice(0, 100));
  }
  if (query.status && query.status !== "all") {
    params.set("status", query.status);
  }
  if (query.coverage && query.coverage !== "all") {
    params.set("coverage", query.coverage);
  }
  if (query.sortBy) {
    params.set("sortBy", query.sortBy);
  }
  if (query.sortOrder) {
    params.set("sortOrder", query.sortOrder);
  }

  try {
    const response = await fetch(`${baseUrl}/api/pull-requests?${params.toString()}`, {
      method: "GET",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });

    if (!response.ok) {
      return {
        ok: false,
        mode: "live",
        statusCode: response.status,
        error: await readErrorMessage(response),
      };
    }

    const parsed = (await response.json()) as unknown;
    if (
      !isRecord(parsed) ||
      !isRecord(parsed.pagination) ||
      !Array.isArray(parsed.items)
    ) {
      return {
        ok: false,
        mode: "live",
        statusCode: response.status,
        error: "Backend API returned an unexpected pull requests list format.",
      };
    }

    return { ok: true, mode: "live", data: parsed as unknown as PullRequestListResponse };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return {
      ok: false,
      mode: "live",
      error: isTimeout
        ? "Timed out waiting for the local CodeSage backend API."
        : "Unable to reach the local CodeSage backend API. Ensure it is running with DASHBOARD_API_ENABLED=true.",
    };
  }
}

export async function fetchPullRequestDetail(
  reviewRunId: string
): Promise<PullRequestApiFetchResult<PullRequestReviewDetailResponse>> {
  const mode = resolveDashboardMode();
  const trimmedId = reviewRunId.trim();

  if (mode === "demo") {
    const demoDetail = getDemoPullRequestDetail(trimmedId);
    if (!demoDetail) {
      return {
        ok: false,
        mode: "demo",
        statusCode: 404,
        notFound: true,
        error: "Demo pull request review not found.",
      };
    }
    return {
      ok: true,
      mode: "demo",
      data: demoDetail,
    };
  }

  if (!REVIEW_RUN_UUID_REGEX.test(trimmedId)) {
    return {
      ok: false,
      mode: "live",
      statusCode: 400,
      notFound: true,
      error: "Invalid review run ID format.",
    };
  }

  const baseUrl = getBackendBaseUrl();

  try {
    const response = await fetch(
      `${baseUrl}/api/pull-requests/${encodeURIComponent(trimmedId)}`,
      {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(4000),
      }
    );

    if (!response.ok) {
      const msg = await readErrorMessage(response);
      return {
        ok: false,
        mode: "live",
        statusCode: response.status,
        notFound: response.status === 404,
        error: msg,
      };
    }

    const parsed = (await response.json()) as unknown;
    if (
      !isRecord(parsed) ||
      !isRecord(parsed.review) ||
      !Array.isArray(parsed.findings) ||
      !Array.isArray(parsed.agentRuns)
    ) {
      return {
        ok: false,
        mode: "live",
        statusCode: response.status,
        error: "Backend API returned an unexpected pull request detail format.",
      };
    }

    return {
      ok: true,
      mode: "live",
      data: parsed as unknown as PullRequestReviewDetailResponse,
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return {
      ok: false,
      mode: "live",
      error: isTimeout
        ? "Timed out waiting for the local CodeSage backend API."
        : "Unable to reach the local CodeSage backend API. Ensure it is running with DASHBOARD_API_ENABLED=true.",
    };
  }
}
