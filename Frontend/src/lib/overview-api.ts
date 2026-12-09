import { resolveDashboardMode, type DashboardMode } from "@/lib/dashboard-mode";
import { getDemoOverviewData } from "@/lib/demo-dashboard";

export type OverviewSeverityCounts = {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
};

export interface OverviewSummary {
  totalReviewRuns: number;
  completedReviews: number;
  failedReviews: number;
  inProgressReviews: number;
  totalFindings: number;
  severityCounts: OverviewSeverityCounts;
}

export interface OverviewDailyReview {
  date: string;
  count: number;
}

export interface OverviewSpecialistCount {
  agentId:
    | "security"
    | "logic-bug"
    | "database"
    | "accessibility"
    | "performance"
    | "code-quality";
  count: number;
}

export interface OverviewRecentReview {
  reviewRunId: string;
  repository: string;
  prNumber: number;
  headSha: string;
  status: string;
  coverageStatus: "FULL" | "PARTIAL" | null;
  conclusion: string | null;
  findingsCount: number;
  timestamp: string;
}

export interface OverviewInfrastructure {
  api: "ok" | "unavailable";
  postgresql: "connected" | "unavailable";
  redis: "connected" | "unavailable";
  worker: "online" | "offline" | "unknown";
}

export interface OverviewApiResponse {
  generatedAt: string;
  summary: OverviewSummary;
  dailyReviews: OverviewDailyReview[];
  findingsBySpecialist: OverviewSpecialistCount[];
  recentActivity: OverviewRecentReview[];
  infrastructure: OverviewInfrastructure;
}

export type OverviewFetchResult =
  | { ok: true; mode: DashboardMode; data: OverviewApiResponse }
  | { ok: false; mode: DashboardMode; error: string; statusCode?: number };

const DEFAULT_LOCAL_BACKEND_API_URL = "http://127.0.0.1:3001";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidOverviewResponse(value: unknown): value is OverviewApiResponse {
  if (!isRecord(value)) return false;
  if (typeof value.generatedAt !== "string") return false;
  if (!isRecord(value.summary) || !isRecord(value.summary.severityCounts)) return false;
  if (!Array.isArray(value.dailyReviews)) return false;
  if (!Array.isArray(value.findingsBySpecialist)) return false;
  if (!Array.isArray(value.recentActivity)) return false;
  if (!isRecord(value.infrastructure)) return false;
  return true;
}

export async function fetchDashboardOverview(
  limit = 10
): Promise<OverviewFetchResult> {
  if (typeof window !== "undefined") {
    throw new Error("fetchDashboardOverview is server-only and cannot run in the browser.");
  }

  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const mode = resolveDashboardMode();
  if (mode === "demo") {
    return {
      ok: true,
      mode: "demo",
      data: getDemoOverviewData(safeLimit),
    };
  }

  const rawBaseUrl =
    process.env.BACKEND_API_URL?.trim() || DEFAULT_LOCAL_BACKEND_API_URL;
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");

  try {
    const response = await fetch(`${baseUrl}/api/overview?limit=${safeLimit}`, {
      method: "GET",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });

    if (!response.ok) {
      let apiMessage = `Backend API returned HTTP ${response.status}.`;
      try {
        const errBody = (await response.json()) as { error?: unknown };
        if (typeof errBody?.error === "string" && errBody.error.trim().length > 0) {
          apiMessage = errBody.error;
        }
      } catch {
        // Use HTTP status fallback if non-JSON error body
      }
      return {
        ok: false,
        mode: "live",
        statusCode: response.status,
        error: apiMessage,
      };
    }

    const parsed = (await response.json()) as unknown;
    if (!isValidOverviewResponse(parsed)) {
      return {
        ok: false,
        mode: "live",
        statusCode: response.status,
        error: "Backend API returned an unexpected overview payload format.",
      };
    }

    return { ok: true, mode: "live", data: parsed };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return {
      ok: false,
      mode: "live",
      error: isTimeout
        ? "Timed out waiting for the local CodeSage backend API."
        : "Unable to reach the local CodeSage backend API. Ensure it is running locally with DASHBOARD_API_ENABLED=true.",
    };
  }
}
