import {
  agents as mockAgents,
  reviews as mockReviews,
  type PullRequestReview as MockReview,
  type ReviewFinding as MockFinding,
} from "@/lib/mock-data";
import type { OverviewApiResponse } from "@/lib/overview-api";
import type {
  PullRequestAgentRun,
  PullRequestFindingItem,
  PullRequestListItem,
  PullRequestListQuery,
  PullRequestListResponse,
  PullRequestReviewDetailResponse,
  PullRequestSeverity,
} from "@/lib/pull-requests-api";

const AGENT_NAME_TO_ID: Record<
  string,
  | "security"
  | "logic-bug"
  | "database"
  | "accessibility"
  | "performance"
  | "code-quality"
> = {
  Security: "security",
  "Logic & Bugs": "logic-bug",
  Database: "database",
  Accessibility: "accessibility",
  Performance: "performance",
  "Code Quality": "code-quality",
};

const AGENT_TO_CATEGORY: Record<string, string> = {
  security: "security",
  "logic-bug": "bug",
  database: "database",
  accessibility: "accessibility",
  performance: "performance",
  "code-quality": "maintainability",
};

const DEMO_TIMESTAMPS: Record<string, string> = {
  "codesage-web-482": "2026-12-07T14:32:00.000Z",
  "codesage-api-193": "2026-12-07T13:18:00.000Z",
  "codesage-worker-87": "2026-12-07T12:54:00.000Z",
  "codesage-ui-231": "2026-12-07T11:40:00.000Z",
};

const DEMO_CONCLUSIONS: Record<string, string | null> = {
  "codesage-web-482": "neutral",
  "codesage-api-193": "neutral",
  "codesage-worker-87": null,
  "codesage-ui-231": "failure",
};

const DEMO_CHECK_RUN_IDS: Record<string, number | null> = {
  "codesage-web-482": 90482001,
  "codesage-api-193": 90193001,
  "codesage-worker-87": 90087001,
  "codesage-ui-231": 90231001,
};

function mapMockSeverityCounts(review: MockReview) {
  const hasCritical = review.findingsList.some((f) => f.severity === "critical");
  return {
    critical: hasCritical ? 1 : 0,
    high: review.high,
    medium: review.medium,
    low: review.low,
    info: 0,
  };
}

function splitRepoFullName(fullName: string): { owner: string; repoName: string } {
  const [owner = "demo", repoName = fullName] = fullName.split("/");
  return { owner, repoName };
}

function buildDemoListItem(review: MockReview): PullRequestListItem {
  const { owner, repoName } = splitRepoFullName(review.repository);
  const ts = DEMO_TIMESTAMPS[review.id] ?? "2026-12-07T12:00:00.000Z";
  const severityCounts = mapMockSeverityCounts(review);

  return {
    reviewRunId: review.id,
    repository: review.repository,
    owner,
    repoName,
    prNumber: review.number,
    prState: "open",
    headSha: review.sha,
    status: review.status,
    coverageStatus: review.coverage,
    conclusion: DEMO_CONCLUSIONS[review.id] ?? null,
    model: "openai/gpt-oss-120b (demo)",
    filesReceived: review.filesReviewed,
    filesReviewed: review.filesReviewed,
    totalTokens: mockAgents.reduce((acc, a) => acc + a.tokens, 0),
    findingsCount: review.findings,
    anchoredCount: Math.max(0, review.findings - 1),
    unanchoredCount: review.findings > 0 ? 1 : 0,
    severityCounts,
    startedAt: ts,
    completedAt: review.status === "in_progress" ? null : ts,
    updatedAt: ts,
  };
}

function mapDemoFinding(
  finding: MockFinding,
  idx: number,
  reviewId: string
): PullRequestFindingItem {
  const primaryAgentId = AGENT_NAME_TO_ID[finding.agent] ?? "code-quality";
  const category = AGENT_TO_CATEGORY[primaryAgentId] ?? "maintainability";
  const severity: PullRequestSeverity = finding.severity;

  // Demonstrate multi-agent corroboration and conservative conflict metadata in sample PR #482
  const isCorroboratedSample = reviewId === "codesage-web-482" && idx === 0;
  const isConflictSample = reviewId === "codesage-web-482" && idx === 1;

  const sources = [
    {
      agentId: primaryAgentId,
      promptVersion: `${primaryAgentId}-v1.0.0`,
      severity,
      confidence: "high",
      category,
      line: finding.line,
      message: `${finding.title}: ${finding.description}`,
      suggestion: finding.fix,
    },
  ];

  if (isCorroboratedSample) {
    sources.push({
      agentId: "logic-bug",
      promptVersion: "logic-bug-v1.0.0",
      severity: "medium",
      confidence: "medium",
      category: "bug",
      line: finding.line,
      message: finding.description,
      suggestion: finding.fix,
    });
  } else if (isConflictSample) {
    sources.push({
      agentId: "code-quality",
      promptVersion: "code-quality-v1.0.0",
      severity: "low",
      confidence: "low",
      category: "maintainability",
      line: finding.line,
      message: "Keep provider helper wrapper minimal unless callers need cancellation.",
      suggestion: "Prefer small helper functions with explicit timeout overrides.",
    });
  }

  return {
    sortOrder: idx,
    isAnchored: finding.line > 0,
    filename: finding.file,
    line: finding.line,
    severity,
    category,
    confidence: isConflictSample ? "low" : "high",
    primaryAgentId,
    supportingAgents: Array.from(new Set(sources.map((s) => s.agentId))),
    agreementCount: isCorroboratedSample ? 2 : isConflictSample ? 2 : 1,
    hasConflict: isConflictSample,
    conflictNote: isConflictSample
      ? "Severity disagreement across agents (performance:medium/high, code-quality:low/low); kept higher-visibility severity conservatively."
      : null,
    message: `${finding.title}: ${finding.description}`,
    suggestion: finding.fix,
    sources,
  };
}

export function getDemoOverviewData(limit = 10): OverviewApiResponse {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const items = mockReviews.map(buildDemoListItem);

  const severityCounts = items.reduce(
    (acc, item) => {
      acc.critical += item.severityCounts.critical;
      acc.high += item.severityCounts.high;
      acc.medium += item.severityCounts.medium;
      acc.low += item.severityCounts.low;
      acc.info += item.severityCounts.info;
      return acc;
    },
    { critical: 0, high: 0, medium: 0, low: 0, info: 0 }
  );

  return {
    generatedAt: "2026-12-07T14:33:00.000Z",
    summary: {
      totalReviewRuns: items.length,
      completedReviews: items.filter((i) => i.status === "completed").length,
      failedReviews: items.filter((i) => i.status === "failed").length,
      inProgressReviews: items.filter((i) => i.status === "in_progress").length,
      totalFindings: items.reduce((sum, i) => sum + i.findingsCount, 0),
      severityCounts,
    },
    dailyReviews: [
      { date: "2026-12-01", count: 1 },
      { date: "2026-12-02", count: 2 },
      { date: "2026-12-03", count: 1 },
      { date: "2026-12-04", count: 3 },
      { date: "2026-12-05", count: 2 },
      { date: "2026-12-06", count: 3 },
      { date: "2026-12-07", count: 4 },
    ],
    findingsBySpecialist: mockAgents.map((agent) => ({
      agentId:
        (AGENT_NAME_TO_ID[agent.name] ?? agent.id) as
          | "security"
          | "logic-bug"
          | "database"
          | "accessibility"
          | "performance"
          | "code-quality",
      count: agent.findings,
    })),
    recentActivity: items.slice(0, safeLimit).map((item) => ({
      reviewRunId: item.reviewRunId,
      repository: item.repository,
      prNumber: item.prNumber,
      headSha: item.headSha,
      status: item.status,
      coverageStatus: item.coverageStatus,
      conclusion: item.conclusion,
      findingsCount: item.findingsCount,
      timestamp: item.completedAt ?? item.startedAt,
    })),
    infrastructure: {
      api: "ok",
      postgresql: "unavailable",
      redis: "unavailable",
      worker: "unknown",
    },
  };
}

export function getDemoPullRequestsList(
  query: PullRequestListQuery = {}
): PullRequestListResponse {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 10;
  const search = query.q?.trim().toLowerCase() ?? "";

  let filtered = mockReviews.map(buildDemoListItem).filter((item) => {
    if (query.status && query.status !== "all" && item.status !== query.status) {
      return false;
    }
    if (
      query.coverage &&
      query.coverage !== "all" &&
      item.coverageStatus !== query.coverage
    ) {
      return false;
    }
    if (search.length > 0) {
      const hay = `${item.repository} #${item.prNumber} ${item.headSha}`.toLowerCase();
      if (!hay.includes(search)) {
        return false;
      }
    }
    return true;
  });

  const sortBy = query.sortBy ?? "recent";
  const sortOrder = query.sortOrder ?? "desc";
  const dir = sortOrder === "asc" ? 1 : -1;

  filtered = [...filtered].sort((a, b) => {
    if (sortBy === "findings") {
      return (a.findingsCount - b.findingsCount) * dir;
    }
    if (sortBy === "pr_number") {
      return (a.prNumber - b.prNumber) * dir;
    }
    return (
      a.startedAt.localeCompare(b.startedAt, "en") * dir
    );
  });

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;

  return {
    generatedAt: "2026-12-07T14:33:00.000Z",
    pagination: {
      page: safePage,
      pageSize,
      totalItems,
      totalPages,
    },
    items: filtered.slice(start, start + pageSize),
  };
}

export function getDemoPullRequestDetail(
  reviewRunId: string
): PullRequestReviewDetailResponse | null {
  const match = mockReviews.find((r) => r.id === reviewRunId.trim());
  if (!match) {
    return null;
  }

  const listItem = buildDemoListItem(match);
  const mappedFindings = match.findingsList.map((f, idx) =>
    mapDemoFinding(f, idx, match.id)
  );
  const agentRuns: PullRequestAgentRun[] = mockAgents.map((agent) => {
    const id = AGENT_NAME_TO_ID[agent.name] ?? agent.id;
    const isFailedRun = match.status === "failed" && id === "accessibility";
    const status = isFailedRun
      ? "failed"
      : agent.status === "skipped"
        ? "not_applicable"
        : "succeeded";
    return {
      agentId: id,
      promptVersion: `${id}-v1.0.0`,
      model: listItem.model,
      status,
      attemptCount: 1 + agent.retries,
      findingsCount: mappedFindings.filter((f) => f.primaryAgentId === id).length,
      totalTokens: agent.tokens,
      errorCode: isFailedRun ? "RATE_LIMITED" : null,
      safeMessage: isFailedRun
        ? "Simulated demo rate limit after retry attempts"
        : (agent.reason ?? null),
    };
  });

  const anchoredCount = mappedFindings.filter((f) => f.isAnchored).length;
  const unanchoredCount = mappedFindings.length - anchoredCount;
  const conflictCount = mappedFindings.filter((f) => f.hasConflict).length;

  return {
    generatedAt: "2026-12-07T14:33:00.000Z",
    review: {
      reviewRunId: listItem.reviewRunId,
      repository: listItem.repository,
      owner: listItem.owner,
      repoName: listItem.repoName,
      prNumber: listItem.prNumber,
      prState: listItem.prState,
      headSha: listItem.headSha,
      status: listItem.status,
      coverageStatus: listItem.coverageStatus,
      conclusion: listItem.conclusion,
      model: listItem.model,
      checkRunId: DEMO_CHECK_RUN_IDS[match.id] ?? null,
      filesReceived: listItem.filesReceived,
      filesReviewed: listItem.filesReviewed,
      filesExcludedByPolicy: 1,
      filesSkippedByLimits: match.coverage === "PARTIAL" ? 2 : 0,
      filesTruncated: 0,
      unparseableFiles: 0,
      hitFileListingCap: false,
      promptTokens: 39200,
      completionTokens: 14510,
      totalTokens: listItem.totalTokens,
      estimatedCostUsd: 0.0146,
      filteredFindingsCount: 0,
      revalidatedUnanchoredCount: 0,
      conflictFindingsCount: conflictCount,
      findingsCount: mappedFindings.length,
      anchoredCount,
      unanchoredCount,
      severityCounts: listItem.severityCounts,
      errorCode: match.status === "failed" ? "RATE_LIMITED" : null,
      safeErrorMessage:
        match.status === "failed"
          ? "Simulated demo Groq rate limit exceeded after retries."
          : null,
      findingsPersistedAt:
        match.status === "in_progress" ? null : listItem.startedAt,
      checkRunCompletedAt:
        match.status === "in_progress" ? null : listItem.completedAt,
      startedAt: listItem.startedAt,
      completedAt: listItem.completedAt,
    },
    findings: mappedFindings,
    agentRuns,
  };
}
