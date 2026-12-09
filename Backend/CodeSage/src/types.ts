export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingCategory =
  | 'security'
  | 'bug'
  | 'logic'
  | 'performance'
  | 'maintainability'
  | 'database'
  | 'accessibility';
export type Confidence = 'low' | 'medium' | 'high';
export type AgentId =
  | 'security'
  | 'logic-bug'
  | 'performance'
  | 'code-quality'
  | 'database'
  | 'accessibility';

export interface ReviewFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}

export interface ReviewInput {
  owner: string;
  repo: string;
  pull_number: number;
  title: string;
  headSha?: string;
  files: ReviewFile[];
}

export interface FindingSourceAttribution {
  agentId: AgentId;
  promptVersion: string;
  severity: Severity;
  confidence: Confidence;
  category: FindingCategory;
  line: number | null;
  message: string;
  suggestion: string;
}

export interface FilteredFindingAudit {
  agentId?: AgentId;
  promptVersion?: string;
  filename: string;
  line: number | null;
  severity: Severity;
  confidence: Confidence;
  category: FindingCategory;
  reason: string;
}

export interface AggregationMetadata {
  rawFindingsCount: number;
  consolidatedFindingsCount: number;
  filteredOutCount: number;
  revalidatedToUnanchoredCount: number;
  droppedInvalidFileCount: number;
  conflictCount: number;
  filteredFindings: FilteredFindingAudit[];
}

export interface ReviewFinding {
  severity: Severity;
  category: FindingCategory;
  message: string;
  filename: string;
  line: number | null;
  suggestion: string;
  confidence: Confidence;
  agentId?: AgentId;
  promptVersion?: string;
  sources?: FindingSourceAttribution[];
  agreementCount?: number;
  hasConflict?: boolean;
  conflictNote?: string;
}

export interface SkippedFile {
  filename: string;
  stage: 'policy' | 'limit' | 'unparseable';
  reason: string;
}

export interface ReviewCoverage {
  status: 'FULL' | 'PARTIAL';
  filesReceived: number;
  filesReviewed: number;
  filesExcludedByPolicy: number;
  filesSkippedByLimits: number;
  filesTruncated: number;
  unparseableFiles: number;
  hitFileListingCap: boolean;
  batchesExecuted?: number;
  batchesPlanned?: number;
  agentsSkippedByBudget?: number;
  agentsFailed?: number;
  reasons: string[];
}

export interface ReviewUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type AgentExecutionStatus =
  | 'succeeded'
  | 'failed'
  | 'budget_skipped'
  | 'not_applicable'
  | 'aborted';

export interface AgentExecutionReport {
  agentId: AgentId;
  promptVersion: string;
  status: AgentExecutionStatus;
  filesRouted: number;
  batchesExecuted: number;
  batchesPlanned: number;
  findingsCount: number;
  estimatedTokens: number;
  usage?: ReviewUsage;
  errorCode?: ReviewErrorCode;
  safeMessage?: string;
}

export interface ReviewBudgetReport {
  tokenCap: number;
  estimatedTokensBeforeDispatch: number;
  tokensConsumed: number;
  costCapUsd?: number;
  estimatedCostUsd: number;
  agentsSkippedByBudget: AgentId[];
  maxConcurrentModelCallsObserved?: number;
  maxConcurrentModelCallsLimit?: number;
}

export type ReviewErrorCode =
  | 'CONFIG_ERROR'
  | 'UNAUTHORIZED'
  | 'MODEL_NOT_FOUND'
  | 'RATE_LIMITED'
  | 'PROVIDER_ERROR'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'CONTEXT_LENGTH_EXCEEDED'
  | 'RESPONSE_TRUNCATED'
  | 'INVALID_MODEL_OUTPUT'
  | 'GITHUB_UNAUTHORIZED'
  | 'GITHUB_FORBIDDEN'
  | 'GITHUB_NOT_FOUND'
  | 'GITHUB_RATE_LIMIT'
  | 'GITHUB_API_ERROR'
  | 'UNEXPECTED_ERROR';

export type ReviewResult =
  | {
      status: 'success';
      headSha: string;
      findings: ReviewFinding[];
      unanchored: ReviewFinding[];
      skippedFiles: SkippedFile[];
      coverage: ReviewCoverage;
      model: string;
      usage?: ReviewUsage;
      agentReports?: AgentExecutionReport[];
      budget?: ReviewBudgetReport;
      aggregation?: AggregationMetadata;
    }
  | {
      status: 'failed';
      errorCode: ReviewErrorCode;
      safeMessage: string;
    };

export type CheckRunConclusion = 'success' | 'neutral' | 'cancelled' | 'failure';

export type CheckAnnotationLevel = 'notice' | 'warning' | 'failure';

export interface CheckAnnotationInput {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: CheckAnnotationLevel;
  title: string;
  message: string;
}

export interface CheckRunOutputPayload {
  title: string;
  summary: string;
  text: string;
  annotations: CheckAnnotationInput[];
  conclusion: CheckRunConclusion;
  notAnnotated: number;
}

export interface CheckPublishOutcome {
  status:
    | 'published'
    | 'partial'
    | 'skipped_existing'
    | 'cancelled'
    | 'interrupted'
    | 'permission_denied'
    | 'rejected_fork'
    | 'failed';
  checkRunId?: number;
  postedAnnotations: number;
  totalAnnotations: number;
  errorCode?: string;
  safeMessage?: string;
}
