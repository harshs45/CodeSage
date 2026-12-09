export type Severity = "critical" | "high" | "medium" | "low";
export type Coverage = "FULL" | "PARTIAL";

export interface ReviewFinding {
  id: string;
  severity: Severity;
  title: string;
  description: string;
  file: string;
  line: number;
  agent: string;
  fix: string;
}

export interface PullRequestReview {
  id: string;
  repository: string;
  number: number;
  title: string;
  branch: string;
  sha: string;
  status: "completed" | "in_progress" | "failed";
  findings: number;
  coverage: Coverage;
  date: string;
  high: number;
  medium: number;
  low: number;
  filesReviewed: number;
  findingsList: ReviewFinding[];
}

export interface ReviewJob {
  id: string;
  repository: string;
  number: number;
  sha: string;
  status: "waiting" | "active" | "completed" | "failed";
  attempts: number;
  created: string;
  duration: string;
  deliveryId: string;
  correlationId: string;
  publication: "published" | "partial" | "failed" | "pending";
  reason?: string;
}

export interface AgentExecution {
  id: string;
  name: string;
  description: string;
  status: "succeeded" | "skipped" | "failed";
  findings: number;
  duration: string;
  tokens: number;
  retries: number;
  reason?: string;
}

export const overviewStats = [
  { label: "Total PR Reviews", value: "1,284", change: "+12.4%", icon: "git" },
  { label: "Total Findings", value: "3,672", change: "+8.2%", icon: "scan" },
  { label: "Active Jobs", value: "18", change: "3 waiting", icon: "activity" },
  { label: "Failed Jobs", value: "24", change: "-4.1%", icon: "alert" },
] as const;

export const reviews: PullRequestReview[] = [
  {
    id: "codesage-web-482",
    repository: "harshs45/codesage-web",
    number: 482,
    title: "Improve authentication middleware and session refresh",
    branch: "feat/session-refresh",
    sha: "a81f2cd",
    status: "completed",
    findings: 7,
    coverage: "FULL",
    date: "Dec 7, 2026 14:32",
    high: 2,
    medium: 3,
    low: 2,
    filesReviewed: 12,
    findingsList: [
      { id: "f1", severity: "high", title: "Session refresh token can be reused", description: "The refresh token is accepted after rotation and remains usable for the existing session window.", file: "src/auth/session.ts", line: 84, agent: "Security", fix: "Invalidate the previous refresh token atomically in the session store." },
      { id: "f2", severity: "medium", title: "Missing timeout around provider call", description: "The authentication provider request can remain pending indefinitely.", file: "src/auth/provider.ts", line: 42, agent: "Performance", fix: "Add an application timeout and map failures to a retryable result." },
      { id: "f3", severity: "low", title: "Repeated session parsing", description: "The session payload is parsed twice in the request lifecycle.", file: "src/middleware/auth.ts", line: 118, agent: "Code Quality", fix: "Parse the session once and pass it through the request context." },
    ],
  },
  {
    id: "codesage-api-193",
    repository: "harshs45/codesage-api",
    number: 193,
    title: "Add delivery deduplication and reconciler locking",
    branch: "fix/delivery-dedup",
    sha: "c42de91",
    status: "completed",
    findings: 4,
    coverage: "FULL",
    date: "Dec 7, 2026 13:18",
    high: 1,
    medium: 2,
    low: 1,
    filesReviewed: 8,
    findingsList: [
      { id: "f4", severity: "high", title: "Race can process duplicate deliveries", description: "The dedupe window is checked before the Redis lock is acquired.", file: "src/queue/delivery.ts", line: 63, agent: "Logic & Bugs", fix: "Acquire the lock before evaluating the deduplication record." },
      { id: "f5", severity: "medium", title: "N+1 reconciliation query", description: "Each delivery loads its PR metadata in a separate query.", file: "src/reconciler.ts", line: 125, agent: "Database", fix: "Use a batched lookup keyed by repository and PR number." },
    ],
  },
  {
    id: "codesage-worker-87",
    repository: "harshs45/codesage-worker",
    number: 87,
    title: "Tune specialist concurrency and Groq budget",
    branch: "perf/model-semaphore",
    sha: "79eb0aa",
    status: "in_progress",
    findings: 2,
    coverage: "PARTIAL",
    date: "Dec 7, 2026 12:54",
    high: 0,
    medium: 1,
    low: 1,
    filesReviewed: 5,
    findingsList: [
      { id: "f6", severity: "medium", title: "Semaphore permits leak on timeout", description: "The reservation is not released when provider execution ends unexpectedly.", file: "src/redis/modelSemaphore.ts", line: 91, agent: "Logic & Bugs", fix: "Release permits in a guaranteed finally block." },
    ],
  },
  {
    id: "codesage-ui-231",
    repository: "harshs45/codesage-ui",
    number: 231,
    title: "Add keyboard navigation to findings explorer",
    branch: "feat/findings-a11y",
    sha: "31d7a8f",
    status: "failed",
    findings: 5,
    coverage: "PARTIAL",
    date: "Dec 7, 2026 11:40",
    high: 1,
    medium: 2,
    low: 2,
    filesReviewed: 4,
    findingsList: [],
  },
];

export const jobs: ReviewJob[] = [
  { id: "review-482-a81f2cd", repository: "harshs45/codesage-web", number: 482, sha: "a81f2cd", status: "completed", attempts: 1, created: "Dec 7, 14:26", duration: "38.4s", deliveryId: "dlv_9a31bc", correlationId: "corr_482_01", publication: "published" },
  { id: "review-193-c42de91", repository: "harshs45/codesage-api", number: 193, sha: "c42de91", status: "completed", attempts: 2, created: "Dec 7, 13:12", duration: "51.2s", deliveryId: "dlv_42c81f", correlationId: "corr_193_02", publication: "partial" },
  { id: "review-87-79eb0aa", repository: "harshs45/codesage-worker", number: 87, sha: "79eb0aa", status: "active", attempts: 1, created: "Dec 7, 12:54", duration: "12.8s", deliveryId: "dlv_71e0cc", correlationId: "corr_87_03", publication: "pending" },
  { id: "review-231-31d7a8f", repository: "harshs45/codesage-ui", number: 231, sha: "31d7a8f", status: "failed", attempts: 3, created: "Dec 7, 11:35", duration: "1m 04s", deliveryId: "dlv_31c77a", correlationId: "corr_231_04", publication: "failed", reason: "Groq rate limit exceeded after retry attempts" },
];

export const agents: AgentExecution[] = [
  { id: "security", name: "Security", description: "Detects vulnerabilities and security risks.", status: "succeeded", findings: 2, duration: "8.2s", tokens: 12480, retries: 0 },
  { id: "logic-bug", name: "Logic & Bugs", description: "Detects incorrect logic and functional bugs.", status: "succeeded", findings: 2, duration: "7.6s", tokens: 11820, retries: 0 },
  { id: "database", name: "Database", description: "Analyzes database queries and data integrity.", status: "succeeded", findings: 1, duration: "6.1s", tokens: 9320, retries: 0 },
  { id: "accessibility", name: "Accessibility", description: "Identifies accessibility problems.", status: "skipped", findings: 0, duration: "0.4s", tokens: 640, retries: 0, reason: "No routed UI files" },
  { id: "performance", name: "Performance", description: "Detects inefficient operations and bottlenecks.", status: "succeeded", findings: 1, duration: "6.8s", tokens: 10540, retries: 1 },
  { id: "code-quality", name: "Code Quality", description: "Analyzes maintainability and coding standards.", status: "succeeded", findings: 1, duration: "5.9s", tokens: 8910, retries: 0 },
];

export const activity = [
  { title: "Review completed", detail: "harshs45/codesage-web #482", time: "14:32", status: "success" },
  { title: "Check Run published", detail: "7 findings · 6 annotations", time: "14:33", status: "success" },
  { title: "Security agent completed", detail: "2 findings in 8.2 seconds", time: "14:29", status: "success" },
  { title: "Worker started processing", detail: "review-482-a81f2cd", time: "14:27", status: "info" },
  { title: "Job enqueued", detail: "Delivery dlv_9a31bc", time: "14:26", status: "info" },
  { title: "PR review started", detail: "a81f2cd · feat/session-refresh", time: "14:26", status: "warning" },
] as const;
